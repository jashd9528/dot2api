// Isolated UI fixture: real store, service and HTTP handler; synthetic upstream only.
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [project,run]=process.argv.slice(2);
const { BotStore }=await import(pathToFileURL(path.join(project,'src/bot-store.js')));
const { BotService }=await import(pathToFileURL(path.join(project,'src/bot-service.js')));
const { createBotHttp }=await import(pathToFileURL(path.join(project,'src/bot-http.js')));
const root=path.join(run,'store'),model='gpt-test-model';
const store=new BotStore({root,localAuthPath:path.join(root,'unused-auth.json')});
const token=`e30.${Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')}.fixture`;
store.put({name:'Consistency fixture',mode:'token',accessToken:token,model,effort:'high'},'default');
const secondary=store.put({name:'Secondary fixture',mode:'token',accessToken:token,model,effort:'high'});
const config={root:project,host:'127.0.0.1',port:0,requestTimeoutMs:2000,agents:{}};
const attempts={};let calls=0,aborted=0;
const service=new BotService({store,config,
  rpc:async()=>({data:{values:[model,'gpt-other-model'].map(id=>({id,supportedReasoningEfforts:{values:[{reasoningEffort:'high'},{reasoningEffort:'low'}]},defaultReasoningEffort:'high'}))}}),
  execute:async(parsed,_cred,opts)=>{
    const input=JSON.stringify(parsed.inputItems);const attempt=attempts[input]=(attempts[input]??0)+1;calls++;
    try{await delay(input.includes('cancel-in-flight')?1000:40,undefined,{signal:opts.signal});}
    catch(error){aborted++;throw error;}
    const verified=input.includes('match-now')||(input.includes('retry-five')&&attempt>=5);
    const threadId=opts.explicitThreadId||'thread-fixture',turnId=`turn-fixture-${calls}`;
    opts.onThreadReady(threadId);
    opts.onAdmission(threadId,turnId);
    if(verified)opts.onDebugEvent({result:{notification:{configurationUpdate:{params:{threadId,turnId,model,effort:'high'}}}}});
    opts.onDebugEvent({result:{notification:{turnCompleted:{params:{threadId,turn:{id:turnId,status:'TURN_STATUS_COMPLETED'}}}}}});
    const text=verified?'VERIFIED-OUTPUT':'UNVERIFIED-OUTPUT';opts.onComplete({text,threadId,responseId:`response-fixture-${calls}`});
    return Response.json({status:'completed',output_text:text});
  }
});
let router;
const server=http.createServer((req,res)=>{
  if(req.url==='/__fixture'&&req.method==='GET'){
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({calls,aborted,attempts,active:service.locks.size,secondaryId:secondary.id}));return;
  }
  return router.handle(req,res);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));config.port=server.address().port;
router=createBotHttp({config,store,service,runtime:{instanceId:'consistency-fixture'},shutdown:()=>server.close()});
console.log(`http://127.0.0.1:${config.port}`);
