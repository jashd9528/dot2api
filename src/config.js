import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
function readOptional(file) {
  if(!fs.existsSync(file))return {};
  try {return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}
  catch {throw new Error(`Invalid JSON configuration: ${path.basename(file)}`);}
}
function merge(a,b) {
  const out={...a};for(const [k,v] of Object.entries(b??{})) {
    if(['__proto__','constructor','prototype'].includes(k))continue;
    out[k]=v&&typeof v==='object'&&!Array.isArray(v)?merge(a?.[k]??{},v):v;
  }return out;
}
export function loadConfig(configPath=process.env.DOT2API_CONFIG||path.join(ROOT,'dot2api.config.json')) {
  const defaults={host:'127.0.0.1',port:14326,backend:'aeon',apiKey:null,logLevel:'info',requestTimeoutMs:120000,
    defaults:{model:'gpt-6.2-astra',effort:'high'},aeon:{defaultModel:'gpt-6.2-astra',extendedContext:false},audit:{requireModelEvidence:true},
    dot:{pollMs:1500,settleMs:4000},
    agents:{planner:{model:'gpt-6.2-astra',effort:'ultra'},executor:{model:'gpt-6.1-sol',effort:'max'},reviewer:{model:'gpt-6-astra',effort:'high'},default:{model:'gpt-6.2-astra',effort:'high'}}};
  const c=merge(merge(defaults,readOptional(configPath)),readOptional(path.join(ROOT,'dot2api.local.json')));
  c.root=ROOT;c.configPath=configPath;c.host=process.env.DOT2API_HOST||c.host;c.port=Number(process.env.DOT2API_PORT||c.port);
  if(!Number.isInteger(c.port)||c.port<1||c.port>65535)throw new Error('DOT2API_PORT must be an integer from 1 to 65535.');
  c.apiKey=process.env.DOT2API_API_KEY||c.apiKey;c.backend=process.env.DOT2API_BACKEND||c.backend;
  c.aeon.defaultModel=process.env.DOT2API_AEON_MODEL||c.aeon.defaultModel;
  // Dot reply polling: how often to poll, and how long replies must stay unchanged before returning.
  c.dot.pollMs=Number(process.env.DOT2API_DOT_POLL_MS||c.dot.pollMs);c.dot.settleMs=Number(process.env.DOT2API_DOT_SETTLE_MS||c.dot.settleMs);
  if(!Number.isInteger(c.dot.pollMs)||c.dot.pollMs<500||c.dot.pollMs>10000)throw new Error('dot.pollMs / DOT2API_DOT_POLL_MS must be an integer from 500 to 10000.');
  if(!Number.isInteger(c.dot.settleMs)||c.dot.settleMs<1000||c.dot.settleMs>60000)throw new Error('dot.settleMs / DOT2API_DOT_SETTLE_MS must be an integer from 1000 to 60000.');
  // Identity policy is separate from the persisted management switch; request bodies cannot change it.
  c.audit.mode='strict';c.audit.rejectDeclaredReroute=true;c.audit.requireModelEvidence=true;
  return c;
}
export const paths={root:ROOT,logs:path.join(ROOT,'logs'),state:path.join(ROOT,'.state')};
