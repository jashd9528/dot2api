import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createImageService } from '../src/image-service.js';
import { createBotHttp } from '../src/bot-http.js';

async function fixture(t,imageService,apiKey='gateway-test-key'){
  let router;
  const server=http.createServer((req,res)=>router.handle(req,res));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const port=server.address().port;
  router=createBotHttp({config:{root:process.cwd(),host:'127.0.0.1',port,apiKey},
    store:{get:()=>assert.fail('Image routes must not load Bot credentials')},
    service:null,imageService,runtime:{},shutdown:()=>{}});
  const base='http://127.0.0.1:'+port;
  return (route,body,headers={})=>fetch(base+'/v1/images/'+route,{method:'POST',headers,body});
}
const key={authorization:'Bearer gateway-test-key','content-type':'application/json'};
test('Main image service requires both an explicit provider and local API authentication',async t=>{
  let calls=0;
  const image=createImageService({apiKey:'synthetic-provider-key',fetchImpl:async()=>{calls++;return Response.json({});}});
  const request=await fixture(t,image);
  assert.equal((await request('generations','{"prompt":"fixture"}',{'content-type':'application/json'})).status,401);
  assert.equal(calls,0);
  assert.equal((await request('generations','{"prompt":"fixture"}',{'content-type':'application/json','x-api-key':'gateway-test-key'})).status,200);
  assert.equal((await request('generations','{"prompt":"fixture"}',{...key,'x-api-key':'conflicting-key'})).status,401);
  assert.equal(calls,1);
  const disabled=await fixture(t,createImageService());
  assert.equal((await disabled('generations','{"prompt":"fixture"}',key)).status,503);
  const missingGate=await fixture(t,image,null);
  assert.equal((await missingGate('generations','{"prompt":"fixture"}',key)).status,503);
});
test('Dedicated routes forward generation JSON and multipart edit to official host without forwarding caller credentials',async t=>{
  const observed=[];
  const image=createImageService({apiKey:'synthetic-provider-key',fetchImpl:async(url,init)=>{
    observed.push({url,init});
    return Response.json({created:1,data:[{b64_json:'Zml4dHVyZQ=='}]});
  }});
  const request=await fixture(t,image);
  const genBody=JSON.stringify({prompt:'fixture',model:'gpt-image-2'});
  const generated=await request('generations',genBody,key);
  assert.equal(generated.status,200);assert.equal(generated.headers.get('x-dot2api-image-provider'),'openai-api');
  assert.equal((await generated.json()).data[0].b64_json,'Zml4dHVyZQ==');
  const edit=new FormData();edit.set('prompt','fixture');edit.set('image',new Blob(['fixture'],{type:'image/png'}),'fixture.png');
  const edited=await request('edits',edit,{authorization:key.authorization});
  assert.equal(edited.status,200);
  assert.deepEqual(observed.map(x=>x.url),['https://api.openai.com/v1/images/generations','https://api.openai.com/v1/images/edits']);
  for(const {init} of observed){assert.equal(init.headers.authorization,'Bearer synthetic-provider-key');assert.equal(init.redirect,'error');}
  assert.equal(observed[0].init.body.toString(),genBody);
  assert.match(observed[1].init.headers['content-type'],/^multipart\/form-data; boundary=/);
  assert.match(observed[1].init.body.toString(),/fixture\.png/);
});
test('Distinguishes documented billing limits from throttling and auth failures',async t=>{
  const outcomes=[
    [429,{code:'credit_balance_exhausted'},'image_quota_exhausted'],
    [429,{code:'project_spend_limit_exceeded'},'image_quota_exhausted'],
    [429,{type:'insufficient_quota'},'image_quota_exhausted'],
    [429,{code:'rate_limit_exceeded',type:'insufficient_quota'},'image_upstream_error'],
    [429,{},'image_upstream_error'],
    [403,{code:'credit_balance_exhausted'},'image_upstream_error']
  ];
  let calls=0;
  const image=createImageService({apiKey:'synthetic-provider-key',fetchImpl:async()=>{
    const [status,error]=outcomes[calls++];return Response.json({error},{status});
  }});
  const request=await fixture(t,image);
  for(const [status,,code] of outcomes){
    const response=await request('generations','{"prompt":"fixture"}',key);
    assert.equal(response.status,status);assert.equal((await response.json()).error.code,code);
  }
  assert.equal(calls,outcomes.length);
});
test('Provider quota, auth, and ambiguous failures are surfaced and not retried',async t=>{
  const seen=[];
  const image=createImageService({apiKey:'synthetic-provider-key',fetchImpl:async()=>{
    seen.push(true);
    if(seen.length===1)return Response.json({error:{code:'insufficient_quota'}},{status:429});
    if(seen.length===2)return new Response('forbidden',{status:403});
    throw new Error('uncertain outcome');
  }});
  const request=await fixture(t,image);
  for(const [status,code] of [[429,'image_quota_exhausted'],[403,'image_upstream_error'],[502,'image_upstream_unavailable']]){
    const response=await request('generations','{"prompt":"fixture"}',key);
    assert.equal(response.status,status);assert.equal((await response.json()).error.code,code);
  }
  const invalid=await request('generations','{"prompt":""}',key);
  assert.equal(invalid.status,400);
  assert.equal(seen.length,3);
});
