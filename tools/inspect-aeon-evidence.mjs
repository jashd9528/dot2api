import fs from 'node:fs';
import { defaultCodexAuthPath, parseCodexAuthText } from '../vendor/codex-aeon/lib/auth.mjs';
import { executeAeonChildStream, AeonChildSessionManager } from '../vendor/codex-aeon/lib/aeon-client.mjs';
import { parseResponsesRequest } from '../vendor/codex-aeon/lib/translator.mjs';
const cred = parseCodexAuthText(fs.readFileSync(defaultCodexAuthPath(), 'utf8'));
const parsed = parseResponsesRequest({model:'gpt-6.2-astra', input:'Reply with exactly: BOT-EVIDENCE-OK', reasoning:{effort:'low'}});
const shapes = new Map(); const hints = [];
function visit(v, path, depth=0) {
  if (depth>8 || v==null) return;
  if (typeof v==='string') {
    if (/model|effort/i.test(path) && v.length<150) hints.push({path,value:v});
    if (/current model is|resuming with|recorded with model/.test(v)) {
      const model = v.match(/(?:current model is |resuming with ')([a-z0-9.-]+)/i)?.[1];
      if(model) hints.push({path,model,source:'upstream-message'});
    }
  } else if(typeof v==='object') for(const [k,x] of Object.entries(v)) visit(x,`${path}.${k}`,depth+1);
}
const ctl=AbortSignal.timeout(60000); let result={};
try {
for await(const ev of executeAeonChildStream(cred,{...parsed,model:parsed.model,effort:parsed.effort,inputItems:parsed.inputItems,warmPool:false,sessionManager:new AeonChildSessionManager(),signal:ctl,onDebugEvent(env){
 const n=env?.result?.notification;
 if(n) for(const [k,v] of Object.entries(n)) {shapes.set(k,Object.keys(v.params||{}));visit(v,k);}
}})) {
 if(ev.type==='text_delta') result.text=(result.text||'')+ev.delta;
 if(ev.type==='thread_ready') result.threadId=ev.threadId;
}
console.log(JSON.stringify({shapes:Object.fromEntries(shapes),hints,result},null,2));
} catch(e) { console.log(JSON.stringify({error:e.code||e.name,status:e.httpStatus,message:String(e.message).slice(0,400),shapes:Object.fromEntries(shapes),hints},null,2)); process.exitCode=1; }
