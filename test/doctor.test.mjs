import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

function installFixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dot2api-doctor-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const file of ['src/config.js','scripts/dot2api.mjs']){
    const dest=path.join(root,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(new URL('../'+file,import.meta.url),dest);
  }
  fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}');
  return root;
}

async function getPort(){
  const server=net.createServer(socket=>socket.end());
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  return server;
}

function run(root,port,imageConfigured){
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('DOT2API_')));
  env.DOT2API_PORT=String(port);env.DOT2API_HOST='127.0.0.1';
  if(imageConfigured)env.DOT2API_IMAGE_API_KEY='fixture-not-a-secret';
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['scripts/dot2api.mjs','doctor'],{cwd:root,env});
    let out='';
    child.stdout.on('data',b=>{out+=b;});child.stderr.on('data',b=>{out+=b;});
    const timer=setTimeout(()=>{child.kill();reject(Error('doctor fixture timeout'));},5000);
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('close',code=>{clearTimeout(timer);resolve({code,out});});
  });
}

test('Doctor identifies an occupied port without adopting a listener',async t=>{
  const root=installFixture(t),server=await getPort();
  t.after(()=>new Promise(r=>server.close(r)));
  const port=server.address().port;
  const {code,out}=await run(root,port,true);
  assert.equal(code,1);
  assert.ok(out.includes('Configured address http://127.0.0.1:'+port+': TCP listener present'));
  assert.ok(out.includes('no process was adopted or stopped'));
  assert.ok(out.includes('Image API configuration for this shell=disabled'));
  assert.ok(out.includes('requires a separate local DOT2API_API_KEY'));
  assert.ok(out.includes('Local workspace writes are not provided by this ASB HTTP mode'));
  assert.ok(!out.includes('fixture-not-a-secret'));
  assert.equal(server.listening,true);
});

test('Doctor distinguishes no listening service from an unowned listener',async t=>{
  const root=installFixture(t),server=await getPort(),port=server.address().port;
  await new Promise(r=>server.close(r));
  const {code,out}=await run(root,port,false);
  assert.equal(code,1);
  assert.ok(out.includes('Configured address http://127.0.0.1:'+port+': no TCP listener'));
});
