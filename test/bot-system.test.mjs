import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BotStore, BotError, atomicPrivateJson } from '../src/bot-store.js';
import { BotService } from '../src/bot-service.js';
import { IdentityAudit } from '../src/identity-audit.js';
import { createBotHttp } from '../src/bot-http.js';
import { OAuthLogin } from '../src/oauth-login.js';
import { RPC_METHODS } from '../vendor/codex-aeon/lib/constants.mjs';

const model='gpt-test-model';
function token(account='test',exp=Math.floor(Date.now()/1000)+3600) {return `e30.${Buffer.from(JSON.stringify({exp,'https://api.openai.com/auth':{chatgpt_account_id:account}})).toString('base64url')}.signature`;}
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dot2api-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const localAuthPath=path.join(root,'local-auth.json');
  const store=new BotStore({root,defaultModel:model,defaultEffort:'high',localAuthPath});
  return {root,localAuthPath,store};
}
const rpc=async()=>({data:{values:[{id:model,displayName:'Test model',supportedReasoningEfforts:{values:[{reasoningEffort:'high'},{reasoningEffort:'low'}]},defaultReasoningEffort:'high'}]}});
const upstream=(audit,value=model,effort='high',turnId='turn-1')=>audit({result:{notification:{rawResponseItemCompleted:{params:{turnId,threadId:"thread-1",item:{configurationUpdate:{model:value,reasoning:{effort}}}}}}}});
const finished=(audit,turnId='turn-1')=>audit({result:{notification:{turnCompleted:{params:{threadId:"thread-1",turn:{id:turnId,status:"TURN_STATUS_COMPLETED"}}}}}});
function executor(observed=model,body='accepted') {return async(parsed,cred,opts)=>{
  opts.onAdmission?.('thread-1','turn-1');
  upstream(opts.onDebugEvent,observed,parsed.effort);finished(opts.onDebugEvent);
  opts.onComplete?.({text:body,threadId:'thread-1',responseId:'response-1',usage:{},toolCalls:[]});
  return Response.json({model:parsed.model,output_text:body,status:'completed'});
};}

test('OpenAI OAuth uses PKCE and stores refreshable credentials encrypted without exposing them',async t=>{
  const {store,root,localAuthPath}=fixture(t);const bot=store.put({mode:'oauth',model});const accessToken=token('oauth-account');let exchange;
  const oauth=new OAuthLogin({store,callbackPort:0,authorizeUrl:'https://auth.example.test/oauth/authorize',tokenUrl:'https://auth.example.test/oauth/token',clientId:'oauth-client-fixture',
    fetchImpl:async(url,init)=>{exchange={url,init};return Response.json({access_token:accessToken,refresh_token:'refresh-secret-fixture'});}});
  t.after(()=>oauth.close());
  const started=await oauth.start(bot.id,bot.revision);const authorization=new URL(started.authorizationUrl);const state=authorization.searchParams.get('state');
  const challenge=authorization.searchParams.get('code_challenge');const redirectUri=authorization.searchParams.get('redirect_uri');
  assert.equal(authorization.origin,'https://auth.example.test');assert.equal(authorization.searchParams.get('response_type'),'code');
  assert.equal(authorization.searchParams.get('code_challenge_method'),'S256');assert.match(state,/^[A-Za-z0-9_-]{43}$/);assert.match(challenge,/^[A-Za-z0-9_-]{43}$/);
  const redirect=new URL(redirectUri);const callback=`http://127.0.0.1:${redirect.port}/auth/callback?${new URLSearchParams({code:'authorization-code-fixture',state})}`;
  const response=await fetch(callback,{headers:{connection:'close'}});assert.equal(response.status,200);const page=await response.text();
  assert.match(page,/OAuth 登录完成/);assert.ok(!page.includes(accessToken));assert.ok(!page.includes('refresh-secret-fixture'));
  const params=new URLSearchParams(exchange.init.body);assert.equal(exchange.url,'https://auth.example.test/oauth/token');
  assert.equal(params.get('grant_type'),'authorization_code');assert.equal(params.get('code'),'authorization-code-fixture');assert.equal(params.get('redirect_uri'),redirectUri);
  assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'),challenge);
  const status=oauth.status(started.id);assert.equal(status.status,'completed');assert.equal(status.bot.credential.source,'oauth');
  assert.equal(status.bot.credential.configured,true);assert.ok(!JSON.stringify(status).includes(accessToken));assert.ok(!JSON.stringify(status).includes('refresh-secret-fixture'));
  assert.equal(store.decrypt(store.get(bot.id)).accessToken,accessToken);assert.equal(store.decrypt(store.get(bot.id)).refreshToken,'refresh-secret-fixture');
  assert.ok(!fs.readFileSync(store.file,'utf8').includes(accessToken));assert.ok(!fs.readFileSync(store.file,'utf8').includes('refresh-secret-fixture'));
  const saved=store.get(bot.id);store.saveOAuthCredential(bot.id,{...store.decrypt(saved),expires:Date.now()-1000},saved.revision);
  const restored=new BotStore({root,localAuthPath,fetchImpl:async(_url,init)=>{
    const request=JSON.parse(init.body);assert.equal(request.grant_type,'refresh_token');assert.equal(request.refresh_token,'refresh-secret-fixture');
    return Response.json({access_token:token('oauth-account'),refresh_token:'rotated-refresh-fixture'});
  }});
  assert.equal((await restored.credential(bot.id)).source,'oauth');
  assert.equal(restored.publicBot(restored.get(bot.id)).credential.source,'oauth');
  assert.equal(restored.decrypt(restored.get(bot.id)).refreshToken,'rotated-refresh-fixture');
});

test('OAuth localhost callback accepts both IPv4 and IPv6 loopback connections',async t=>{
  const {store}=fixture(t);const ipv4Bot=store.put({mode:'oauth',model});const ipv6Bot=store.put({mode:'oauth',model});
  const oauth=new OAuthLogin({store,callbackPort:0,authorizeUrl:'https://auth.example.test/oauth/authorize',tokenUrl:'https://auth.example.test/oauth/token',
    fetchImpl:async()=>Response.json({access_token:token('oauth-loopback'),refresh_token:'loopback-refresh-fixture'})});
  t.after(()=>oauth.close());
  const ipv4=await oauth.start(ipv4Bot.id,ipv4Bot.revision);const ipv6=await oauth.start(ipv6Bot.id,ipv6Bot.revision);
  const ipv4Redirect=new URL(new URL(ipv4.authorizationUrl).searchParams.get('redirect_uri'));
  const ipv6Redirect=new URL(new URL(ipv6.authorizationUrl).searchParams.get('redirect_uri'));
  assert.equal(ipv4Redirect.hostname,'localhost');assert.equal(ipv4Redirect.port,ipv6Redirect.port);
  const callbackPath=started=>`/auth/callback?${new URLSearchParams({code:'authorization-code-fixture',state:new URL(started.authorizationUrl).searchParams.get('state')})}`;
  const ipv4Response=await fetch(`http://127.0.0.1:${ipv4Redirect.port}${callbackPath(ipv4)}`,{headers:{connection:'close'}});
  const ipv6Response=await fetch(`http://[::1]:${ipv6Redirect.port}${callbackPath(ipv6)}`,{headers:{connection:'close'}});
  assert.equal(ipv4Response.status,200);assert.equal(ipv6Response.status,200);
  assert.equal(oauth.status(ipv4.id).status,'completed');assert.equal(oauth.status(ipv6.id).status,'completed');
});

test('OAuth callback port conflict releases a partially started IPv4 listener',async t=>{
  const {store}=fixture(t);const bot=store.put({mode:'oauth',model});
  const blocker=http.createServer();await new Promise(resolve=>blocker.listen(0,'::1',resolve));
  t.after(()=>new Promise(resolve=>blocker.close(resolve)));
  const port=blocker.address().port;
  const oauth=new OAuthLogin({store,callbackPort:port,authorizeUrl:'https://auth.example.test/oauth/authorize'});t.after(()=>oauth.close());
  await assert.rejects(oauth.start(bot.id,bot.revision),error=>error.code==='oauth_callback_unavailable'&&error.status===409);
  const probe=http.createServer();
  await new Promise((resolve,reject)=>{probe.once('error',reject);probe.listen(port,'127.0.0.1',resolve);});
  await new Promise(resolve=>probe.close(resolve));
});

test('Cancelling OAuth during token exchange prevents a late callback from saving credentials',async t=>{
  const {store}=fixture(t);const bot=store.put({mode:'oauth',model});let releaseExchange,markExchangeStarted;
  const exchangePending=new Promise(resolve=>{releaseExchange=resolve;});const exchangeStarted=new Promise(resolve=>{markExchangeStarted=resolve;});
  const oauth=new OAuthLogin({store,callbackPort:0,authorizeUrl:'https://auth.example.test/oauth/authorize',tokenUrl:'https://auth.example.test/oauth/token',
    fetchImpl:()=>{markExchangeStarted();return exchangePending;}});
  t.after(()=>oauth.close());
  const started=await oauth.start(bot.id,bot.revision);const authorization=new URL(started.authorizationUrl);const redirect=new URL(authorization.searchParams.get('redirect_uri'));
  const callback=`http://127.0.0.1:${redirect.port}/auth/callback?${new URLSearchParams({code:'authorization-code-fixture',state:authorization.searchParams.get('state')})}`;
  const callbackResponse=fetch(callback,{headers:{connection:'close'}});await exchangeStarted;assert.equal(oauth.cancel(started.id).status,'cancelled');
  releaseExchange(Response.json({access_token:token('late-account'),refresh_token:'late-refresh-fixture'}));
  assert.equal((await callbackResponse).status,400);assert.equal(oauth.status(started.id).status,'cancelled');
  assert.equal(store.get(bot.id).secret,undefined);assert.equal(store.publicBot(store.get(bot.id)).credential.configured,false);
});

test('OAuth management routes keep start, status and cancellation behind CSRF',async t=>{
  const {store}=fixture(t);const bot=store.put({mode:'oauth',model});const config={root:os.tmpdir(),host:'127.0.0.1',port:0};
  const oauthLogin=new OAuthLogin({store,callbackPort:0,authorizeUrl:'https://auth.example.test/oauth/authorize'});let router;
  const server=http.createServer((req,res)=>router.handle(req,res));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await oauthLogin.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  config.port=server.address().port;router=createBotHttp({config,store,oauthLogin,runtime:{instanceId:'oauth-test'},shutdown:()=>{}});
  const base=`http://127.0.0.1:${config.port}`;const system=await fetch(`${base}/api/system`).then(response=>response.json());
  const startPath=`/api/bots/${bot.id}/oauth`;const body=JSON.stringify({revision:bot.revision});
  assert.equal((await fetch(`${base}${startPath}`,{method:'POST',headers:{'content-type':'application/json'},body})).status,403);
  const headers={'content-type':'application/json','x-csrf-token':system.csrfToken};
  const startedResponse=await fetch(`${base}${startPath}`,{method:'POST',headers,body});assert.equal(startedResponse.status,201);
  const started=await startedResponse.json();const statusPath=`/api/oauth/${started.id}`;
  assert.equal((await fetch(`${base}${statusPath}`)).status,403);
  assert.equal((await fetch(`${base}${statusPath}`,{headers:{'x-csrf-token':system.csrfToken}}).then(response=>response.json())).status,'pending');
  assert.equal((await fetch(`${base}${statusPath}`,{method:'DELETE'})).status,403);
  const cancelled=await fetch(`${base}${statusPath}`,{method:'DELETE',headers:{'x-csrf-token':system.csrfToken}}).then(response=>response.json());
  assert.equal(cancelled.status,'cancelled');
});

test('Main process exposes confirmed priority and optional context; HTTP routes preserve explicit Fast, max and defaults',async t=>{
  const {root,store}=fixture(t);const bot=store.put({mode:'token',accessToken:token(),model});
  const config={root,host:'127.0.0.1',port:0,apiKey:'fixture-api-key',defaults:{serviceTier:'priority'},aeon:{extendedContext:true}};
  const modelRows=async()=>({data:{values:[{id:model,serviceTiers:{values:[{id:'priority'}]},contextWindow:872000,supportedReasoningEfforts:['high','max']},{id:'no-entitlement-proof'}]}});
  const seen=[];
  const service=new BotService({store,config,rpc:modelRows,execute:async(p,c,o)=>{
    seen.push(p);
    const onAdmission=(threadId,turnId)=>o.onAdmission?.(threadId,turnId);
    return executor()(p,c,{...o,onAdmission:(threadId,turnId)=>{
      onAdmission(threadId,turnId);
      if(seen.length===1)o.onDebugEvent({result:{notification:{configurationUpdate:{params:{threadId,turnId,serviceTier:'default'}}}}});
    }});
  }});
  let router;const server=http.createServer((req,res)=>router.handle(req,res));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  config.port=server.address().port;router=createBotHttp({config,store,service,runtime:{instanceId:'core-fixture'},shutdown:()=>{}});
  const base='http://127.0.0.1:'+config.port;
  const headers={'authorization':'Bearer fixture-api-key','content-type':'application/json','x-dot2api-bot':bot.id};
  const list=await fetch(base+'/v1/models',{headers}).then(r=>r.json());
  assert.deepEqual(list.data[0].serviceTiers,['priority']);assert.equal(list.data[0].fast,true);
  assert.equal(list.data[0].context_length,828400);assert.equal(list.data[1].fast,false);
  const request=(route,body,extra={})=>fetch(base+route,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
  const first=await request('/v1/responses',{input:'fixture',reasoning:{effort:'max'},service_tier:'auto',speed:'fast'});
  assert.equal(first.status,200);assert.equal(first.headers.get('x-dot2api-requested-service-tier'),'fast');
  assert.equal(seen[0].effort,'max');assert.equal(first.headers.get('x-dot2api-observed-service-tier'),'default');
  const second=await request('/v1/chat/completions',{messages:[{role:'user',content:'fixture'}],reasoning:{effort:'high'},reasoning_effort:'max',service_tier:'auto'});
  assert.equal(second.status,200);assert.equal(second.headers.get('x-dot2api-observed-service-tier'),null);
  assert.equal(seen[1].serviceTier,'fast');assert.equal(seen[1].effort,'max');
  assert.equal((await request('/v1/messages',{messages:[{role:'user',content:'fixture'}],service_tier:'auto'},{'x-codex-service-tier':'flex'})).status,200);
  assert.equal(seen[2].serviceTier,'flex');
  assert.equal((await request('/v1/responses',{input:'fixture',service_tier:'default',speed:'fast'})).status,200);
  assert.equal(seen[3].serviceTier,null);
  const rejected=await request('/v1/responses',{input:[{role:'user',content:[{type:'input_file',file_id:'fixture-private-file'}]}]});
  assert.equal(rejected.status,422);assert.equal((await rejected.json()).error.code,'file_attachment_unsupported');assert.equal(seen.length,4);
});

test('Main process maps buffered schema/context/permission SSE errors without releasing output or retrying',async t=>{
  const {store}=fixture(t);const bot=store.put({mode:'token',accessToken:token(),model});let count=0;
  const expected=[['invalid_json_schema',400,'invalid_json_schema'],['context_length_exceeded',400,'context_length_exceeded'],['permission_error',403,'upstream_auth_failed']];
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{
    const code=expected[count++][0];o.onAdmission?.('thread-1','turn-1');
    return new Response('data: {"delta":"not released"}\n\nevent: error\ndata: '+JSON.stringify({type:'error',code,message:'fixture error'})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  for(const [,status,code] of expected)await assert.rejects(service.run(bot.id,'responses',{input:'fixture',stream:true}),e=>e.status===status&&e.code===code&&!e.message.includes('not released'));
  assert.equal(count,3);
});

test('Atomic state storage retries transient Windows sharing locks without deleting the destination', {skip:process.platform!=='win32'},t=>{
  const {root}=fixture(t);const target=path.join(root,'fixture-state.json');atomicPrivateJson(target,{old:true});
  const original=fs.renameSync;let attempts=0;
  t.mock.method(fs,'renameSync',(src,dst)=>{
    assert.equal(dst,target);
    assert.deepEqual(JSON.parse(fs.readFileSync(dst,'utf8')),{old:true});
    if(++attempts<3)throw Object.assign(new Error('fixture sharing violation'),{code:'EPERM'});
    return original(src,dst);
  });
  atomicPrivateJson(target,{saved:true});assert.equal(attempts,3);
  assert.deepEqual(JSON.parse(fs.readFileSync(target,'utf8')),{saved:true});
  assert.equal(fs.readdirSync(root).filter(name=>name.endsWith('.tmp')).length,0);
});

test('Atomic state storage preserves old data on permanent access denial',t=>{
  const {root}=fixture(t);const target=path.join(root,'fixture-state.json');atomicPrivateJson(target,{old:true});
  t.mock.method(fs,'renameSync',()=>{throw Object.assign(new Error('fixture access denial'),{code:'EACCES'});});
  assert.throws(()=>atomicPrivateJson(target,{discard:true}),{code:'EACCES'});
  assert.deepEqual(JSON.parse(fs.readFileSync(target,'utf8')),{old:true});
  assert.equal(fs.readdirSync(root).filter(name=>name.endsWith('.tmp')).length,0);
});

test('Access modes are local, token or standalone OpenAI OAuth',t=>{
  const {store}=fixture(t);
  assert.throws(()=>store.put({mode:'dot-link',model}),e=>e.code==='invalid_mode');
  const oauth=store.put({mode:'oauth',model});assert.equal(oauth.authSource,'oauth');assert.equal(oauth.credential.configured,false);
  assert.throws(()=>store.put({accessToken:token()},oauth.id),e=>e.code==='credential_source_mismatch');
  const manual=store.put({mode:'token',accessToken:token(),model});
  const oauthToken=token('oauth');const switched=store.saveOAuthCredential(manual.id,{accessToken:oauthToken,refreshToken:'r',source:'oauth'},manual.revision);
  assert.equal(switched.mode,'oauth');assert.equal(switched.authSource,'oauth');assert.equal(store.decrypt(store.get(manual.id)).accessToken,oauthToken);
});
test('Credential encryption at rest, no token in public view, restarts and blank edit preserve it',t=>{
  const {store,root,localAuthPath}=fixture(t);const secret=token();const b=store.put({mode:'token',name:'test',model,accessToken:secret});
  assert.equal(b.credential.configured,true);assert.ok(!JSON.stringify(store.list()).includes(secret));assert.ok(!fs.readFileSync(store.file,'utf8').includes(secret));
  store.put({name:'renamed',accessToken:''},b.id);assert.equal(store.decrypt(store.get(b.id)).accessToken,secret);
  const restored=new BotStore({root,localAuthPath});assert.equal(restored.decrypt(restored.get(b.id)).accessToken,secret);
  assert.throws(()=>store.remove('default'),e=>e.status===409);assert.throws(()=>store.put({model:'auto/'+model}),e=>e.status===422);
});
test('Local credentials never fall back to Magpie and imported credentials stay separate',async t=>{
  const {store,localAuthPath}=fixture(t);await assert.rejects(store.credential('default'),e=>e.code==='local_auth_missing');
  const local=token('local');fs.writeFileSync(localAuthPath,JSON.stringify({tokens:{access_token:local}}));
  const b=store.put({mode:'token',accessToken:token('other'),model});assert.equal((await store.credential(b.id)).accountId,'other');assert.equal((await store.credential('default')).accountId,'local');
  store.put({accessToken:token('expired',1)},b.id);await assert.rejects(store.credential(b.id),e=>e.code==='token_expired');
});
test('Auth JSON import retains refresh token without leaking it',t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',authJson:JSON.stringify({tokens:{access_token:token(),refresh_token:'test-refresh'}})});
  assert.equal(b.credential.hasRefreshToken,true);assert.ok(!JSON.stringify(b).includes('test-refresh'));
});
test('Identity match is exact, no substring or self-reported assistant match',()=>{
  const a=new IdentityAudit('gpt-6.2-astra','ultra');upstream(x=>a.accept(x),'gpt-6.2-astra-mini','ultra');assert.equal(a.verdict().pass,false);
  const b=new IdentityAudit(model,'high');
  const item={message:{role:'assistant',content:[{text:`<model_instructions>The current model is ${model}.</model_instructions>`}]}};
  b.accept({result:{notification:{rawResponseItemCompleted:{params:{item}}}}});
  assert.equal(b.verdict().pass,false);
});
test('Fast evidence only comes from current-turn structured configuration and conflicts remain unknown',()=>{
  const audit=new IdentityAudit(model,'high');audit.bind('thread-1','turn-1');
  const config=(turnId,serviceTier,threadId='thread-1')=>audit.accept({result:{notification:{configurationUpdate:{params:{turnId,threadId,serviceTier,model,effort:'high'}}}}});
  config('old','fast');config('turn-1','fast','foreign');
  assert.equal(audit.verdict().observedServiceTier,null);assert.equal(audit.verdict().serviceTierEvidence,'missing');
  config('turn-1',{string:'priority'});
  assert.equal(audit.verdict().observedServiceTier,'fast');assert.equal(audit.verdict().serviceTierEvidence,'current-turn-configuration');
  config('turn-1','auto');assert.equal(audit.verdict().observedServiceTier,'fast');
  config('turn-1',{null:{}});assert.equal(audit.verdict().observedServiceTier,null);
  assert.equal(audit.verdict().serviceTierEvidence,'conflicting');assert.equal(audit.verdict().pass,true);
});

test('Main process rejects unsupported custom grammar and local workspace claims before auth or execution',async t=>{
  const {store}=fixture(t);
  const s=new BotService({store,config:{},rpc:async()=>assert.fail('must not use discovery'),execute:async()=>assert.fail('must not submit')});
  for(const [body,code] of [
    [{input:'fixture',tools:[{type:'custom',name:'apply_patch',format:{type:'grammar',syntax:'lark',definition:'start: "x"'}}]},'custom_tool_unsupported'],
    [{input:[{type:'custom_tool_call_output',call_id:'fixture',output:'mock'}]},'custom_tool_unsupported'],
    [{input:'fixture',cwd:'fixture/workspace',sandbox:'workspace-write'},'workspace_execution_unsupported']
  ])await assert.rejects(s.run('default','responses',body),e=>e.status===422&&e.code===code);
});

test('Synthetically echoed response.model is not identity evidence',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let count=0;
  const service=new BotService({store,config:{audit:{retries:1}},rpc,execute:async p=>{count++;return Response.json({model:p.model,output_text:'never delivered'});}});
  await assert.rejects(service.run(b.id,'responses',{input:'hi'}),e=>e.code==='upstream_incomplete'&&!/never delivered/.test(e.message));assert.equal(count,1);
});
test('Mismatch is discarded; retries keep the requested model and only matching output passes',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});const seen=[];
  const service=new BotService({store,config:{audit:{retries:1}},rpc,execute:async(p,c,o)=>{
    seen.push(p.model);return executor(seen.length===1?'wrong-model':model,seen.length===1?'WRONG':'RIGHT')(p,c,o);
  }});
  const r=await service.run(b.id,'responses',{input:'hi'});assert.deepEqual(seen,[model,model]);assert.equal(r.text,'RIGHT');assert.ok(!r.bytes.toString().includes('WRONG'));assert.equal(r.audit.attempts.length,2);
});
test('Streams buffer until audit and discard mismatched attempt deltas',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let n=0;
  const service=new BotService({store,config:{audit:{retries:1}},rpc,execute:async(p,c,o)=>{
    n++;o.onAdmission?.('thread-1','turn-1');upstream(o.onDebugEvent,n===1?'wrong':model,p.effort);finished(o.onDebugEvent);
    return new Response(`event: response.output_text.delta\ndata: {"delta":"${n===1?'WRONG':'RIGHT'}"}\n\n`,{headers:{'content-type':'text/event-stream'}});
  }});
  const r=await service.run(b.id,'responses',{input:'hi',stream:true});assert.ok(r.bytes.toString().includes('RIGHT'));assert.ok(!r.bytes.toString().includes('WRONG'));
});
test('Unsupported effort is rejected instead of clamped',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let n=0;
  const service=new BotService({store,config:{},rpc,execute:async()=>n++});
  await assert.rejects(service.run(b.id,'responses',{input:'hi',reasoning:{effort:'ultra'}}),e=>e.code==='effort_unavailable');assert.equal(n,0);
});
test('Separate Bots receive distinct credentials and session managers',async t=>{
  const {store}=fixture(t);const a=store.put({mode:'token',accessToken:token('A'),model}), b=store.put({mode:'token',accessToken:token('B'),model});const managers=[];const accounts=[];
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{managers.push(o.sessionManager);accounts.push(c.accountId);return executor()(p,c,o);}});
  await service.run(a.id,'responses',{input:'a'});await service.run(b.id,'responses',{input:'b'});assert.deepEqual(accounts,['A','B']);assert.notEqual(managers[0],managers[1]);
  await assert.rejects(service.run(b.id,'responses',{input:'c',previous_response_id:'someone-elses-id'}),e=>e.code==='unknown_previous_response');
});
test('Management needs same-origin CSRF; API auth enforced; check does not generate',async t=>{
  const {store,root}=fixture(t);fs.mkdirSync(path.join(root,'public'));fs.writeFileSync(path.join(root,'public','index.html'),'<meta name="csrf-token" content="__CSRF_TOKEN__">');
  const b=store.put({mode:'token',accessToken:token(),model});let generated=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{generated++;return executor()(p,c,o);}});
  const config={root,host:'127.0.0.1',port:0,apiKey:'local-test-api-key',agents:{}};let router;
  const server=http.createServer((req,res)=>router.handle(req,res));await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{server.closeAllConnections();server.close();});
  config.port=server.address().port;router=createBotHttp({config,store,service,runtime:{instanceId:'unit',controlToken:'private-control'},shutdown:()=>{}});const base=`http://127.0.0.1:${config.port}`;
  const system=await fetch(base+'/api/system').then(r=>r.json());const headers={'x-csrf-token':system.csrfToken,'content-type':'application/json'};
  assert.equal((await fetch(base+'/api/bots')).status,403);
  assert.equal((await fetch(base+'/api/bots',{headers:{...headers,origin:'https://evil.test'}})).status,403);
  assert.equal((await fetch(base+'/api/bots',{headers})).status,200);
  assert.equal((await fetch(base+`/api/bots/${b.id}/check`,{method:'POST',headers,body:'{}'})).status,200);assert.equal(generated,0);
  assert.equal((await fetch(base+'/v1/models')).status,401);
  assert.equal((await fetch(base+'/v1/responses',{method:'POST',headers:{...headers,authorization:'Bearer local-test-api-key','x-dot2api-bot':b.id},body:JSON.stringify({model,input:'hi'})})).status,200);
  assert.equal((await fetch(base+'/_control/shutdown',{method:'POST'})).status,403);
  assert.equal((await fetch(base+`/api/bots/${b.id}`,{method:'PATCH',headers,body:'{oops'})).status,400);
  const result=await fetch(base+'/api/bots',{headers}).then(r=>r.text());assert.ok(!result.includes(token()));
});

for(const failRefresh of [false,true])test(`Management model refresh ${failRefresh?'reports upstream failure instead of cached success':'always fetches live, including after a connection check'}`,async t=>{
  const {store,root}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const service=new BotService({store,config:{},rpc:async()=>{
    calls++;
    if(failRefresh&&calls===2)throw new BotError(502,'fixture_unavailable','Fixture catalog unavailable');
    const catalog=await rpc();catalog.data.values[0].displayName=`Catalog ${calls}`;return catalog;
  },execute:async()=>{assert.fail('Model refresh must not generate');}});
  const config={root,host:'127.0.0.1',port:0,agents:{}};let router;
  const server=http.createServer((req,res)=>router.handle(req,res));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{server.closeAllConnections();server.close();});
  config.port=server.address().port;
  router=createBotHttp({config,store,service,runtime:{instanceId:'models-test'},shutdown:()=>{}});
  const base=`http://127.0.0.1:${config.port}`;
  const system=await fetch(base+'/api/system').then(r=>r.json());const headers={'x-csrf-token':system.csrfToken};
  const modelsUrl=base+`/api/bots/${b.id}/models`;
  const first=await fetch(modelsUrl,{headers}).then(r=>r.json());assert.equal(first.source,'live');
  const second=await fetch(modelsUrl,{headers});
  if(failRefresh){
    assert.equal(second.status,502);assert.equal((await second.json()).error.code,'fixture_unavailable');assert.equal(calls,2);
  }else{
    const catalog=await second.json();assert.equal(catalog.source,'live');assert.equal(calls,2);
    assert.equal(catalog.data[0].display_name,'Catalog 2');
    const checked=await fetch(base+`/api/bots/${b.id}/check`,{method:'POST',headers});assert.equal(checked.status,200);assert.equal(calls,3);
    assert.equal((await fetch(modelsUrl,{headers}).then(r=>r.json())).source,'live');assert.equal(calls,4);
  }
  const before=calls;
  const cached=await fetch(base+'/v1/models',{headers:{'x-dot2api-bot':b.id}}).then(r=>r.json());
  assert.equal(cached.source,'live-cache');assert.equal(calls,before);
  assert.equal(cached.data[0].display_name,`Catalog ${failRefresh?1:4}`);
});

test('Foreign-turn tool call can never be released as current output',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});
  const service=new BotService({store,config:{audit:{retries:0}},rpc,execute:async(p,c,o)=>{
    o.onAdmission?.('thread-1','turn-1');
    upstream(o.onDebugEvent,model,'high','turn-1');
    o.onDebugEvent({result:{serverRequest:{itemToolCall:{params:{turnId:'turn-0',threadId:'thread-1',tool:'shell',arguments:'OLD-TURN'}}}}});
    o.onComplete?.({text:'',threadId:'thread-1',toolCalls:[{name:'shell',argumentsJson:'OLD-TURN'}]});
    return new Response('event: x\ndata: {}\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  await assert.rejects(service.run(b.id,'responses',{input:'hi'}),e=>e.code==='upstream_incomplete');
});

test('Same-turn tool park is a valid terminal and stays releasable',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});
  const service=new BotService({store,config:{audit:{retries:0}},rpc,execute:async(p,c,o)=>{
    o.onAdmission?.('thread-1','turn-1');
    upstream(o.onDebugEvent,model,'high','turn-1');
    o.onDebugEvent({result:{serverRequest:{itemToolCall:{params:{turnId:'turn-1',threadId:'thread-1',tool:'shell',arguments:'CURRENT'}}}}});
    o.onComplete?.({text:'',threadId:'thread-1',toolCalls:[{name:'shell',argumentsJson:'CURRENT'}]});
    return new Response('event: x\ndata: {}\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  const r=await service.run(b.id,'responses',{input:'hi'});
  assert.equal(r.audit.pass,true);assert.equal(r.audit.toolCalls,1);assert.equal(r.audit.foreignToolCalls,0);
});

test('Audit verdict preserves an explicit upstream failure',()=>{
  const audit=new IdentityAudit(model,'high');audit.bind('thread-1','turn-1');
  upstream(e=>audit.accept(e));
  audit.accept({result:{notification:{error:{params:{threadId:'thread-1',turnId:'turn-1',willRetry:false}}}}});
  assert.equal(audit.verdict().failed,true);
  assert.equal(audit.verdict().pass,false);
});

// Keep the real ASB client and all three translators; only replace network I/O.
for(const protocol of ['responses','chat','anthropic'])for(const stream of [false,true])for(const fail of [false,true]){
  test(`Real ${protocol} ${stream?'SSE':'JSON'} ${fail?'blocks a failed tool turn':'releases a valid tool park'}`,async t=>{
    const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let admissions=0;
    const events=[];upstream(e=>events.push(e));
    events.push({result:{serverRequest:{itemToolCall:{id:{string:'request-1'},params:{threadId:'thread-1',turnId:'turn-1',callId:'call-1',tool:'fixture_tool',arguments:'{}'}}}}});
    if(fail)events.push({result:{notification:{error:{params:{threadId:'thread-1',turnId:'turn-1',willRetry:false,error:{message:'fixture failure'}}}}}});
    const fetchImpl=async(_url,init)=>{
      const {method}=JSON.parse(init.body);
      if(method===RPC_METHODS.PREWARM)return Response.json({thread:{id:'thread-1'}});
      if(method===RPC_METHODS.ADD_USER_MESSAGE){admissions++;return Response.json({turn:{id:'turn-1'}});}
      if(method===RPC_METHODS.ATTACH)return new Response(events.map(e=>JSON.stringify(e)).join('\n')+'\n',{headers:{'content-type':'application/x-ndjson'}});
      throw new Error(`Unexpected fixture RPC: ${method}`);
    };
    const service=new BotService({store,config:{audit:{retries:2,requireModelEvidence:false}},rpc,fetchImpl});
    const body={stream,...(protocol==='responses'?{input:'fixture input'}:{messages:[{role:'user',content:'fixture input'}]})};
    if(fail)await assert.rejects(service.run(b.id,protocol,body),e=>e.status===502&&e.code==='upstream_failed'&&!e.message.includes('fixture_tool'));
    else {
      const result=await service.run(b.id,protocol,body);
      assert.equal(result.audit.acceptable,true);assert.ok(result.bytes.toString().includes('fixture_tool'));
    }
    assert.equal(admissions,1,'failed turns must not be retried');
    assert.equal(service.locks.size,0);
  });
}

test('Model-default effort survives saving, edits and a store restart',t=>{
  const {store,root,localAuthPath}=fixture(t);
  const b=store.put({name:'Default effort',mode:'token',accessToken:token(),model,effort:''});
  assert.equal(b.effort,'');assert.equal(store.put({name:'Renamed'},b.id).effort,'');
  assert.equal(new BotStore({root,localAuthPath}).get(b.id).effort,'');
  assert.throws(()=>store.put({effort:'invalid'},b.id),e=>e.code==='invalid_effort');
});

test('Model-default effort resolves from the selected live catalog entry',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model,effort:''});let seen;
  const catalog=await rpc();catalog.data.values[0].defaultReasoningEffort='low';
  const service=new BotService({store,config:{},rpc:async()=>catalog,execute:async(p,c,o)=>{seen=p.effort;return executor()(p,c,o);}});
  const result=await service.run(b.id,'responses',{input:'hello'});
  assert.equal(seen,'low');assert.equal(result.audit.requestedEffort,'low');
  await service.run(b.id,'responses',{input:'hello',reasoning:{effort:'high'}});assert.equal(seen,'high');
});

for(const defaultEffort of [null,'ultra'])test(`Invalid catalog default ${defaultEffort} stops before execution`,async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model,effort:''});let calls=0;
  const catalog=await rpc();catalog.data.values[0].defaultReasoningEffort=defaultEffort;
  const service=new BotService({store,config:{},rpc:async()=>catalog,execute:async()=>calls++});
  await assert.rejects(service.run(b.id,'responses',{input:'hello'}),e=>e.code==='effort_unavailable');assert.equal(calls,0);
});

test('Anthropic output_config.effort takes precedence over Bot and generic defaults',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let seen;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{seen=p.effort;return executor()(p,c,o);}});
  const result=await service.run(b.id,'anthropic',{messages:[{role:'user',content:'hello'}],output_config:{effort:'low'},reasoning:{effort:'high'}});
  assert.equal(seen,'low');assert.equal(result.audit.requestedEffort,'low');
});

test('Unsupported Anthropic output_config.effort is rejected, not replaced',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{calls++;return executor()(p,c,o);}});
  await assert.rejects(service.run(b.id,'anthropic',{messages:[{role:'user',content:'hello'}],output_config:{effort:'ultra'}}),e=>e.code==='effort_unavailable');assert.equal(calls,0);
});

test('Anthropic thinking follows the translator high-effort contract',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model,effort:'low'});let seen;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{seen=p.effort;return executor()(p,c,o);}});
  await service.run(b.id,'anthropic',{messages:[{role:'user',content:'hello'}],thinking:{type:'enabled',budget_tokens:1024}});
  assert.equal(seen,'high');
});

// Exercise the shipped UI functions without adding a production test export or DOM dependency.
const uiSource=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const uiHelpers=uiSource.slice(uiSource.indexOf('  function text('),uiSource.indexOf('  function collectSecrets('));
const uiResult=uiSource.slice(uiSource.indexOf('  function normalizeTestResult('),uiSource.indexOf('  async function sendTest('));
const normalizeUiResult=new Function(uiHelpers+uiResult+'return normalizeTestResult;')();
const uiBinding={id:'conv_fixture',model,effort:'high',threadId:'thread-1'};
function uiResponse({verified=true,acceptable=true,policy='strict-model-and-effort-evidence'}={}){
  return {ok:true,model,requested_model:model,effort:'high',conversation_id:'conv_fixture',thread_id:'thread-1',text:'fixture output',audit:{pass:verified,acceptable,modelVerified:verified,effortVerified:true,
    observedModel:verified?model:null,observedEffort:'high',evidenceSource:['configurationUpdate'],policy,attempts:[{}]}};
}

test('UI displays a verified response with array evidence as success',()=>{
  const result=normalizeUiResult(uiResponse(),uiBinding);
  assert.equal(result.state,'success');assert.equal(result.audit.evidenceSource,'configurationUpdate');assert.equal(result.error,'');
});

test('UI rejects the superseded effort-only policy instead of showing verified success',()=>{
  const result=normalizeUiResult(uiResponse({verified:false,policy:'effort-evidence-required'}),uiBinding);
  assert.equal(result.state,'error');assert.equal(result.audit.acceptable,false);assert.equal(result.audit.modelVerified,false);
  assert.match(result.title,/未放行/);
});

test('UI preserves rejection and exact identity checks',()=>{
  const bot=uiBinding;
  assert.equal(normalizeUiResult(uiResponse({verified:false,acceptable:false}),bot).state,'error');
  const mismatch=uiResponse();mismatch.audit.observedModel='another-model';assert.equal(normalizeUiResult(mismatch,bot).state,'error');
  const failure=uiResponse();failure.audit.failed=true;assert.equal(normalizeUiResult(failure,bot).state,'error');
});

test('Consistency setting defaults on, validates boolean input and survives restart',t=>{
  const {store,root,localAuthPath}=fixture(t);
  assert.deepEqual(store.settings(),{modelConsistencyEnabled:true});
  const before=fs.readFileSync(store.file,'utf8');
  for(const value of [undefined,null,'false',0])assert.throws(()=>store.updateSettings({modelConsistencyEnabled:value}),e=>e.status===422);
  assert.equal(fs.readFileSync(store.file,'utf8'),before);
  assert.deepEqual(store.updateSettings({modelConsistencyEnabled:false}),{modelConsistencyEnabled:false});
  assert.equal(new BotStore({root,localAuthPath}).settings().modelConsistencyEnabled,false);
  store.updateSettings({modelConsistencyEnabled:true});
  assert.equal(new BotStore({root,localAuthPath}).settings().modelConsistencyEnabled,true);
});

test('Missing identity and mismatch retry beyond the old cap and total deadline with the same model and effort',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});const seen=[],managers=[];
  const service=new BotService({store,config:{requestTimeoutMs:500,audit:{retries:2}},rpc,execute:async(p,c,o)=>{
    seen.push([p.model,p.effort]);managers.push(o.sessionManager);o.signal.throwIfAborted();
    o.onAdmission('thread-1','turn-1');
    if(seen.length===2)upstream(o.onDebugEvent,'wrong-model','low');
    if(seen.length===5)upstream(o.onDebugEvent,model,p.effort);
    finished(o.onDebugEvent);
    const text=seen.length===5?'RIGHT':'DISCARDED';o.onComplete({text});
    return Response.json({output_text:text,status:'completed'});
  }});
  const result=await service.run(b.id,'responses',{input:'hello',audit:{enabled:false},modelConsistencyEnabled:false});
  assert.deepEqual(seen,Array.from({length:5},()=>[model,'high']));assert.equal(new Set(managers).size,1);
  assert.equal(result.text,'RIGHT');assert.ok(!result.bytes.includes(Buffer.from('DISCARDED')));
  assert.equal(result.audit.attemptCount,5);assert.equal(result.audit.enabled,true);assert.equal(service.locks.size,0);
});

test('Client cancellation stops an unverified retry during backoff and releases the Bot lock',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});const controller=new AbortController();let calls=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{
    calls++;setTimeout(()=>controller.abort(),30);return executor('wrong')(p,c,o);
  }});
  await assert.rejects(service.run(b.id,'responses',{input:'hello'},{signal:controller.signal}),e=>e.code==='upstream_timeout');
  assert.equal(calls,1);assert.equal(service.locks.size,0);
});

test('Each upstream attempt still times out without retrying transport errors',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const service=new BotService({store,config:{requestTimeoutMs:50},rpc,execute:async(p,c,o)=>{
    calls++;await delay(1000,undefined,{signal:o.signal});return executor()(p,c,o);
  }});
  await assert.rejects(service.run(b.id,'responses',{input:'hello'}),e=>e.code==='upstream_timeout');
  assert.equal(calls,1);assert.equal(service.locks.size,0);
});

for(const observed of [null,'wrong-model'])test(`Disabled consistency releases ${observed??'missing'} identity once without inventing verification`,async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});store.updateSettings({modelConsistencyEnabled:false});let calls=0;
  const service=new BotService({store,config:{audit:{requireModelEvidence:true}},rpc,execute:async(p,c,o)=>{
    calls++;o.onAdmission('thread-1','turn-1');if(observed)upstream(o.onDebugEvent,observed,'low');finished(o.onDebugEvent);
    o.onComplete({text:'unverified output'});return Response.json({status:'completed',output_text:'unverified output'});
  }});
  const result=await service.run(b.id,'responses',{input:'hello'});
  assert.equal(calls,1);assert.equal(result.text,'unverified output');assert.equal(result.audit.policy,'disabled');
  assert.equal(result.audit.enabled,false);assert.equal(result.audit.acceptable,true);assert.equal(result.audit.pass,false);
  assert.equal(result.audit.modelVerified,false);assert.equal(result.audit.effortVerified,false);assert.equal(result.audit.observedModel,observed);
});

test('Switching consistency off while a request is retrying releases its next complete result',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{
    calls++;if(calls===2)store.updateSettings({modelConsistencyEnabled:false});return executor('wrong')(p,c,o);
  }});
  const result=await service.run(b.id,'responses',{input:'hello'});
  assert.equal(calls,2);assert.equal(result.audit.enabled,false);assert.equal(result.audit.policy,'disabled');
});

for(const kind of ['foreign-tool','incomplete','failed','auth'])test(`Disabled consistency still blocks ${kind} and does not retry it`,async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});store.updateSettings({modelConsistencyEnabled:false});let calls=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{
    calls++;o.onAdmission('thread-1','turn-1');
    if(kind==='auth')return Response.json({error:{message:'unauthorized'}},{status:401});
    if(kind!=='incomplete')finished(o.onDebugEvent);
    if(kind==='foreign-tool')o.onDebugEvent({result:{serverRequest:{itemToolCall:{params:{threadId:'thread-1',turnId:'old-turn'}}}}});
    if(kind==='failed')o.onDebugEvent({result:{notification:{error:{params:{threadId:'thread-1',turnId:'turn-1',willRetry:false}}}}});
    return Response.json({status:'completed'});
  }});
  await assert.rejects(service.run(b.id,'responses',{input:'hello'}),e=>e.status===(kind==='auth'?401:502));
  assert.equal(calls,1);assert.equal(service.locks.size,0);
});

test('Previous response text retries on its thread while unmatched tools never execute',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>{
    calls++;return executor(calls===2?'wrong':model)(p,c,o);
  }});
  await service.run(b.id,'responses',{input:'first'});
  const continued=await service.run(b.id,'responses',{input:'next',previous_response_id:'response-1'});
  assert.equal(continued.audit.attemptCount,2);assert.equal(continued.threadId,'thread-1');
  const inputs=[
    ['responses',{input:[{type:'function_call_output',call_id:'call-1',output:'done'}]}],
    ['chat',{messages:[{role:'tool',tool_call_id:'call-1',content:'done'}]}],
    ['anthropic',{messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'call-1',content:'done'}]}]}],
  ];
  for(const [protocol,body] of inputs)await assert.rejects(service.run(b.id,protocol,body),e=>e.code==='unknown_tool_call');
  assert.equal(calls,3);assert.equal(service.locks.size,0);
});

test('Long retry history stays bounded while total attempt count stays accurate',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const service=new BotService({store,config:{},rpc,execute:async(p,c,o)=>executor(++calls===22?model:'wrong')(p,c,o)});
  const result=await service.run(b.id,'responses',{input:'hello'});
  assert.equal(result.audit.attemptCount,22);assert.equal(result.audit.attempts.length,20);
  assert.equal(result.audit.attempts[0].attempt,3);assert.equal(result.audit.attempts.at(-1).attempt,22);
});

test('Management persists consistency settings behind CSRF and API headers report disabled honestly',async t=>{
  const {store,root,localAuthPath}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});let calls=0;
  const config={root,host:'127.0.0.1',port:0,agents:{}};
  const service=new BotService({store,config,rpc,execute:async(p,c,o)=>{calls++;return executor('wrong')(p,c,o);}});let router;
  const server=http.createServer((req,res)=>router.handle(req,res));await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close();});config.port=server.address().port;
  router=createBotHttp({config,store,service,runtime:{instanceId:'settings-test'},shutdown:()=>{}});
  const base=`http://127.0.0.1:${config.port}`;const system=await fetch(base+'/api/system').then(r=>r.json());
  assert.deepEqual(system.settings,{modelConsistencyEnabled:true});
  const headers={'x-csrf-token':system.csrfToken,'content-type':'application/json'};const body=JSON.stringify({modelConsistencyEnabled:false});
  assert.equal((await fetch(base+'/api/settings',{method:'PATCH',headers:{'content-type':'application/json'},body})).status,403);
  assert.equal((await fetch(base+'/api/settings',{method:'PATCH',headers:{...headers,origin:'https://evil.test'},body})).status,403);
  assert.equal((await fetch(base+'/api/settings',{method:'PATCH',headers,body:'{"modelConsistencyEnabled":"false"}'})).status,422);
  const saved=await fetch(base+'/api/settings',{method:'PATCH',headers,body});assert.equal(saved.status,200);
  assert.deepEqual(await saved.json(),{modelConsistencyEnabled:false});assert.equal(calls,0);
  assert.equal(new BotStore({root,localAuthPath}).settings().modelConsistencyEnabled,false);
  const response=await fetch(base+'/v1/responses',{method:'POST',headers:{...headers,'x-dot2api-bot':b.id},body:JSON.stringify({input:'hi'})});
  assert.equal(response.status,200);assert.equal(response.headers.get('x-dot2api-audit'),'disabled');
  assert.equal(response.headers.get('x-dot2api-output-mode'),'buffered');assert.equal(calls,1);
});

test('UI explicitly labels disabled consistency, accepts missing/conflicting evidence and uses the total attempt count',()=>{
  const response=uiResponse({verified:false,policy:'disabled'});
  Object.assign(response.audit,{enabled:false,observedModel:'other-model',observedEffort:'low',evidenceSource:[],attemptCount:42});
  const result=normalizeUiResult(response,uiBinding);
  assert.equal(result.state,'warning');assert.match(result.title,/核验已关闭/);assert.equal(result.audit.modelVerified,false);
  assert.equal(result.audit.attempts,'42');assert.equal(result.error,'');assert.equal(result.audit.acceptable,true);
  response.audit.failed=true;assert.equal(normalizeUiResult(response,uiBinding).state,'error');
});

test('Invalid structured output schemas return 400 before an upstream call',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'token',accessToken:token(),model});
  let calls=0;const service=new BotService({store,config:{},rpc:async()=>{calls++;return rpc();},execute:async(...a)=>{calls++;return executor()(...a);}});
  for(const schema of [undefined,null,[],42,'{}']){
    await assert.rejects(service.run(b.id,'responses',{input:'hi',text:{format:{type:'json_schema',schema}}}),
      e=>e.status===400&&e.code==='invalid_json_schema'&&e.message.includes('text.format.schema'));
    await assert.rejects(service.run(b.id,'chat',{messages:[{role:'user',content:'hi'}],response_format:{type:'json_schema',json_schema:{schema}}}),
      e=>e.status===400&&e.code==='invalid_json_schema'&&e.message.includes('response_format.json_schema.schema'));
  }
  assert.equal(calls,0);
  const schema={type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
  const result=await service.run(b.id,'responses',{input:'hi',text:{format:{type:'json_schema',name:'answer',schema}}});
  assert.ok(result.bytes.toString().includes('accepted'));
});
