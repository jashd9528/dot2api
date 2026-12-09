#!/usr/bin/env node
// Local/control-plane smoke by default. --live explicitly sends one generation.
const args=process.argv.slice(2);
const base=(args.find(a=>/^https?:/.test(a))||process.env.DOT2API_URL||'http://127.0.0.1:14326').replace(/\/$/,'');
let count=0,failed=0;
function check(name,ok,detail=''){count++;if(!ok)failed++;console.log(`${ok?'PASS':'FAIL'} ${name}${detail?' — '+detail:''}`);}
async function call(route,options={}){const res=await fetch(base+route,{...options,signal:AbortSignal.timeout(options.timeout??20000)});let data;try{data=await res.json();}catch{data=null;}return {status:res.status,data};}
try {
  const h=await call('/health');check('service identity',h.status===200&&h.data?.service==='dot2api'&&h.data?.backend==='aeon'&&!!h.data?.instanceId);
  const s=await call('/api/system');check('local control plane',s.status===200&&!!s.data?.csrfToken);
  const headers={'x-csrf-token':s.data?.csrfToken,'content-type':'application/json'};
  const blocked=await call('/api/bots');check('management CSRF enforcement',blocked.status===403);
  const list=await call('/api/bots',{headers});check('Bot persistence metadata',list.status===200&&list.data?.data?.length>0);
  const raw=JSON.stringify(list.data);check('public metadata excludes credentials',!raw.includes('accessToken')&&!raw.includes('refreshToken')&&!raw.includes('"secret"'));
  const cross=await call('/api/bots',{headers:{...headers,origin:'https://example.invalid'}});check('cross-origin blocked',cross.status===403);
  const ui=await fetch(base+'/');check('Bot UI',ui.status===200&&(await ui.text()).includes('csrf-token'));
  if(args.includes('--live')) {
    const id=list.data.defaultBotId;const r=await call(`/api/bots/${id}/test`,{method:'POST',headers,body:JSON.stringify({input:'Reply with exactly: BOT-OK'}),timeout:300000});
    check('real generation + evidence policy',r.status===200&&r.data?.ok&&/BOT-OK/i.test(r.data?.text??'')&&!!r.data?.audit?.policy,
      r.status===200?`${r.data.model}, policy=${r.data.audit?.policy}, modelVerified=${r.data.audit?.modelVerified}`:`HTTP ${r.status}: ${r.data?.error?.message??'error'}`);
  } else console.log('SKIP live generation (use --live explicitly; no quota conclusion inferred).');
  console.log(`${count-failed}/${count} checks passed`);process.exitCode=failed?1:0;
} catch(e){console.error(e.message);process.exitCode=1;}
