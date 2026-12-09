import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { BotStore, parseDotLink, BotError } from '../src/bot-store.js';
import { BotService } from '../src/bot-service.js';
import { IdentityAudit } from '../src/identity-audit.js';
import { createBotHttp } from '../src/bot-http.js';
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
  opts.onComplete?.({text:body,threadId:'mock-thread',usage:{},toolCalls:[]});
  return Response.json({model:parsed.model,output_text:body,status:'completed'});
};}

test('Dots URL is an opaque locator, never a derived thread id',()=>{
  const value=parseDotLink('https://chatgpt.com/dots/abc~123');assert.equal(value.locator,'abc~123');assert.equal(value.threadId,null);assert.equal(value.status,'unverified');
  for(const bad of ['http://chatgpt.com/dots/a','https://evil.test/dots/a','https://chatgpt.com.evil.test/dots/a','https://u:p@chatgpt.com/dots/a','https://chatgpt.com:4433/dots/a','https://chatgpt.com/dots/a/b']) assert.throws(()=>parseDotLink(bad));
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
test('Link binding persists but does not silently use fresh unrelated thread',async t=>{
  const {store}=fixture(t);const b=store.put({mode:'dot-link',authSource:'token',accessToken:token(),model,dotUrl:'https://chatgpt.com/dots/a~b'});
  let calls=0;const service=new BotService({store,config:{audit:{retries:1}},rpc,execute:async()=>{calls++;}});
  const check=await service.check(b.id);assert.equal(check.binding.status,'unverified');assert.equal(calls,0);
  await assert.rejects(service.run(b.id,'responses',{input:'hello'}),e=>e.code==='dot_binding_unverified');assert.equal(calls,0);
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
function uiResponse({verified=true,acceptable=true,policy='strict-model-evidence'}={}){
  return {ok:true,model,requested_model:model,text:'fixture output',audit:{pass:verified,acceptable,modelVerified:verified,effortVerified:true,
    observedModel:verified?model:null,observedEffort:'high',evidenceSource:['configurationUpdate'],policy,attempts:[{}]}};
}

test('UI displays a verified response with array evidence as success',()=>{
  const result=normalizeUiResult(uiResponse(),{model,effort:'high'});
  assert.equal(result.state,'success');assert.equal(result.audit.evidenceSource,'configurationUpdate');assert.equal(result.error,'');
});

test('UI distinguishes permitted output from verified model identity',()=>{
  const result=normalizeUiResult(uiResponse({verified:false,policy:'effort-evidence-required'}),{model,effort:'high'});
  assert.equal(result.state,'warning');assert.equal(result.audit.acceptable,true);assert.equal(result.audit.modelVerified,false);
  assert.match(result.title,/未证实/);assert.equal(result.error,'');
});

test('UI preserves rejection and exact identity checks',()=>{
  const bot={model,effort:'high'};
  assert.equal(normalizeUiResult(uiResponse({verified:false,acceptable:false}),bot).state,'error');
  const mismatch=uiResponse();mismatch.audit.observedModel='another-model';assert.equal(normalizeUiResult(mismatch,bot).state,'error');
  const failure=uiResponse();failure.audit.failed=true;assert.equal(normalizeUiResult(failure,bot).state,'error');
});
