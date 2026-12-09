import fs from 'node:fs';
import { defaultCodexAuthPath, parseCodexAuthText } from '../vendor/codex-aeon/lib/auth.mjs';
import { executeAeonChildStream, AeonChildSessionManager, callAsbUnary } from '../vendor/codex-aeon/lib/aeon-client.mjs';
import { parseResponsesRequest } from '../vendor/codex-aeon/lib/translator.mjs';
import { RPC_METHODS } from '../vendor/codex-aeon/lib/constants.mjs';

const cred = parseCodexAuthText(fs.readFileSync(defaultCodexAuthPath(), 'utf8'));
const model = process.argv[2] || 'gpt-6-luna';
const parsed = parseResponsesRequest({ model, input: 'Reply with exactly: READTHREAD-OK', reasoning: { effort: 'low' } });
const dbg = [];
let threadId = null;
try {
  for await (const ev of executeAeonChildStream(cred, { ...parsed, model: parsed.model, effort: parsed.effort, inputItems: parsed.inputItems, warmPool: false, sessionManager: new AeonChildSessionManager(), signal: AbortSignal.timeout(90000), onDebugEvent: e => dbg.push(e) })) {
    if (ev.type === 'thread_ready') threadId = ev.threadId;
    if (ev.type === 'turn_completed') break;
  }
} catch (e) { console.log('turn error:', String(e.message).slice(0, 200)); }
console.log('threadId=', threadId);
if (threadId) {
  for (const include of [false, true]) {
    try {
      const res = await callAsbUnary(RPC_METHODS.READ_THREAD, { threadId, includeTurns: include }, cred, {});
      const shape = JSON.stringify(res).slice(0, 900);
      console.log(`READ_THREAD includeTurns=${include} ->`, shape);
    } catch (e) { console.log(`READ_THREAD includeTurns=${include} error:`, String(e.message).slice(0, 200)); }
  }
}
console.log('config-update samples:', JSON.stringify(dbg.map(e => e?.result?.notification?.configurationUpdate?.params ?? null).filter(Boolean)).slice(0, 400));
