import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BotError } from './bot-store.js';

export const isLoopback = address => ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address);
export const secretEqual = (a,b) => {if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);};
export function json(res,status,payload) {res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(payload));}
export async function readBody(req,maxBytes=1024*1024) {
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw new BotError(415,'json_required','请使用 application/json。');
  const chunks=[];let total=0;
  for await(const c of req){total+=c.length;if(total>maxBytes)throw new BotError(413,'body_too_large','请求体超过大小限制。');chunks.push(c);}
  let value;try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new BotError(400,'invalid_json','JSON 格式有误。');}
  if(!value||typeof value!=='object'||Array.isArray(value))throw new BotError(422,'invalid_body','请求体应为 JSON 对象。');return value;
}
export function createBotHttp({config,store,service,runtime,shutdown}) {
  const csrf=crypto.randomBytes(24).toString('hex');const publicDir=path.join(config.root,'public');
  const baseUrl=`http://${config.host==='::1'?'[::1]':config.host}:${config.port}`;
  const hosts=new Set([`127.0.0.1:${config.port}`,`localhost:${config.port}`,`[::1]:${config.port}`,`${config.host}:${config.port}`]);
  const hitCounts=new Map();
  const jsonOK=(res,value)=>json(res,200,value);
  function originGuard(req) {
    if(!hosts.has(String(req.headers.host??'').toLowerCase()))throw new BotError(403,'host_mismatch','Host 不属于当前本地服务。');
    if(req.headers['sec-fetch-site']==='cross-site')throw new BotError(403,'origin_mismatch','请在本地管理页操作。');
    if(req.headers.origin) {
      let u;try{u=new URL(req.headers.origin);}catch{throw new BotError(403,'origin_mismatch','Origin 格式有误。');}
      if(u.protocol!=='http:'||!hosts.has(u.host.toLowerCase()))throw new BotError(403,'origin_mismatch','请求来源不属于当前服务。');
    }
  }
  function manage(req,{csrfRequired=true}={}) {
    if(!isLoopback(req.socket.remoteAddress))throw new BotError(403,'local_only','管理页面仅供本机访问。');originGuard(req);
    if(csrfRequired&&!secretEqual(req.headers['x-csrf-token'],csrf))throw new BotError(403,'csrf_required','管理页会话已更新，请刷新页面。');
  }
  function api(req) {
    originGuard(req);
    if(config.apiKey&&!secretEqual(String(req.headers.authorization??'').replace(/^Bearer\s+/i,''),config.apiKey))throw new BotError(401,'invalid_api_key','API Key 不匹配。');
  }
  function limit(req) {
    const key=req.socket.remoteAddress;const now=Date.now();const entry=hitCounts.get(key)||{at:now,count:0};
    if(now-entry.at>60000){entry.at=now;entry.count=0;}entry.count++;hitCounts.set(key,entry);
    if(entry.count>240)throw new BotError(429,'rate_limit','请求过于频繁，请稍后重试。');
  }
  async function invoke(req,res,botId,protocol,body,ui=false) {
    const controller=new AbortController();const aborted=()=>{if(!res.writableEnded)controller.abort();};res.once('close',aborted);
    try {
      const output=await service.run(botId,protocol,body,{signal:controller.signal});
      if(res.destroyed)return;
      if(ui) return jsonOK(res,{ok:true,text:output.text,model:output.model,requested_model:body.model??store.get(botId).model,thread_id:output.threadId,audit:output.audit,usage:output.usage,duration_ms:output.durationMs});
      const headers={'content-type':output.headers['content-type']??'application/json','cache-control':'no-store','x-dot2api-backend':'aeon',
        'x-dot2api-bot':botId,'x-dot2api-model':output.model,'x-dot2api-effort':output.effort,'x-dot2api-audit':'pass',
        'x-dot2api-output-mode':'buffered-until-audit','x-dot2api-request-id':output.requestId,'x-content-type-options':'nosniff'};
      if(output.audit.observedEffort)headers['x-dot2api-observed-effort']=output.audit.observedEffort;
      res.writeHead(output.status,headers);res.end(output.bytes);
    } finally {res.off('close',aborted);}
  }
  async function handle(req,res) {
    try {
      limit(req);originGuard(req);const url=new URL(req.url,baseUrl);const route=url.pathname.replace(/\/+$/,'')||'/';const method=req.method;
      if(route==='/health'&&method==='GET')return jsonOK(res,{ok:true,service:'dot2api',version:'4.0.0',backend:'aeon',pid:process.pid,instanceId:runtime.instanceId,uptime_s:Math.round(process.uptime())});
      if(route==='/_control/shutdown'&&method==='POST') {
        if(!isLoopback(req.socket.remoteAddress)||!secretEqual(req.headers['x-dot2api-control'],runtime.controlToken))throw new BotError(403,'control_denied','实例控制信息不匹配。');
        jsonOK(res,{ok:true});setImmediate(()=>shutdown());return;
      }
      if(method==='GET'&&['/','/index.html','/app.js','/style.css'].includes(route)) {
        manage(req,{csrfRequired:false});const file=route==='/'||route==='/index.html'?'index.html':route.slice(1);
        const html=file.endsWith('.html');let content=fs.readFileSync(path.join(publicDir,file));if(html)content=Buffer.from(content.toString().replaceAll('__CSRF_TOKEN__',csrf));
        res.writeHead(200,{'content-type':html?'text/html; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8',
          'cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY','referrer-policy':'no-referrer',
          'content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});res.end(content);return;
      }
      if(route==='/api/system'&&method==='GET') {manage(req,{csrfRequired:false});return jsonOK(res,{pid:process.pid,instanceId:runtime.instanceId,version:'4.0.0',backend:'aeon',baseUrl,authRequiredForApi:!!config.apiKey,csrfToken:csrf});}
      if(route.startsWith('/api/')) {
        manage(req);
        if(route==='/api/bots'&&method==='GET')return jsonOK(res,store.list());
        if(route==='/api/bots'&&method==='POST')return json(res,201,{data:store.put(await readBody(req))});
        const match=/^\/api\/bots\/([a-zA-Z0-9_-]{1,80})(?:\/(models|check|test|default))?$/.exec(route);
        if(match) {
          const [,id,action]=match;store.get(id);
          if(!action&&method==='PATCH')return jsonOK(res,{data:store.put(await readBody(req),id)});
          if(!action&&method==='DELETE'){store.remove(id);res.writeHead(204);res.end();return;}
          if(action==='default'&&method==='POST')return jsonOK(res,store.setDefault(id));
          if(action==='models'&&method==='GET')return jsonOK(res,await service.models(id,{force:true}));
          if(action==='check'&&method==='POST')return jsonOK(res,await service.check(id));
          if(action==='test'&&method==='POST'){const body=await readBody(req);return await invoke(req,res,id,'responses',{input:body.input,stream:false},true);}
          throw new BotError(405,'method_not_allowed','该操作不支持此 HTTP 方法。');
        }
      }
      if(route.startsWith('/v1/')||route==='/wham/usage') {
        api(req);let id=req.headers['x-dot2api-bot']||store.data.defaultBotId;if(typeof id!=='string')throw new BotError(422,'invalid_bot','Bot 选择格式有误。');
        store.get(id);
        if(route==='/v1/models'&&method==='GET'){const list=await service.models(id);return jsonOK(res,{object:'list',data:list.data,source:list.source});}
        if(route.startsWith('/v1/models/')&&method==='GET'){const name=decodeURIComponent(route.slice('/v1/models/'.length));const list=await service.models(id);const found=list.data.find(m=>m.id===name);if(!found)throw new BotError(404,'model_not_found','模型不在当前账号目录中。');return jsonOK(res,found);}
        const protocol={'/v1/responses':'responses','/v1/chat/completions':'chat','/v1/messages':'anthropic'}[route];
        if(protocol&&method==='POST') {
          const body=await readBody(req,8*1024*1024);
          // Explicit role is a model+effort assignment, never a fallback to a different model.
          if(typeof body.model==="string"&&Object.hasOwn(config.agents??{},body.model)) {const spec=config.agents[body.model];if(typeof spec?.model==="string"&&spec.model) {body.model=spec.model;body.reasoning??={};body.reasoning.effort??=body.reasoning_effort??spec.effort;}}
          return await invoke(req,res,id,protocol,body);
        }
        if(['/v1/dot/usage','/v1/usage','/wham/usage'].includes(route)&&method==='GET')return jsonOK(res,await service.usage(id));
        if(route==='/v1/dot/providers'&&method==='GET')return jsonOK(res,{providers:[{provider:'codex-aeon',type:'asb',baseUrl:'https://codex-cloud-backend.chatgpt.com',quota:'unknown'}]});
        if(route==='/v1/dot/availability'&&method==='GET'){const list=await service.models(id);return jsonOK(res,{backend:'aeon',codex:list.data.map(m=>({...m,provider:'codex-aeon',verified:null,quota_risk:null})),note:'目录可见性不等于生成权限；未生成付费或额度结论。'});}
        if(route==='/v1/dot/efforts'&&method==='GET'){const list=await service.models(id);const model=url.searchParams.get('model')||store.get(id).model;const entry=list.data.find(m=>m.id===model);if(!entry)throw new BotError(404,'model_not_found','模型未在 ASB 目录中。');return jsonOK(res,{model,supported:entry.supported_reasoning_efforts,default:entry.default_reasoning_effort});}
        if(route==='/v1/dot/route'&&method==='GET'){const b=store.get(id);return jsonOK(res,{requested:url.searchParams.get('model')||b.model,model:url.searchParams.get('model')||b.model,provider:'codex-aeon',source:'direct-asb',bot_id:id,effort:url.searchParams.get('effort')||b.effort,reroute:false});}
        if(route==='/v1/dot/trace'&&method==='GET')return jsonOK(res,{events:service.traces.filter(t=>t.botId===id),containsPromptText:false});
        if(route==='/v1/dot/dispatch'&&method==='GET')return jsonOK(res,{mode:'strict-same-model',agents:Object.entries(config.agents||{}).map(([role,spec])=>({role,...spec,route:{provider:'codex-aeon',model:spec.model},audit:null}))});
        if(route==='/v1/dot/dispatch/run'&&method==='POST'){const body=await readBody(req);const spec=typeof body.role==="string"&&Object.hasOwn(config.agents??{},body.role)?config.agents[body.role]:null;if(!spec||typeof spec.model!=="string")throw new BotError(422,'unknown_role','角色未配置。');return await invoke(req,res,id,'responses',{model:body.model??spec.model,reasoning:{effort:body.effort??spec.effort},input:body.input??body.prompt,stream:false},true);}
        if(['/v1/dot/selftest','/v1/dot/audit'].includes(route)&&method==='POST') {const body=await readBody(req);return await invoke(req,res,id,'responses',{model:body.model??store.get(id).model,reasoning:{effort:body.effort??store.get(id).effort},input:body.prompt??'Reply with exactly: BOT-OK',stream:false},true);}
      }
      throw new BotError(404,'not_found','接口不存在。');
    } catch(e) {
      if(res.destroyed||res.writableEnded)return;
      const status=e instanceof BotError?e.status:500;
      const message=e instanceof BotError?e.message:'本地服务处理失败，请检查配置或重试。';
      if(!res.headersSent)json(res,status,{error:{message,code:e.code??'internal_error',...(e.audit?{audit:e.audit}:{})}});else res.end();
    }
  }
  return {handle};
}
