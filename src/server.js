import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import { BotStore, atomicPrivateJson, hardenWindowsAcl } from './bot-store.js';
import { BotService } from './bot-service.js';
import { createBotHttp } from './bot-http.js';
import { createImageService } from './image-service.js';
import { OAuthLogin } from './oauth-login.js';

const config=loadConfig();
const imageService=createImageService({apiKey:process.env.DOT2API_IMAGE_API_KEY});
if(imageService.enabled&&!config.apiKey)throw new Error('Image API requires DOT2API_API_KEY as a separate local access key.');
if(config.backend!=='aeon') throw new Error('This entry serves the Codex ASB backend only. No gateway fallback is used.');
if(!['127.0.0.1','localhost','::1'].includes(config.host)&&!config.apiKey) throw new Error('A non-loopback bind requires DOT2API_API_KEY. Management stays loopback-only.');
const runtimeFile=path.join(config.root,'.state','runtime.json');
const runtime={pid:process.pid,instanceId:process.env.DOT2API_INSTANCE_ID||crypto.randomUUID(),controlToken:crypto.randomBytes(32).toString('hex'),host:config.host,port:config.port,startedAt:new Date().toISOString()};

// Single writer per state directory. Fail closed: any lock that is not provably
// ours is reported, never deleted. Only our own lock (pid + instanceId) is removed.
const stateDir=path.join(config.root,'.state');
fs.mkdirSync(stateDir,{recursive:true,mode:0o700});
const lockFile=path.join(stateDir,'server.lock');
let ownsLock=false;
function writeLock(){
  fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,instanceId:runtime.instanceId}),{flag:'wx',mode:0o600});
  ownsLock=true;
}
function acquireLock(){
  try{writeLock();return;}
  catch(error){if(error.code!=='EEXIST')throw error;}
  let holder=null,raw='';
  try{raw=fs.readFileSync(lockFile,'utf8');holder=raw?JSON.parse(raw):null;}catch{}
  if(holder?.pid===process.pid&&holder?.instanceId===runtime.instanceId){ownsLock=true;return;}
  const detail=holder?`pid ${holder.pid} (instance ${String(holder.instanceId).slice(0,8)})`:`unreadable or empty lock (${raw.length} bytes)`;
  throw new Error(`State directory is locked by ${detail}. If that process is gone, verify and delete ${lockFile} yourself; dot2api never removes unknown locks.`);
}
function releaseLock(){
  if(!ownsLock)return;
  try{const held=JSON.parse(fs.readFileSync(lockFile,'utf8'));if(held.pid===process.pid&&held.instanceId===runtime.instanceId)fs.rmSync(lockFile,{force:true});}catch{}
  ownsLock=false;
}
acquireLock();
process.on('exit',releaseLock);
const acl=hardenWindowsAcl(stateDir);
if(!acl.ok)console.warn('[dot2api] Could not restrict .state ACL; imported credentials share directory permissions with other local principals.',acl.error);const store=new BotStore({root:config.root,defaultModel:config.aeon.defaultModel,defaultEffort:config.defaults.effort});
const service=new BotService({store,config});
const oauthLogin=new OAuthLogin({store});
let closing=false;
const server=http.createServer((req,res)=>router.handle(req,res));
server.requestTimeout=300000;server.headersTimeout=15000;server.keepAliveTimeout=5000;
const router=createBotHttp({config,store,service,imageService,oauthLogin,runtime,shutdown});
function cleanRuntime() {
  try {const value=JSON.parse(fs.readFileSync(runtimeFile,'utf8'));if(value.instanceId===runtime.instanceId&&value.pid===process.pid){fs.rmSync(runtimeFile,{force:true});fs.rmSync(path.join(config.root,'.state','server.pid'),{force:true});releaseLock();}}catch{}
}
function shutdown() {
  if(closing)return;closing=true;
  const oauthClosing=oauthLogin.close().catch(()=>{});
  server.close(()=>{void oauthClosing.finally(()=>{cleanRuntime();process.exit(0);});});server.closeIdleConnections();
  const timer=setTimeout(()=>{server.closeAllConnections();cleanRuntime();process.exit(0);},8000);timer.unref();
}
server.once('error',error=>{
  const address=config.host.includes(':')?'['+config.host+']':config.host;
  console.error(`[dot2api] Listen failed on ${address}:${config.port} (${error.code||'unknown'}). Existing processes were left untouched.`);
  cleanRuntime();process.exitCode=1;
});
server.listen(config.port,config.host,()=>{
  atomicPrivateJson(runtimeFile,runtime);
  fs.writeFileSync(path.join(config.root,'.state','server.pid'),String(process.pid),{mode:0o600});
  const address=config.host.includes(':')?'['+config.host+']':config.host;
  console.log(`[dot2api] Bot console http://${address}:${config.port}/ — direct ASB, pid=${process.pid}, version=4.0.0`);
});
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);process.on('exit',()=>{cleanRuntime();releaseLock();});
