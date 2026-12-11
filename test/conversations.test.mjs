import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { BotStore } from '../src/bot-store.js';
import { BotService } from '../src/bot-service.js';
import { createBotHttp } from '../src/bot-http.js';
import { RPC_METHODS } from '../vendor/codex-aeon/lib/constants.mjs';

const model='gpt-conversation-fixture';
const otherModel='gpt-conversation-other';
const listTurnsMethod='/oaiproto.codex_app_server_backend.ThreadService/ListTurns';
const testRoot=fileURLToPath(new URL('../.test-artifacts/runs/',import.meta.url));
const signal=()=>AbortSignal.timeout(12000);
function token(account='fixture-account',user='fixture-user',revision=1) {
  const payload={exp:Math.floor(Date.now()/1000)+3600,revision,
    'https://api.openai.com/auth':{chatgpt_account_id:account,chatgpt_user_id:user}};
  return `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.fixture-signature`;
}

// Replace only network I/O. ASB admission, translators, audits and stores stay real.
// The cloud map deliberately survives constructing another BotStore/BotService.
function cloudFixture(plan=[]) {
  const threads=new Map(), calls=[];
  const cloud={threads,calls,resumeError:false,respondError:false,readMode:null};
  function publish(thread,turn,spec={}) {
    const events=[];
    const configurationUpdate={};
    if(spec.evidence!=='effort-only'&&spec.evidence!=='none')configurationUpdate.model=spec.model??model;
    if(spec.evidence!=='model-only'&&spec.evidence!=='none')configurationUpdate.reasoning={effort:spec.effort??'high'};
    const params={threadId:thread.id,turnId:turn.id};
    if(Object.keys(configurationUpdate).length)events.push({result:{notification:{rawResponseItemCompleted:{params:{...params,
      turnId:spec.evidenceTurnId??turn.id,item:{configurationUpdate}}}}}});
    if(spec.tool) {
      turn.status='TURN_STATUS_IN_PROGRESS';
      events.push({result:{serverRequest:{itemToolCall:{id:{string:'request-tool-1'},params:{...params,callId:'call-tool-1',tool:'fixture_tool',arguments:'{}'}}}}});
    } else {
      turn.status='TURN_STATUS_COMPLETED';
      events.push({result:{notification:{itemAgentMessageDelta:{params:{...params,delta:spec.text??'accepted'}}}}});
      events.push({result:{notification:{turnCompleted:{params:{threadId:thread.id,turn:{id:turn.id,status:turn.status}}}}}});
    }
    for(const event of events)thread.channel.enqueue(Buffer.from(JSON.stringify(event)+'\n'));
    thread.channel.close();
    thread.channel=null;
  }
  cloud.fetchImpl=async(_url,init)=>{
    init.signal?.throwIfAborted();
    const {method,request={}}=JSON.parse(init.body);
    calls.push({method,request});
    if(method===RPC_METHODS.LIST_MODELS)return Response.json({data:{values:[model,otherModel].map(id=>({id,displayName:id,
      supportedReasoningEfforts:{values:[{reasoningEffort:'high'},{reasoningEffort:'low'}]},defaultReasoningEffort:'high'}))}});
    if(method===RPC_METHODS.PREWARM) {
      const id=`thread-${threads.size+1}`;threads.set(id,{id,turns:[],channel:null});return Response.json({thread:{id}});
    }
    const thread=threads.get(request.threadId);
    assert.ok(thread,`Fixture RPC ${method} uses an existing thread`);
    if(method===RPC_METHODS.RESUME)return cloud.resumeError?Response.json({message:'fixture resume failure'},{status:404}):Response.json({thread:{id:thread.id}});
    if(method===RPC_METHODS.READ_THREAD)return request.includeTurns
      ?Response.json({message:'thread/read does not support includeTurns=true; use thread/turns/list'},{status:400})
      :Response.json({thread:{id:thread.id}});
    if(method===listTurnsMethod){
      const turns=cloud.readMode==='missing'?[]:[...thread.turns].reverse()
        .map(turn=>({id:turn.id,status:cloud.readMode==='active'?'TURN_STATUS_IN_PROGRESS':turn.status}));
      const start=Number(request.cursor??0),end=start+Math.min(request.limit,cloud.readPageSize??request.limit);
      return Response.json({data:{values:turns.slice(start,end)},...(end<turns.length?{nextCursor:String(end)}:{})});
    }
    if(method===RPC_METHODS.ATTACH)return new Response(new ReadableStream({start(controller){thread.channel=controller;},cancel(){thread.channel=null;}}),
      {headers:{'content-type':'application/x-ndjson'}});
    if(method===RPC_METHODS.ADD_USER_MESSAGE) {
      const turn={id:`${thread.id}-turn-${thread.turns.length+1}`,status:'TURN_STATUS_IN_PROGRESS'};
      thread.turns.push(turn);
      const index=calls.filter(c=>c.method===RPC_METHODS.ADD_USER_MESSAGE).length-1;
      publish(thread,turn,plan[index]);return Response.json({turn:{id:turn.id}});
    }
    if(method===RPC_METHODS.RESPOND_SERVER_REQUEST) {
      if(cloud.respondError)return Response.json({message:'fixture delivery uncertain'},{status:502});
      publish(thread,thread.turns.at(-1),cloud.respondSpec);return Response.json({});
    }
    if(method===RPC_METHODS.INTERRUPT_TURN)return Response.json({});
    throw new Error(`Unexpected fixture RPC: ${method}`);
  };
  cloud.of=method=>calls.filter(call=>call.method===method);
  return cloud;
}
function fixture(plan=[]) {
  fs.mkdirSync(testRoot,{recursive:true});
  const root=fs.mkdtempSync(path.join(testRoot,'conversation-'));
  fs.writeFileSync(path.join(root,'.test-run-marker'),'conversation regression fixture\n');
  const localAuthPath=path.join(root,'unused-local-auth.json');
  const cloud=cloudFixture(plan);
  const config={root,host:'127.0.0.1',port:0,requestTimeoutMs:12000,audit:{requireModelEvidence:true},agents:{}};
  const store=new BotStore({root,defaultModel:model,defaultEffort:'high',localAuthPath,fetchImpl:cloud.fetchImpl});
  const bot=store.put({mode:'token',name:'Fixture Bot',model,effort:'high',accessToken:token()});
  const service=new BotService({store,config,fetchImpl:cloud.fetchImpl});
  return {root,localAuthPath,cloud,config,store,bot,service};
}
function restart(f) {
  const store=new BotStore({root:f.root,localAuthPath:f.localAuthPath,fetchImpl:f.cloud.fetchImpl});
  return {store,service:new BotService({store,config:f.config,fetchImpl:f.cloud.fetchImpl})};
}
const run=(f,conversationId,body={input:'fixture input'})=>f.service.run(f.bot.id,'responses',body,{conversationId,signal:signal()});
const responseId=result=>JSON.parse(result.bytes.toString('utf8')).id;

test('Creating a conversation resolves its immutable defaults without generating',async()=>{
  const f=fixture();
  assert.equal(typeof f.service.createConversation,'function','BotService exposes persistent conversation creation');
  const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  assert.ok(conversation.id);assert.equal(conversation.botId,f.bot.id);
  assert.equal(conversation.model,model);assert.equal(conversation.effort,'high');
  assert.equal(conversation.threadId,null);assert.equal(conversation.status,'new');assert.equal(conversation.lastVerified,null);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,0);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,0);
  assert.ok(f.cloud.of(RPC_METHODS.LIST_MODELS).length>0);
  assert.deepEqual(await f.service.getConversation(f.bot.id,conversation.id,{signal:signal()}),conversation);
  assert.ok(!JSON.stringify(conversation).includes(token()));
});

for(const evidence of ['model-only','effort-only'])test(`Strict identity retries ${evidence} evidence on the bound thread`,async()=>{
  const f=fixture([{evidence,text:'DISCARDED'},{text:'VERIFIED'}]);
  const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  const result=await run(f,conversation.id);
  assert.equal(result.text,'VERIFIED');assert.equal(result.conversationId,conversation.id);
  assert.equal(result.audit.attemptCount,2);assert.equal(result.audit.modelVerified,true);assert.equal(result.audit.effortVerified,true);
  assert.ok(!result.bytes.includes(Buffer.from('DISCARDED')));
  assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
  assert.equal(new Set(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).map(c=>c.request.threadId)).size,1);
});

test('A fifth matching attempt preserves the same persistent cloud thread',async()=>{
  const f=fixture([{evidence:'none'},{model:'wrong'},{evidence:'model-only'},{evidence:'effort-only'},{text:'FIFTH'}]);
  const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  const result=await run(f,conversation.id);
  assert.equal(result.text,'FIFTH');assert.equal(result.audit.attemptCount,5);
  const adds=f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE);
  assert.equal(adds.length,5);assert.equal(new Set(adds.map(c=>c.request.threadId)).size,1);
  assert.deepEqual(adds.map(c=>[c.request.model,c.request.effort]),Array.from({length:5},()=>[model,'high']));
  assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.PREWARM)[0].request.ephemeral,false);
});

test('Two rounds and a process-style restart reuse one conversation thread',async()=>{
  const f=fixture();const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  const first=await run(f,conversation.id,{input:'first'});
  const second=await run(f,conversation.id,{input:'second'});
  const restored=restart(f);
  const third=await run({...f,...restored},conversation.id,{input:'third'});
  assert.equal(first.threadId,second.threadId);assert.equal(second.threadId,third.threadId);
  assert.equal(third.conversationId,conversation.id);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
  const metadata=await restored.service.getConversation(f.bot.id,conversation.id,{signal:signal()});
  assert.equal(metadata.threadId,first.threadId);assert.equal(metadata.status,'idle');assert.ok(metadata.lastVerified);
});

test('Requests with identical message contents remain independent without a conversation selector',async()=>{
  const f=fixture();const first=await run(f,undefined);const second=await run(f,undefined);
  assert.ok(first.conversationId);assert.ok(second.conversationId);assert.notEqual(first.conversationId,second.conversationId);
  assert.notEqual(first.threadId,second.threadId);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,2);
  assert.notEqual(f.service.sessions.get(first.conversationId),f.service.sessions.get(second.conversationId));
});

for(const body of [{model:otherModel,input:'conflict'},{reasoning:{effort:'low'},input:'conflict'}])test(`Explicit binding conflict ${JSON.stringify(body)} stops before admission`,async()=>{
  const f=fixture();const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  f.store.updateSettings({modelConsistencyEnabled:false});
  await assert.rejects(run(f,conversation.id,body),e=>e.status===409&&e.code==='conversation_binding_conflict');
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,0);
});

test('A Resume failure preserves the binding and never creates or sends to a ghost thread',async()=>{
  const f=fixture();const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  const first=await run(f,conversation.id);f.cloud.resumeError=true;
  await assert.rejects(run({...f,...restart(f)},conversation.id,{input:'second'}));
  assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
  assert.equal(f.store.conversations.get(conversation.id).threadId,first.threadId);
});

test('A persistence failure stops before AddUserMessage',async()=>{
  const f=fixture();const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  f.store.conversations.update=()=>{throw new Error('fixture conversation write failure');};
  await assert.rejects(run(f,conversation.id));
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,0);
});

test('Real Responses ids survive restart and ordinary continuation retries on the same thread',async()=>{
  const f=fixture([{}, {evidence:'model-only',text:'DISCARDED'}, {text:'CONTINUED'}]);
  const first=await run(f,undefined,{input:'first'});const id=responseId(first);assert.match(id,/^resp_/);
  const second=await run({...f,...restart(f)},undefined,{input:'second',previous_response_id:id});
  assert.equal(second.text,'CONTINUED');assert.equal(second.conversationId,first.conversationId);
  assert.equal(second.threadId,first.threadId);assert.equal(second.audit.attemptCount,2);
  assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

test('A header conversation and another previous response conflict before admission',async()=>{
  const f=fixture();const first=await run(f,undefined);const second=await run(f,undefined);
  const before=f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length;
  await assert.rejects(run(f,second.conversationId,{input:'conflict',previous_response_id:responseId(first)}),e=>e.status===409);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,before);
});

test('Credential replacement for the same account and user and Bot renaming preserve the binding',async()=>{
  const f=fixture();const first=await run(f,undefined);
  f.store.put({name:'Renamed Fixture Bot',accessToken:token('fixture-account','fixture-user',2)},f.bot.id);
  const second=await run(f,first.conversationId,{input:'second'});
  assert.equal(second.threadId,first.threadId);assert.equal(second.conversationId,first.conversationId);
});

for(const [account,user] of [['different-account','fixture-user'],['fixture-account','different-user']])test(`Credential subject ${account}/${user} cannot take over a saved conversation`,async()=>{
  const f=fixture();const first=await run(f,undefined);
  f.store.put({accessToken:token(account,user)},f.bot.id);
  await assert.rejects(run(f,first.conversationId),e=>e.status===409&&e.code==='conversation_account_changed');
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
});

test('Another Bot cannot read or continue a conversation or its response id',async()=>{
  const f=fixture();const first=await run(f,undefined);
  const other=f.store.put({mode:'token',model,accessToken:token('other-account')});
  await assert.rejects(f.service.getConversation(other.id,first.conversationId,{signal:signal()}),e=>[404,409].includes(e.status));
  await assert.rejects(f.service.run(other.id,'responses',{input:'other',previous_response_id:responseId(first)},{signal:signal()}),e=>e.status===409);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
});

for(const protocol of ['responses','chat','anthropic'])test(`Unmatched ${protocol} tool results stop before network admission`,async()=>{
  const f=fixture();
  const body=protocol==='responses'?{input:[{type:'function_call_output',call_id:'unknown-call',output:'done'}]}:
    protocol==='chat'?{messages:[{role:'tool',tool_call_id:'unknown-call',content:'done'}]}:
      {messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'unknown-call',content:'done'}]}]};
  await assert.rejects(f.service.run(f.bot.id,protocol,body,{signal:signal()}),e=>e.status===409&&e.code==='unknown_tool_call');
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,0);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,0);
});

const toolRequest={input:'call fixture tool',tools:[{type:'function',name:'fixture_tool',parameters:{type:'object',properties:{}}}]};
const toolOutput=first=>({input:[{type:'function_call_output',
  call_id:JSON.parse(first.bytes.toString('utf8')).output.find(item=>item.type==='function_call').call_id,output:'fixture result'}]});

test('A parked tool call survives restart and returns its result to the same cloud turn',async()=>{
  const f=fixture([{tool:true}]);const first=await run(f,undefined,toolRequest);
  assert.equal((await f.service.getConversation(f.bot.id,first.conversationId,{signal:signal()})).status,'tools');
  const restored={...f,...restart(f)};
  const second=await run(restored,first.conversationId,toolOutput(first));
  assert.equal(second.threadId,first.threadId);assert.equal(second.conversationId,first.conversationId);
  assert.equal(second.text,'accepted');assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST)[0].request.requestId,'request-tool-1');
  assert.equal((await restored.service.getConversation(f.bot.id,first.conversationId,{signal:signal()})).status,'idle');
});

test('A tool-result identity rejection never automatically repeats the tool result',async()=>{
  const f=fixture([{tool:true}]);const first=await run(f,undefined,toolRequest);
  f.cloud.respondSpec={evidence:'model-only',text:'UNVERIFIED TOOL RESULT'};
  await assert.rejects(run(f,first.conversationId,toolOutput(first)),e=>e.status===409&&e.code==='model_identity_unverified'&&e.audit.attemptCount===1);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

test('An uncertain tool-result delivery remains blocked after restart instead of replaying',async()=>{
  const f=fixture([{tool:true}]);const first=await run(f,undefined,toolRequest);
  const body=toolOutput(first);f.cloud.respondError=true;
  await assert.rejects(run(f,first.conversationId,body));
  f.cloud.respondError=false;
  await assert.rejects(run({...f,...restart(f)},first.conversationId,body),e=>e.status===409);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

test('Restart checks an unfinished local turn against ListTurns before resuming its conversation',async()=>{
  const f=fixture();const first=await run(f,undefined);
  const activeTurnId=f.cloud.threads.get(first.threadId).turns.at(-1).id;
  f.store.conversations.update(first.conversationId,{status:'running',activeTurnId});
  const second=await run({...f,...restart(f)},first.conversationId,{input:'after recovery'});
  assert.ok(f.cloud.of(listTurnsMethod).length>0);assert.equal(f.cloud.of(RPC_METHODS.READ_THREAD).length,0);
  assert.equal(second.threadId,first.threadId);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,2);
});

for(const readMode of ['active','missing'])test(`Recovery stops before admission when the saved turn is ${readMode} upstream`,async()=>{
  const f=fixture();const first=await run(f,undefined);
  const activeTurnId=f.cloud.threads.get(first.threadId).turns.at(-1).id;
  f.store.conversations.update(first.conversationId,{status:'running',activeTurnId});f.cloud.readMode=readMode;
  await assert.rejects(run({...f,...restart(f)},first.conversationId,{input:'after recovery'}),e=>e.status===409);
  assert.ok(f.cloud.of(listTurnsMethod).length>0);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

test('Recovery follows ListTurns pagination to find the saved turn without submitting',async()=>{
  const f=fixture();const first=await run(f,undefined);
  const activeTurnId=f.cloud.threads.get(first.threadId).turns[0].id;
  await run(f,first.conversationId,{input:'second'});await run(f,first.conversationId,{input:'third'});
  f.store.conversations.update(first.conversationId,{status:'running',activeTurnId});f.cloud.readPageSize=1;
  const recovered=await restart(f).service.getConversation(f.bot.id,first.conversationId,{signal:signal()});
  assert.equal(recovered.status,'idle');assert.equal(recovered.threadId,first.threadId);assert.equal(recovered.lastVerified,null);
  assert.deepEqual(f.cloud.of(listTurnsMethod).map(c=>c.request.cursor),[undefined,'1','2']);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,3);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

for(const status of ['TURN_STATUS_INTERRUPTED','TURN_STATUS_FAILED'])test(`Recovery accepts confirmed ${status} without replay`,async()=>{
  const f=fixture();const first=await run(f,undefined);
  const turn=f.cloud.threads.get(first.threadId).turns[0];turn.status=status;
  f.store.conversations.update(first.conversationId,{status:'running',activeTurnId:turn.id});
  const recovered=await restart(f).service.getConversation(f.bot.id,first.conversationId,{signal:signal()});
  assert.equal(recovered.status,'idle');assert.equal(recovered.threadId,first.threadId);assert.equal(recovered.lastVerified,null);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

test('A submitting state with no confirmed turn id stays blocked across restart',async()=>{
  const f=fixture();const first=await run(f,undefined);
  f.store.conversations.update(first.conversationId,{status:'submitting',activeTurnId:null});
  await assert.rejects(run({...f,...restart(f)},first.conversationId,{input:'uncertain admission'}),e=>e.status===409);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

for(const protocol of ['responses','chat','anthropic'])test(`${protocol} continuation keeps the bound model and effort after Bot defaults change`,async()=>{
  const f=fixture();const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  const body=text=>protocol==='responses'?{input:text}:{messages:[{role:'user',content:text}]};
  const first=await f.service.run(f.bot.id,protocol,body('FIRST'),{conversationId:conversation.id,signal:signal()});
  f.store.put({model:otherModel,effort:'low'},f.bot.id);
  const restored=restart(f);
  const second=await restored.service.run(f.bot.id,protocol,body('SECOND'),{conversationId:conversation.id,signal:signal()});
  assert.equal(second.conversationId,conversation.id);assert.equal(second.threadId,first.threadId);
  assert.equal(second.model,model);assert.equal(second.effort,'high');
  assert.deepEqual(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).map(c=>[c.request.model,c.request.effort]),[[model,'high'],[model,'high']]);
});

for(const protocol of ['responses','chat','anthropic'])test(`${protocol} explicit effort conflicts are rejected before touching the bound thread`,async()=>{
  const f=fixture();const conversation=await f.service.createConversation(f.bot.id,{}, {signal:signal()});
  const body=protocol==='responses'?{input:'conflict',reasoning:{effort:'low'}}:
    protocol==='chat'?{messages:[{role:'user',content:'conflict'}],reasoning_effort:'low'}:
      {messages:[{role:'user',content:'conflict'}],output_config:{effort:'low'}};
  await assert.rejects(f.service.run(f.bot.id,protocol,body,{conversationId:conversation.id,signal:signal()}),e=>e.status===409&&e.code==='conversation_binding_conflict');
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,0);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,0);
});

test('Enabling consistency again requires fresh evidence instead of the last verified round',async()=>{
  const f=fixture([{}, {evidence:'none',text:'UNCHECKED'}, {evidence:'none',text:'DISCARDED'}, {text:'FRESH'}]);
  const first=await run(f,undefined);f.store.updateSettings({modelConsistencyEnabled:false});
  const unchecked=await run(f,first.conversationId);
  assert.equal(unchecked.audit.enabled,false);assert.equal(unchecked.audit.pass,false);
  assert.equal(f.store.conversations.get(first.conversationId).lastVerified,null);
  f.store.updateSettings({modelConsistencyEnabled:true});
  const checked=await run(f,first.conversationId);
  assert.equal(checked.text,'FRESH');assert.equal(checked.audit.attemptCount,2);assert.equal(checked.audit.pass,true);
  assert.ok(!checked.bytes.includes(Buffer.from('DISCARDED')));assert.equal(checked.threadId,first.threadId);
  assert.equal(f.store.conversations.get(first.conversationId).lastVerified.turnId,checked.audit.turnId);
});

test('A prior turn configuration replay cannot satisfy identity for the current turn',async()=>{
  const f=fixture([{}, {evidenceTurnId:'thread-1-turn-1',text:'STALE'}, {text:'CURRENT'}]);
  const first=await run(f,undefined);const second=await run(f,first.conversationId);
  assert.equal(second.text,'CURRENT');assert.equal(second.audit.attemptCount,2);
  assert.equal(second.audit.attempts[0].modelVerified,false);assert.equal(second.audit.attempts[0].effortVerified,false);
  assert.equal(second.threadId,first.threadId);assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

test('A streamed Responses id maps durably to its original conversation after restart',async()=>{
  const f=fixture();const first=await run(f,undefined,{input:'streamed',stream:true});
  const completed=first.bytes.toString('utf8').split('\n').filter(line=>line.startsWith('data: '))
    .map(line=>JSON.parse(line.slice(6))).find(event=>event.type==='response.completed');
  assert.match(completed.response.id,/^resp_/);
  const second=await run({...f,...restart(f)},undefined,{input:'continued',previous_response_id:completed.response.id});
  assert.equal(second.conversationId,first.conversationId);assert.equal(second.threadId,first.threadId);
  assert.equal(f.cloud.of(RPC_METHODS.PREWARM).length,1);
});

for(const selector of ['conversationId','previous_response_id'])test(`A ${selector} selector disambiguates identical tool call ids in separate conversations`,async()=>{
  const f=fixture([{tool:true},{tool:true}]);
  const first=await run(f,undefined,toolRequest);const second=await run(f,undefined,toolRequest);
  const body={...toolOutput(second),...(selector==='previous_response_id'?{previous_response_id:responseId(second)}:{})};
  const result=await run(f,selector==='conversationId'?second.conversationId:undefined,body);
  assert.equal(result.conversationId,second.conversationId);assert.equal(result.threadId,second.threadId);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST)[0].request.threadId,second.threadId);
  assert.equal(f.store.conversations.get(first.conversationId).status,'tools');
});

test('Ambiguous tool call ids without a conversation selector never choose the first conversation',async()=>{
  const f=fixture([{tool:true},{tool:true}]);
  await run(f,undefined,toolRequest);const second=await run(f,undefined,toolRequest);
  await assert.rejects(run(f,undefined,toolOutput(second)),e=>e.status===409&&e.code==='ambiguous_tool_call');
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,0);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,2);
});

test('Successful tool delivery followed by a durable write failure is not replayed after restart',async()=>{
  const f=fixture([{tool:true}]);const first=await run(f,undefined,toolRequest);const body=toolOutput(first);
  const update=f.store.conversations.update.bind(f.store.conversations);
  f.store.conversations.update=(id,patch)=>{
    if(patch.pendingTools?.some(tool=>tool.state==='answered'))throw new Error('fixture crash after tool delivery');
    return update(id,patch);
  };
  await assert.rejects(run(f,first.conversationId,body));
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,1);
  assert.ok(f.store.conversations.get(first.conversationId).pendingTools.some(tool=>tool.state==='sending'));
  await assert.rejects(run({...f,...restart(f)},first.conversationId,body),e=>e.status===409);
  assert.equal(f.cloud.of(RPC_METHODS.RESPOND_SERVER_REQUEST).length,1);
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
});

test('A delayed metadata recovery holds the Bot lock and releases it before the next submission',async()=>{
  const f=fixture();const first=await run(f,undefined);
  const activeTurnId=f.cloud.threads.get(first.threadId).turns.at(-1).id;
  f.store.conversations.update(first.conversationId,{status:'running',activeTurnId});
  let releaseRead,readStarted;
  const readGate=new Promise(resolve=>{releaseRead=resolve;});const reading=new Promise(resolve=>{readStarted=resolve;});
  const rpc=f.service.rpc;let reads=0;
  f.service.rpc=async(...args)=>{
    const result=await rpc(...args);
    if(args[0]===listTurnsMethod&&++reads===1){readStarted();await readGate;}
    return result;
  };
  const recovering=f.service.getConversation(f.bot.id,first.conversationId,{signal:signal()});await reading;
  try {
    await assert.rejects(run(f,first.conversationId,{input:'concurrent'}),e=>e.status===409&&e.code==='bot_busy');
    assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
  } finally {releaseRead();await recovering;}
  const second=await run(f,first.conversationId,{input:'after recovery'});
  assert.equal(second.threadId,first.threadId);assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,2);
  assert.equal(f.service.locks.size,0);
});

test('Conversation management routes enforce CSRF and API routes enforce authentication',async t=>{
  const f=fixture();f.config.apiKey='conversation-fixture-key';let router;
  const server=http.createServer((req,res)=>router.handle(req,res));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  f.config.port=server.address().port;
  router=createBotHttp({config:f.config,store:f.store,service:f.service,runtime:{instanceId:'conversation-test'},shutdown:()=>{}});
  const base=`http://127.0.0.1:${f.config.port}`;
  const headers={'content-type':'application/json','x-dot2api-bot':f.bot.id};
  const apiHeaders={...headers,authorization:'Bearer conversation-fixture-key'};
  const system=await fetch(base+'/api/system',{signal:signal()}).then(r=>r.json());
  const manageHeaders={...headers,'x-csrf-token':system.csrfToken};
  const manage=base+`/api/bots/${f.bot.id}/conversations`;
  assert.equal((await fetch(manage,{method:'POST',headers,body:'{}',signal:signal()})).status,403);
  assert.equal((await fetch(manage,{method:'POST',headers:{...manageHeaders,origin:'https://foreign.example'},body:'{}',signal:signal()})).status,403);
  assert.equal((await fetch(base+'/v1/dot/conversations',{method:'POST',headers,body:'{}',signal:signal()})).status,401);
  const created=await fetch(manage,{method:'POST',headers:manageHeaders,body:'{}',signal:signal()});
  assert.equal(created.status,201);const managed=await created.json();const conversation=managed.data??managed;
  assert.ok(conversation.id);assert.equal(conversation.status,'new');
  assert.equal((await fetch(manage+'/'+conversation.id,{headers:manageHeaders,signal:signal()})).status,200);
  const apiCreate=await fetch(base+'/v1/dot/conversations',{method:'POST',headers:apiHeaders,body:'{}',signal:signal()});
  assert.equal(apiCreate.status,201);
  const apiBody=await apiCreate.json();const apiConversation=apiBody.data??apiBody;
  assert.ok(apiConversation.id);assert.notEqual(apiConversation.id,conversation.id);
  const metadata=await fetch(base+'/v1/dot/conversations/'+apiConversation.id,{headers:apiHeaders,signal:signal()});
  assert.equal(metadata.status,200);
  const generated=await fetch(base+'/v1/responses',{method:'POST',headers:{...apiHeaders,'x-dot2api-conversation':conversation.id},body:JSON.stringify({input:'first'}),signal:signal()});
  assert.equal(generated.status,200);assert.equal(generated.headers.get('x-dot2api-conversation'),conversation.id);
  const conflict=await fetch(base+'/v1/responses',{method:'POST',headers:{...apiHeaders,'x-dot2api-conversation':conversation.id},body:JSON.stringify({input:'conflict',model:otherModel}),signal:signal()});
  assert.equal(conflict.status,409);assert.equal((await conflict.json()).error.code,'conversation_binding_conflict');
  assert.equal(f.cloud.of(RPC_METHODS.ADD_USER_MESSAGE).length,1);
});
