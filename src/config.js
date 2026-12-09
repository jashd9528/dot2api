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
    defaults:{model:'gpt-6.2-astra',effort:'high'},aeon:{defaultModel:'gpt-6.2-astra'},audit:{retries:1,requireModelEvidence:false},
    agents:{planner:{model:'gpt-6.2-astra',effort:'ultra'},executor:{model:'gpt-6.1-sol',effort:'max'},reviewer:{model:'gpt-6-astra',effort:'high'},default:{model:'gpt-6.2-astra',effort:'high'}}};
  const c=merge(merge(defaults,readOptional(configPath)),readOptional(path.join(ROOT,'dot2api.local.json')));
  c.root=ROOT;c.configPath=configPath;c.host=process.env.DOT2API_HOST||c.host;c.port=Number(process.env.DOT2API_PORT||c.port);
  if(!Number.isInteger(c.port)||c.port<1||c.port>65535)throw new Error('DOT2API_PORT must be an integer from 1 to 65535.');
  c.apiKey=process.env.DOT2API_API_KEY||c.apiKey;c.backend=process.env.DOT2API_BACKEND||c.backend;
  c.aeon.defaultModel=process.env.DOT2API_AEON_MODEL||c.aeon.defaultModel;
  c.audit.retries=Math.min(2,Math.max(0,Number(c.audit.retries)||0));
  // Strict audit is not weakened by legacy v2/v3 flags or per-request input.
  c.audit.mode='strict';c.audit.rejectDeclaredReroute=true;c.audit.requireModelEvidence=c.audit.requireModelEvidence===true;
  return c;
}
export const paths={root:ROOT,logs:path.join(ROOT,'logs'),state:path.join(ROOT,'.state')};
