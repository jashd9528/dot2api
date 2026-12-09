// Isolated HTTP/UI fixture: real store, router and service; only the upstream RPC is replaced.
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [project,run]=process.argv.slice(2);
const { BotStore }=await import(pathToFileURL(path.join(project,'src/bot-store.js')));
const { BotService }=await import(pathToFileURL(path.join(project,'src/bot-service.js')));
const { createBotHttp }=await import(pathToFileURL(path.join(project,'src/bot-http.js')));
const root=path.join(run,'store');
const store=new BotStore({root,localAuthPath:path.join(root,'unused-auth.json')});
const token=`e30.${Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')}.fixture`;
store.put({name:'Model picker fixture',mode:'token',accessToken:token,model:'gpt-6-luna',effort:'high'},'default');
const models=['gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol','gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-5.6-luna'];
const config={root:project,host:'127.0.0.1',port:0,agents:{}};
const service=new BotService({store,config,
  rpc:async()=>({data:{values:models.map(id=>({id,displayName:id.replace('gpt-','GPT '),
    supportedReasoningEfforts:{values:(id==='gpt-6.2-sol'?['low']:['low','high']).map(reasoningEffort=>({reasoningEffort}))},defaultReasoningEffort:'low'}))}}),
  execute:async()=>{throw new Error('This fixture must not generate');}
});
let router;
const server=http.createServer((req,res)=>router.handle(req,res));
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
config.port=server.address().port;
router=createBotHttp({config,store,service,runtime:{instanceId:'model-picker-fixture'},shutdown:()=>server.close()});
console.log(`http://127.0.0.1:${config.port}`);
