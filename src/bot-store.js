import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { defaultCodexAuthPath, parseCodexAuthText, extractTokenMeta, refreshOAuthToken } from '../vendor/codex-aeon/lib/auth.mjs';

export class BotError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export function atomicPrivateJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const tmp = `${file}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, 2), {mode:0o600,flag:'wx'}); fs.renameSync(tmp,file); }
  finally { fs.rmSync(tmp, {force:true}); }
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

/** Opaque browser locator, deliberately NOT converted to a thread UUID. */
export function parseDotLink(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw new BotError(422,'invalid_dot_url','请输入完整的 https://chatgpt.com/dots/... 链接。'); }
  if (url.protocol !== 'https:' || url.hostname !== 'chatgpt.com' || url.port || url.username || url.password) {
    throw new BotError(422,'invalid_dot_origin','Dots 链接仅接受 https://chatgpt.com/dots/...。');
  }
  const match = /^\/dots\/([A-Za-z0-9_~-]{1,512})\/?$/.exec(url.pathname);
  const locator=match?.[1]??(/^\/dots\/?$/.test(url.pathname)?url.searchParams.get('id'):null);
  if (!locator||!/^[A-Za-z0-9_~-]{1,512}$/.test(locator)) throw new BotError(422,'invalid_dot_locator','Dots 链接路径格式有误。');
  return {url:`https://chatgpt.com/dots/${locator}`,locator,status:'unverified',threadId:null};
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
      this.data={version:1,defaultBotId:'default',bots:[{id:'default',name:'My Dot',mode:'local',authSource:'local',model:defaultModel,effort:defaultEffort,instructions:'',enabled:true,dot:{status:'unbound'},createdAt:now,updatedAt:now,revision:1}]};
      this.save();
    }
    if (!fs.existsSync(this.keyFile)) {
      if(this.data.bots.some(b=>b.secret)) throw new Error('Bot encryption key is missing; restore the original key.');
      fs.writeFileSync(this.keyFile,crypto.randomBytes(32),{mode:0o600,flag:'wx'});
    }
    this.key=fs.readFileSync(this.keyFile); if(this.key.length!==32) throw new Error('Invalid Bot encryption key.');
  }
  save() { atomicPrivateJson(this.file,this.data); }
  get(id=this.data.defaultBotId) { const b=this.data.bots.find(b=>b.id===id); if(!b) throw new BotError(404,'bot_not_found','Bot 不存在。'); return b; }
  publicBot(b) {
    const local=b.authSource==='local'; const meta=b.credentialMeta||{};
    return {id:b.id,name:b.name,mode:b.mode,authSource:b.authSource,model:b.model,effort:b.effort,instructions:b.instructions,enabled:b.enabled,
      credential:{configured:local ? fs.existsSync(this.localAuthPath) : !!b.secret,source:local?'local':'token',expires:local?null:meta.expires||null,hasRefreshToken:!local&&!!meta.hasRefreshToken},
      dot:b.dot||{status:'unbound'},createdAt:b.createdAt,updatedAt:b.updatedAt,revision:b.revision};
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
    if(!['local','token','dot-link'].includes(mode)) throw new BotError(422,'invalid_mode','请选择本机登录、导入 Token 或绑定 Dots 链接。');
    const authSource=mode==='dot-link' ? (input.authSource??prev?.authSource??'local') : mode;
    if(!['local','token'].includes(authSource)) throw new BotError(422,'invalid_auth_source','凭据来源应为 local 或 token。');
    const model=stringField(input.model,'model',150,prev?.model??'').trim();
    if(model&&!/^[a-zA-Z0-9._-]+$/.test(model)) throw new BotError(422,'invalid_model','请填写精确的 ASB 模型 ID，不使用渠道或角色前缀。');
    const effort=input.effort??prev?.effort??'high';
    if(!['','low','medium','high','xhigh','max','ultra'].includes(effort)) throw new BotError(422,'invalid_effort','思考强度应为模型默认或 low / medium / high / xhigh / max / ultra。');
    if(input.enabled!==undefined&&typeof input.enabled!=='boolean') throw new BotError(422,'invalid_enabled','enabled 应为布尔值。');
    let dot={status:'unbound'};
    if(mode==='dot-link') {
      const link=stringField(input.dotUrl,'dotUrl',2048,prev?.dot?.url??'');
      dot=parseDotLink(link); if(prev?.dot?.url===dot.url) dot={...prev.dot};
    }
    const now=new Date().toISOString();
    const b={...prev,id:prev?.id??`bot_${crypto.randomBytes(8).toString('hex')}`,name:stringField(input.name,'name',80,prev?.name??'New Dot').trim()||'New Dot',
      mode,authSource,model,effort,instructions:stringField(input.instructions,'instructions',16000,prev?.instructions??''),enabled:input.enabled??prev?.enabled??true,dot,
      createdAt:prev?.createdAt??now,updatedAt:now,revision:(prev?.revision??0)+1};
    const cred=credentialFromInput(input);
    if(cred&&authSource!=='token') throw new BotError(422,'credential_source_mismatch','导入凭据时请选择 Token 作为凭据来源。');
    if(cred) { b.secret=this.encrypt(b.id,cred);b.credentialMeta={expires:cred.expires||null,hasRefreshToken:!!cred.refreshToken}; }
    if(authSource==='local') {delete b.secret;delete b.credentialMeta;}
    if(cred||authSource!==prev?.authSource) { if(b.dot.status==='resolved') b.dot={...b.dot,status:'unverified',threadId:null}; }
    this.data.bots=prev?this.data.bots.map(x=>x.id===b.id?b:x):[...this.data.bots,b]; this.save();return this.publicBot(b);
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
        latest.secret=this.encrypt(id,cred);latest.credentialMeta={expires:cred.expires,hasRefreshToken:!!cred.refreshToken};this.save();return cred;
      })().finally(()=>this.refreshing.delete(id)));
      cred=await this.refreshing.get(id);
    }
    return cred;
  }
  fingerprint(id,cred) { const b=this.get(id); return crypto.createHash('sha256').update(`${id}:${b.revision}:${cred.accountId||''}:${cred.accessToken}`).digest('hex'); }
}
