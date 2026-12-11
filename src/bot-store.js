import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { defaultCodexAuthPath, parseCodexAuthText, extractTokenMeta, refreshOAuthToken } from '../vendor/codex-aeon/lib/auth.mjs';

export class BotError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const renamePause = new Int32Array(new SharedArrayBuffer(4));
export function atomicPrivateJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const tmp = `${file}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  let owned=false;
  try {
    const fd=fs.openSync(tmp,'wx',0o600);owned=true;
    try { fs.writeFileSync(fd,JSON.stringify(value,null,2)); }
    finally { fs.closeSync(fd); }
    for(let attempt=0;;attempt++){
      try { fs.renameSync(tmp,file);owned=false;return; }
      catch(error){
        // A transient Windows sharing lock can block an otherwise permitted atomic replace.
        if(process.platform!=='win32'||!['EPERM','EBUSY'].includes(error.code)||attempt>=3)throw error;
        Atomics.wait(renamePause,0,0,[15,30,60][attempt]);
      }
    }
  } finally {
    if(owned) { try{fs.rmSync(tmp,{force:true});}catch{} }
  }
}
/** Windows does not honour POSIX modes; remove inherited ACEs and grant the current user only. */
export function hardenWindowsAcl(dir) {
  if (process.platform !== 'win32') return {ok:true,skipped:true};
  try {
    const user = process.env.USERNAME ?? os.userInfo().username;
    execFileSync('icacls',[dir,'/inheritance:r','/grant:r',`${user}:(OI)(CI)F`],{stdio:'ignore'});
    return {ok:true};
  } catch (error) {
    return {ok:false,error:String(error.message||error).slice(0,200)};
  }
}

const stringField = (value, name, limit, fallback='') => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > limit) throw new BotError(422,'invalid_field',`${name} 格式或长度有误。`);
  return value;
};
function credentialFromInput(input) {
  if (input.authJson) {
    try { return parseCodexAuthText(typeof input.authJson === 'object' ? JSON.stringify(input.authJson) : input.authJson, 'imported-json'); }
    catch { throw new BotError(422,'invalid_auth_json','认证 JSON 中需要 access_token 或 tokens.access_token。'); }
  }
  const accessToken = String(input.accessToken || '').trim().replace(/^Bearer\s+/i,'');
  if (!accessToken) return null;
  if (accessToken.length>32768 || /\s/.test(accessToken)) throw new BotError(422,'invalid_access_token','Access Token 包含空白或长度异常。');
  const meta = extractTokenMeta(accessToken,'', stringField(input.accountId,'accountId',200).trim());
  return {accessToken,refreshToken:stringField(input.refreshToken,'refreshToken',32768).trim(),idToken:'',...meta,source:'manual'};
}
const DOT_URL_HINT='Dot 链接格式应为 https://chatgpt.com/dots/<id>。';
/** Only canonical https://chatgpt.com/dots/<id> links are accepted; an empty value means no binding. */
export function parseDotUrl(value) {
  const raw=String(value??'').trim();
  if(!raw) return null;
  let u;try{u=new URL(raw);}catch{throw new BotError(422,'invalid_dot_url',DOT_URL_HINT);}
  const parts=u.pathname.split('/').filter(Boolean);
  if(u.protocol!=='https:'||u.hostname!=='chatgpt.com'||u.port||u.username||u.password||parts.length!==2||parts[0]!=='dots'||!/^[A-Za-z0-9~._-]{8,300}$/.test(parts[1]))
    throw new BotError(422,'invalid_dot_url',DOT_URL_HINT);
  return {url:`https://chatgpt.com/dots/${parts[1]}`,id:parts[1]};
}

export class BotStore {
  constructor({root, defaultModel='', defaultEffort='high', localAuthPath=defaultCodexAuthPath(), fetchImpl=fetch}) {
    this.dir=path.join(root,'.state'); this.file=path.join(this.dir,'bots.json'); this.keyFile=path.join(this.dir,'bot-secrets.key');
    this.localAuthPath=localAuthPath; this.fetchImpl=fetchImpl; this.refreshing=new Map();
    fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
    if (fs.existsSync(this.file)) {
      try { this.data=JSON.parse(fs.readFileSync(this.file,'utf8')); }
      catch { throw new Error('Bot store is invalid; restore bots.json from backup.'); }
      if(this.data.version!==1 || !Array.isArray(this.data.bots)) throw new Error('Unsupported Bot store version.');
    } else {
      const now=new Date().toISOString();
      this.data={version:1,defaultBotId:'default',bots:[{id:'default',name:'My Dot',mode:'local',authSource:'local',model:defaultModel,effort:defaultEffort,instructions:'',enabled:true,createdAt:now,updatedAt:now,revision:1}]};
      this.save();
    }
    if (!fs.existsSync(this.keyFile)) {
      if(this.data.bots.some(b=>b.secret)) throw new Error('Bot encryption key is missing; restore the original key.');
      fs.writeFileSync(this.keyFile,crypto.randomBytes(32),{mode:0o600,flag:'wx'});
    }
    this.key=fs.readFileSync(this.keyFile); if(this.key.length!==32) throw new Error('Invalid Bot encryption key.');
  }
  save() { atomicPrivateJson(this.file,this.data); }
  settings() { return {modelConsistencyEnabled:this.data.settings?.modelConsistencyEnabled!==false}; }
  updateSettings(input) {
    if(typeof input.modelConsistencyEnabled!=='boolean')throw new BotError(422,'invalid_setting','modelConsistencyEnabled 应为布尔值。');
    const next={...this.data,settings:{modelConsistencyEnabled:input.modelConsistencyEnabled}};
    atomicPrivateJson(this.file,next);this.data=next;return this.settings();
  }
  get(id=this.data.defaultBotId) { const b=this.data.bots.find(b=>b.id===id); if(!b) throw new BotError(404,'bot_not_found','Bot 不存在。'); return b; }
  publicBot(b) {
    const local=b.authSource==='local'; const meta=b.credentialMeta||{};
    return {id:b.id,name:b.name,mode:b.mode,authSource:b.authSource,model:b.model,effort:b.effort,instructions:b.instructions,enabled:b.enabled,
      credential:{configured:local ? fs.existsSync(this.localAuthPath) : !!b.secret,source:local?'local':meta.source==='oauth'?'oauth':'token',expires:local?null:meta.expires||null,hasRefreshToken:!local&&!!meta.hasRefreshToken},
      dot:b.dot?{url:b.dot.url,id:b.dot.id}:null,createdAt:b.createdAt,updatedAt:b.updatedAt,revision:b.revision};
  }
  list() { return {data:this.data.bots.map(b=>this.publicBot(b)),defaultBotId:this.data.defaultBotId}; }
  encrypt(id,cred) {
    const iv=crypto.randomBytes(12); const cipher=crypto.createCipheriv('aes-256-gcm',this.key,iv); cipher.setAAD(Buffer.from(id));
    const data=Buffer.concat([cipher.update(JSON.stringify(cred),'utf8'),cipher.final()]);
    return {iv:iv.toString('base64'),data:data.toString('base64'),tag:cipher.getAuthTag().toString('base64')};
  }
  decrypt(b) {
    try { const s=b.secret; const d=crypto.createDecipheriv('aes-256-gcm',this.key,Buffer.from(s.iv,'base64'));d.setAAD(Buffer.from(b.id));d.setAuthTag(Buffer.from(s.tag,'base64'));return JSON.parse(Buffer.concat([d.update(Buffer.from(s.data,'base64')),d.final()]).toString('utf8')); }
    catch { throw new BotError(500,'credential_storage_error','凭据解密失败，请重新导入该 Bot 的凭据。'); }
  }
  put(input, id=null) {
    if (!input||typeof input!=='object'||Array.isArray(input)) throw new BotError(422,'invalid_body','配置应为 JSON 对象。');
    const prev=id?this.get(id):null;
    if(!prev&&this.data.bots.length>=50) throw new BotError(409,'bot_limit','最多保存 50 个 Bot。');
    const mode=input.mode??prev?.mode??'local';
    if(!['local','token','oauth'].includes(mode)) throw new BotError(422,'invalid_mode','请选择本机 Codex、独立凭据或 OpenAI OAuth。');
    const authSource=mode;
    const model=stringField(input.model,'model',150,prev?.model??'').trim();
    if(model&&!/^[a-zA-Z0-9._-]+$/.test(model)) throw new BotError(422,'invalid_model','请填写精确的 ASB 模型 ID，不使用渠道或角色前缀。');
    const effort=input.effort??prev?.effort??'high';
    if(!['','low','medium','high','xhigh','max','ultra'].includes(effort)) throw new BotError(422,'invalid_effort','思考强度应为模型默认或 low / medium / high / xhigh / max / ultra。');
    if(input.enabled!==undefined&&typeof input.enabled!=='boolean') throw new BotError(422,'invalid_enabled','enabled 应为布尔值。');
    const now=new Date().toISOString();
    const b={...prev,id:prev?.id??`bot_${crypto.randomBytes(8).toString('hex')}`,name:stringField(input.name,'name',80,prev?.name??'New Dot').trim()||'New Dot',
      mode,authSource,model,effort,instructions:stringField(input.instructions,'instructions',16000,prev?.instructions??''),enabled:input.enabled??prev?.enabled??true,
      createdAt:prev?.createdAt??now,updatedAt:now,revision:(prev?.revision??0)+1};
    if(input.dotUrl!==undefined){const dot=parseDotUrl(stringField(input.dotUrl===null?'':input.dotUrl,'dotUrl',600));if(dot)b.dot=dot;else delete b.dot;}
    const cred=credentialFromInput(input);
    if(cred&&mode!=='token') throw new BotError(422,'credential_source_mismatch','仅「独立凭据」接入方式可导入 Token 或 JSON。');
    if(cred) { b.secret=this.encrypt(b.id,cred);b.credentialMeta={expires:cred.expires||null,hasRefreshToken:!!cred.refreshToken,source:'token'}; }
    if(authSource==='local'||!cred&&prev&&authSource!==prev.authSource) {delete b.secret;delete b.credentialMeta;}
    this.data.bots=prev?this.data.bots.map(x=>x.id===b.id?b:x):[...this.data.bots,b]; this.save();return this.publicBot(b);
  }
  saveOAuthCredential(id,credential,expectedRevision) {
    const current=this.get(id);
    if(current.revision!==expectedRevision) throw new BotError(409,'oauth_bot_changed','Bot 配置已变化，请刷新后重新开始 OAuth 登录。');
    const now=new Date().toISOString();
    const b={...current,secret:this.encrypt(id,credential),credentialMeta:{expires:credential.expires||null,hasRefreshToken:!!credential.refreshToken,source:'oauth'},updatedAt:now,revision:current.revision+1};
    b.mode='oauth';b.authSource='oauth';
    this.data.bots=this.data.bots.map(x=>x.id===id?b:x);this.save();return this.publicBot(b);
  }
  remove(id) { this.get(id); if(id===this.data.defaultBotId) throw new BotError(409,'default_bot','先将另一个 Bot 设为默认，再删除此 Bot。');this.data.bots=this.data.bots.filter(b=>b.id!==id);this.save(); }
  setDefault(id) { const b=this.get(id);if(!b.enabled) throw new BotError(409,'bot_disabled','默认 Bot 需处于启用状态。');this.data.defaultBotId=id;this.save();return {defaultBotId:id}; }
  readLocal() {
    // Explicitly only the Codex file. No Magpie account fallback and no token rotation.
    try { return parseCodexAuthText(fs.readFileSync(this.localAuthPath,'utf8'),'codex-local'); }
    catch { throw new BotError(401,'local_auth_missing','未读到有效的本机 Codex 登录，请登录 Codex 或切换为手动导入。'); }
  }
  async credential(id, {signal}={}) {
    const b=this.get(id); if(!b.enabled) throw new BotError(409,'bot_disabled','该 Bot 已停用。');
    if(b.authSource==='local') {
      const cred=this.readLocal();
      if(cred.expires&&cred.expires<Date.now()+15000) throw new BotError(401,'token_expired','本机 Codex 登录已过期，请在 Codex 更新登录。');
      return cred;
    }
    if(!b.secret) throw new BotError(401,'token_required','请为此 Bot 导入 Access Token 或认证 JSON。');
    let cred=this.decrypt(b);
    if(cred.expires&&cred.expires<Date.now()+60000) {
      if(!cred.refreshToken) throw new BotError(401,'token_expired','Access Token 已过期且未导入 Refresh Token，请重新导入。');
      if(!this.refreshing.has(id)) this.refreshing.set(id,(async()=>{
        let updated;
        try {updated=await refreshOAuthToken(cred.refreshToken,this.fetchImpl,signal);}
        catch {throw new BotError(401,'token_refresh_failed','凭据续期失败，请重新导入。');}
        const latest=this.get(id); if(latest.revision!==b.revision) throw new BotError(409,'credential_changed','Bot 凭据已改变，请重试。');
        cred={...cred,...updated,accountId:updated.accountId||cred.accountId};
        latest.secret=this.encrypt(id,cred);latest.credentialMeta={expires:cred.expires,hasRefreshToken:!!cred.refreshToken,source:cred.source==='oauth'?'oauth':'token'};this.save();return cred;
      })().finally(()=>this.refreshing.delete(id)));
      cred=await this.refreshing.get(id);
    }
    return cred;
  }
  fingerprint(id,cred) { const b=this.get(id); return crypto.createHash('sha256').update(`${id}:${b.revision}:${cred.accountId||''}:${cred.accessToken}`).digest('hex'); }
}
