import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args=process.argv.slice(2);
if (process.platform!=='win32'||args.length!==1||!path.isAbsolute(args[0])||path.basename(args[0]).toLowerCase()!=='codex.exe') {
  console.error('Usage on Windows: node scripts/codex-workspace-probe.mjs <absolute path to codex.exe>');
  process.exitCode=2;
} else {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dot2api-codex-sandbox-'));
  try {
    const cmd=path.join(process.env.SystemRoot||'C:\\Windows','System32','cmd.exe');
    const leaf='probe.txt', marker='dot2api-sandbox-fixture';
    const result=spawnSync(args[0],[
      'sandbox','--include-managed-config','--permission-profile',':workspace','-C',dir,'--',
      cmd,'/d','/c','echo '+marker+'>'+leaf,
    ],{cwd:dir,encoding:'utf8',timeout:15000,windowsHide:true,maxBuffer:12000});
    const file=path.join(dir,leaf);
    const written=fs.existsSync(file)&&fs.readFileSync(file,'utf8').trim()===marker;
    const detail=String(result.stderr??'').split(/\r?\n/)
      .filter(l=>/windows sandbox|access.*denied|setup|permission|CreateProcess|workspace/i.test(l))
      .map(l=>l.split(' | ')[0].slice(0,260)).slice(0,5);
    console.log(JSON.stringify({sandboxProfile:':workspace',managedPolicy:true,exitCode:result.status,written,error:result.error?.code,detail}));
    if(result.status!==0||!written)process.exitCode=1;
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
