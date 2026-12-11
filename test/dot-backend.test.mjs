import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotStore, parseDotUrl } from '../src/bot-store.js';
import { BotService } from '../src/bot-service.js';
import { DotClient, lastUserText, dotPayload } from '../src/dot-backend.js';
import { loadConfig } from '../src/config.js';

const DOT_ID='a1b2c3d4e5f60718~0123456789abcdef';
const DOT_URL=`https://chatgpt.com/dots/${DOT_ID}`;
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'dot2api-dot-'));
const code=c=>e=>{assert.equal(e.code,c);return true;};

test('Dot URL binds, survives unrelated edits and clears with an empty string',()=>{
  const root=tmp();
  const store=new BotStore({root,localAuthPath:path.join(root,'missing-auth.json')});
  assert.equal(parseDotUrl(''),null);
  for(const bad of ['http://chatgpt.com/dots/abcdefgh','https://evil.example/dots/abcdefgh','https://chatgpt.com/c/abcdefgh','https://chatgpt.com/dots/abc'])
    assert.throws(()=>parseDotUrl(bad),code('invalid_dot_url'));
  let bot=store.put({dotUrl:`${DOT_URL}?ref=x`},'default');
  assert.deepEqual(bot.dot,{url:DOT_URL,id:DOT_ID});
  bot=store.put({name:'Renamed'},'default');
  assert.equal(bot.dot.id,DOT_ID);
  bot=store.put({dotUrl:''},'default');
  assert.equal(bot.dot,null);
  assert.equal(store.get('default').dot,undefined);
});

function dotService(){
  const bot={id:'default',enabled:true,model:'gpt-test',effort:'high',dot:{url:DOT_URL,id:DOT_ID}};
  const sent=[];
  const store={dir:tmp(),conversations:{},get:()=>bot,credential:async()=>({accessToken:'tok',accountId:'acct'}),
    publicBot:()=>({credential:{configured:true}}),fingerprint:()=>'fp'};
  const asb=()=>{throw new Error('ASB must not be called');};
  const dot={send:async(cred,id,text)=>{sent.push({id,text});return {text:'pong from dot'};},room:async()=>({roomId:'room12345678',status:'active'})};
  const service=new BotService({store,config:{requestTimeoutMs:5000},execute:asb,rpc:async()=>({data:{values:[]}}),dot});
  return {service,sent};
}

test('Dot-bound Bot sends only the last user text for every protocol and never calls ASB',async()=>{
  const {service,sent}=dotService();
  const chat=await service.run('default','chat',{messages:[{role:'system',content:'sys'},{role:'user',content:'first'},{role:'assistant',content:'ok'},{role:'user',content:[{type:'text',text:'second'}]}]},{});
  assert.equal(chat.backend,'dot');assert.equal(chat.conversationId,null);assert.equal(chat.audit.policy,'not-applicable');
  assert.equal(JSON.parse(chat.bytes).choices[0].message.content,'pong from dot');
  const resp=await service.run('default','responses',{input:[{role:'user',content:[{type:'input_text',text:'r1'}]},{type:'message',role:'user',content:'r2'}]},{});
  assert.equal(JSON.parse(resp.bytes).output[0].content[0].text,'pong from dot');
  const anth=await service.run('default','anthropic',{max_tokens:64,stream:true,messages:[{role:'user',content:'a1'},{role:'assistant',content:'x'},{role:'user',content:[{type:'text',text:'a2'}]}]},{});
  const events=anth.bytes.toString('utf8');
  assert.match(events,/event: content_block_delta/);assert.match(events,/pong from dot/);assert.match(anth.headers['content-type'],/text.event-stream/);
  assert.deepEqual(sent.map(s=>s.text),['second','r2','a2']);
  assert.ok(sent.every(s=>s.id===DOT_ID));
});

test('Dot-bound Bot rejects conversations, tools, json_schema and non-text parts before sending',async()=>{
  const {service,sent}=dotService();
  const msg=[{role:'user',content:'x'}];
  await assert.rejects(service.createConversation('default',{}),code('dot_conversation_unsupported'));
  await assert.rejects(service.run('default','chat',{messages:msg},{conversationId:'conv_abc'}),code('dot_conversation_unsupported'));
  await assert.rejects(service.run('default','responses',{input:'x',previous_response_id:'resp_1'},{}),code('dot_conversation_unsupported'));
  await assert.rejects(service.run('default','chat',{messages:msg,tools:[{type:'function',function:{name:'f',parameters:{type:'object'}}}]},{}),code('dot_feature_unsupported'));
  await assert.rejects(service.run('default','chat',{messages:msg,response_format:{type:'json_schema',json_schema:{name:'s',schema:{type:'object'}}}},{}),code('dot_feature_unsupported'));
  await assert.rejects(service.run('default','chat',{messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.com/a.png'}}]}]},{}),code('dot_feature_unsupported'));
  assert.equal(sent.length,0);
  const checked=await service.check('default');
  assert.equal(checked.binding.status,'bound');assert.equal(checked.binding.dotUrl,DOT_URL);
});

test('Dot payloads match each protocol shape',()=>{
  const chat=dotPayload('chat','hi',true,'abc').bytes.toString('utf8');
  assert.match(chat,/chat.completion.chunk/);assert.ok(chat.trimEnd().endsWith('data: [DONE]'));
  const resp=dotPayload('responses','hi',true,'abc').bytes.toString('utf8');
  assert.match(resp,/event: response.output_text.delta/);assert.match(resp,/event: response.completed/);
  assert.equal(JSON.parse(dotPayload('anthropic','hi',false,'abc').bytes).content[0].text,'hi');
  assert.equal(lastUserText('responses',{input:'  plain  '}),'plain');
  assert.throws(()=>lastUserText('chat',{messages:[{role:'assistant',content:'x'}]}),code('dot_empty_input'));
});

const jsonRes=d=>new Response(JSON.stringify(d),{status:200,headers:{'content-type':'application/json'}});
function fakeDot({owner='user-x__acct'}={}){
  const requests=[];let polls=0;
  const reply=(id,text)=>({id,account_user_id:'dot-agent',created_at:'2026-12-11T00:00:02Z',content:{text},message_metadata:{turn_trigger:'chatgpt_messaging'}});
  const old=reply('old','old reply');
  const mine={id:'m-user',account_user_id:'user-x__acct',content:{text:'hi'}};
  const fetchImpl=async(url,init)=>{
    requests.push({url:String(url),method:init.method,headers:init.headers,body:init.body});
    const u=new URL(url);
    if(u.pathname.startsWith('/backend-api/tbo/'))return jsonRes({messaging_room_id:'room12345678',owner_account_user_id:owner,status:'active',is_paused:false,is_admin_paused:false});
    if(init.method==='POST')return jsonRes({...mine,created_at:'2026-12-11T00:00:01Z'});
    polls++;
    if(polls===1)return jsonRes({items:[old]});
    return jsonRes({items:polls<4?[old,mine,reply('r1','part one')]:[old,mine,reply('r1','part one'),reply('r2','part two')]});
  };
  return {requests,fetchImpl};
}

test('DotClient checks ownership, posts once without cookies and waits for replies to settle',async()=>{
  const {requests,fetchImpl}=fakeDot();
  let clock=0;
  const client=new DotClient({fetchImpl,pollMs:1500,settleMs:4000,timeoutMs:60000,now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const out=await client.send({accessToken:'tok',accountId:'acct'},DOT_ID,'hi');
  assert.equal(out.text,'part one\n\npart two');
  assert.ok(requests[0].url.endsWith(`/backend-api/tbo/${DOT_ID}`));
  const posts=requests.filter(r=>r.method==='POST');
  assert.equal(posts.length,1);
  assert.deepEqual(JSON.parse(posts[0].body).content,{text:'hi'});
  for(const r of requests){
    const names=Object.keys(r.headers).map(k=>k.toLowerCase());
    assert.ok(!names.includes('cookie'));assert.ok(!names.some(n=>n.startsWith('openai-sentinel')));
    assert.equal(r.headers.authorization,'Bearer tok');assert.equal(r.headers['chatgpt-account-id'],'acct');
  }
});

test('DotClient refuses a Dot owned by another account without posting',async()=>{
  const {requests,fetchImpl}=fakeDot({owner:'user-y__other'});
  const client=new DotClient({fetchImpl,now:()=>0,sleep:async()=>{}});
  await assert.rejects(client.send({accessToken:'tok',accountId:'acct'},DOT_ID,'hi'),code('dot_account_mismatch'));
  assert.equal(requests.length,1);assert.ok(requests.every(r=>r.method==='GET'));
});

test('DotClient refuses credentials without an account ID before any request',async()=>{
  const {requests,fetchImpl}=fakeDot();
  const client=new DotClient({fetchImpl,now:()=>0,sleep:async()=>{}});
  for(const cred of [{accessToken:'tok'},{accessToken:'tok',accountId:''},{accessToken:'tok',accountId:'  '}]){
    await assert.rejects(client.send(cred,DOT_ID,'hi'),code('dot_account_unknown'));
    await assert.rejects(client.room(cred,DOT_ID),code('dot_account_unknown'));
  }
  assert.equal(requests.length,0);
});

test('Dot polling timings come from config with defaults and bounds',()=>{
  const dir=tmp();const file=path.join(dir,'cfg.json');
  fs.writeFileSync(file,'{}');
  assert.deepEqual(loadConfig(file).dot,{pollMs:1500,settleMs:4000});
  fs.writeFileSync(file,JSON.stringify({dot:{settleMs:9000}}));
  const cfg=loadConfig(file);assert.deepEqual(cfg.dot,{pollMs:1500,settleMs:9000});
  for(const bad of [{settleMs:10},{settleMs:999999},{pollMs:100},{pollMs:'fast'}]){
    fs.writeFileSync(file,JSON.stringify({dot:bad}));
    assert.throws(()=>loadConfig(file),/dot\./);
  }
  const service=new BotService({store:{dir,conversations:{}},config:{dot:{pollMs:700,settleMs:9000}}});
  assert.equal(service.dot.pollMs,700);assert.equal(service.dot.settleMs,9000);
  const fallback=new BotService({store:{dir,conversations:{}},config:{}});
  assert.equal(fallback.dot.pollMs,1500);assert.equal(fallback.dot.settleMs,4000);
});
