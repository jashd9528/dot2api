import crypto from 'node:crypto';
import { BotError } from './bot-store.js';
import { IdentityAudit, redactSecrets } from './identity-audit.js';
import { callAsbUnary, AeonChildSessionManager } from '../vendor/codex-aeon/lib/aeon-client.mjs';
import { RPC_METHODS } from '../vendor/codex-aeon/lib/constants.mjs';
import { executeProtocolRequest, parseResponsesRequest, parseChatRequest, parseAnthropicRequest } from '../vendor/codex-aeon/lib/translator.mjs';

const MAX_OUTPUT=16*1024*1024;
const timeoutSignal=ms=>AbortSignal.timeout(Math.max(1,Math.min(ms,300000)));
function upstreamError(e){
  if(e instanceof BotError)return e;
  const status=e.httpStatus;
  if(status===401||status===403)return new BotError(status,'upstream_auth_failed','ASB 未接受当前凭据或账号权限，请重新导入并检查该账号的模型权限。');
  if(e.name==='TimeoutError'||e.name==='AbortError')return new BotError(504,'upstream_timeout','ASB 请求超时，本次未放行任何输出。');
  return new BotError(502,'upstream_error',redactSecrets(e.message??'ASB request failed'));
}
function deadlineOf(signal,ms){return signal?AbortSignal.any([signal,timeoutSignal(ms)]):timeoutSignal(ms);}
async function boundedBytes(response,signal){
  if(!response.body)return Buffer.alloc(0);
  const reader=response.body.getReader();const chunks=[];let size=0;
  const abort=()=>{reader.cancel().catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
  try{
    while(true){signal?.throwIfAborted();const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX_OUTPUT){await reader.cancel();throw new BotError(502,'response_too_large','上游输出超过缓冲上限，已拦截。');}chunks.push(Buffer.from(value));}
    return Buffer.concat(chunks);
  }finally{signal?.removeEventListener('abort',abort);reader.releaseLock();}
}
function parseJson(bytes){try{return JSON.parse(bytes.toString('utf8'));}catch{return null;}}

/** One direct ASB client; credentials, threads and audits isolated per Bot + credential. */
export class BotService {
  constructor({store,config,execute=executeProtocolRequest,rpc=callAsbUnary,fetchImpl=fetch}){
    this.store=store;this.config=config;this.execute=execute;this.rpc=rpc;this.fetchImpl=fetchImpl;
    this.catalogs=new Map();this.sessions=new Map();this.locks=new Map();this.traces=[];
  }
  async models(id,{signal,force=false}={}){
    const cred=await this.store.credential(id,{signal});
    const key=this.store.fingerprint(id,cred);const cached=this.catalogs.get(key);
    if(!force&&cached&&Date.now()-cached.at<60000)return {data:cached.data,source:'live-cache'};
    const sig=deadlineOf(signal,20000);
    let res;try{res=await this.rpc(RPC_METHODS.LIST_MODELS,{limit:100},cred,{signal:sig,fetchImpl:this.fetchImpl});}catch(e){throw upstreamError(e);}
    const rows=res?.data?.values;
    if(!Array.isArray(rows))throw new BotError(502,'model_catalog_invalid','ASB 模型目录格式异常。');
    const data=rows.filter(m=>!m.hidden&&(m.model||m.id)).map(m=>({id:String(m.model??m.id),object:'model',owned_by:'codex-aeon',
      display_name:String(m.displayName??m.model??m.id),
      supported_reasoning_efforts:(m.supportedReasoningEfforts?.values??[]).map(e=>e?.reasoningEffort).filter(x=>typeof x==='string'),
      default_reasoning_effort:m.defaultReasoningEffort??null,source:'asb-discovery'}));
    this.catalogs.set(key,{at:Date.now(),data});
    if(this.catalogs.size>60)this.catalogs.delete(this.catalogs.keys().next().value);
    return {data,source:'live'};
  }
  async check(id,{signal}={}){
    const b=this.store.get(id);const list=await this.models(id,{signal,force:true});
    const binding=b.mode==='dot-link'
      ?{status:b.dot.status,message:'链接已保存为不透明定位符；尚无经验证的网页 Dot → ASB 会话映射，未发送任何消息。'}
      :{status:'unbound',message:'将使用此 Bot 的新独立 aeon_child 会话。'};
    return {ok:true,models:list.data,credential:this.store.publicBot(b).credential,binding,
      message:'凭据可读取该账号的模型目录；具体模型的生成权限与额度需单独生成测试，此处不推断。'};
  }
  binding(id){
    const b=this.store.get(id);
    if(b.mode==='dot-link')throw new BotError(409,'dot_binding_unverified','Dots 链接已保存，但此版本尚未核验其 ASB 会话映射；请改用该 Bot 的独立会话或等待映射协议。');
  }
  async usage(id,{signal}={}){
    const cred=await this.store.credential(id,{signal});
    try{const data=await this.rpc(RPC_METHODS.READ_RATE_LIMITS,{},cred,{signal:deadlineOf(signal,20000),fetchImpl:this.fetchImpl});return {source:'asb',data};}
    catch(e){throw upstreamError(e);}
  }
  async run(id,protocol,body,{signal}={}){
    const b=this.store.get(id);if(!b.enabled)throw new BotError(409,'bot_disabled','该 Bot 已停用。');this.binding(id);
    if(this.locks.has(id))throw new BotError(409,'bot_busy','该 Bot 正在执行请求。');
    if(this.locks.size>=4)throw new BotError(429,'concurrency_limit','当前并发已满，请稍后重试。');
    const token=Symbol();this.locks.set(id,token);
    const total=deadlineOf(signal,Math.min(300000,Number(this.config.requestTimeoutMs??120000)));
    try{return await this.#executeGuarded(id,protocol,body,{signal:total});}
    finally{if(this.locks.get(id)===token)this.locks.delete(id);}
  }
  async #executeGuarded(id,protocol,body,{signal}){
    const b=this.store.get(id);const cred=await this.store.credential(id,{signal});
    const model=body.model??b.model;
    const anthropicEffort=protocol==='anthropic'?(body.output_config?.effort??(body.thinking?.type==='enabled'?'high':undefined)):undefined;
    const requestedEffort=anthropicEffort??body.reasoning?.effort??body.reasoning_effort??body.effort??b.effort;
    if(!model||typeof model!=='string')throw new BotError(422,'model_required','请先配置精确模型 ID。');
    const list=await this.models(id,{signal});const entry=list.data.find(m=>m.id===model);
    if(!entry)throw new BotError(422,'model_unavailable','请求的模型不在当前账号的 ASB 目录中；未替换为其它模型。');
    const effort=requestedEffort===''?entry.default_reasoning_effort:requestedEffort;
    if(!entry.supported_reasoning_efforts.includes(effort))throw new BotError(422,'effort_unavailable','该模型未声明支持请求的思考强度；未自动降档。');
    let input={...body,model,reasoning:{...(body.reasoning??{}),effort},reasoning_effort:effort};
    if(protocol==='responses'){
      if(!input.input||(Array.isArray(input.input)&&!input.input.length))throw new BotError(422,'input_required','input 为空。');
      input.instructions=[b.instructions,input.instructions].filter(Boolean).join('\n\n');
    }else if(protocol==='chat'){
      if(!Array.isArray(input.messages)||!input.messages.length)throw new BotError(422,'messages_required','messages 为空。');
      if(b.instructions)input.messages=[{role:'system',content:b.instructions},...input.messages];
    }else{
      if(!Array.isArray(input.messages)||!input.messages.length)throw new BotError(422,'messages_required','messages 为空。');
      input.output_config={...input.output_config,effort};
      if(b.instructions)input.system=[b.instructions,typeof input.system==='string'?input.system:''].filter(Boolean).join('\n\n');
    }
    const parser=protocol==='responses'?parseResponsesRequest:protocol==='chat'?parseChatRequest:parseAnthropicRequest;
    const parsed=parser(input,{model,defaultEffort:effort});
    const key=this.store.fingerprint(id,cred);
    let manager=this.sessions.get(key);
    if(!manager){manager=new AeonChildSessionManager({maxStandby:0});this.sessions.set(key,manager);}
    if(this.sessions.size>60)this.sessions.delete(this.sessions.keys().next().value);
    if(parsed.previousResponseId&&!manager.getChain(parsed.previousResponseId))throw new BotError(409,'unknown_previous_response','previous_response_id 不属于此 Bot 或已失效。');
    const continuation=Boolean(parsed.previousResponseId||parsed.toolResults?.length);
    const retries=continuation?0:Math.min(2,Math.max(0,Number(this.config.audit?.retries??1)));
    const attempts=[];const started=Date.now();const requestId=crypto.randomUUID();

    for(let i=0;i<=retries;i++){
      const audit=new IdentityAudit(model,effort);
      let completed=null;let admission={threadId:null,turnId:null};
      try{
        // Continuation turns reuse a parked thread/turn: bind before any event arrives.
        if(continuation){
          const pending=manager.matchPendingToolResults?.(cred,parsed.toolResults);
          if(pending)audit.bind(pending.threadId,pending.turnId??null);
        }
        const observedFetch=async(url,init)=>{
          const res=await this.fetchImpl(url,init);
          let request;try{request=JSON.parse(init?.body);}catch{}
          if(request?.method===RPC_METHODS.ADD_USER_MESSAGE&&res.ok){
            const payload=await res.clone().json().catch(()=>null);
            const tid=request.request?.threadId;const turn=payload?.turn?.id;
            if(turn){admission={threadId:tid??null,turnId:turn};audit.bind(admission.threadId,admission.turnId);}
          }
          return res;
        };
        const response=await this.execute(parsed,cred,{warmPool:false,sessionManager:manager,signal,fetchImpl:observedFetch,
          onDebugEvent:env=>audit.accept(env),onComplete:info=>{completed=info;},onAdmission:(threadId,turnId)=>audit.bind(threadId,turnId)});
        const bytes=await boundedBytes(response,signal);
        const contentType=response.headers.get('content-type')??'';
        if(!response.ok){
          const body=parseJson(bytes);
          throw new BotError(response.status>=400?response.status:502,'upstream_error',
            redactSecrets(body?.error?.message??body?.message??'ASB 返回错误。'));
        }
        const parkedForTools=audit.toolCalls>0&&!audit.foreignToolCalls;
        const terminalOk=audit.terminal||parkedForTools;
        if(!terminalOk)throw new BotError(502,'upstream_incomplete','上游未确认本次 turn 完成（无终止事件），已拦截输出。');
        if(/application\/json/i.test(contentType)){
          const body=parseJson(bytes);
          if(!body)throw new BotError(502,'upstream_malformed','上游 JSON 无法解析，已拦截。');
          if(body.error)throw new BotError(502,'upstream_error',redactSecrets(body.error.message??'ASB 返回错误。'));
          const okStatus=body.status===undefined||body.status==='completed';
          if(!okStatus)throw new BotError(502,'upstream_status',`上游状态 ${String(body.status)}，已拦截。`);
        }
        const verdict=audit.verdict();
        if(verdict.failed){
          const error=new BotError(502,'upstream_failed','上游已确认本次 turn 失败，正文和工具调用均已拦截。');
          error.audit={...verdict,acceptable:false,attempts:[...attempts,{attempt:i+1,...verdict}]};throw error;
        }
        // Any contrary/ambiguous upstream evidence always blocks. When upstream omits the
        // model field entirely, policy decides: strict requires it, default allows but
        // reports modelVerified=false instead of pretending it matched.
        const requireModel=this.config.audit?.requireModelEvidence===true;
        verdict.policy=requireModel?'strict-model-evidence':'effort-evidence-required';
        verdict.acceptable=!verdict.conflicts.length&&!verdict.foreignToolCalls
          &&(verdict.modelVerified||(!requireModel&&verdict.observedEffort===effort));
        attempts.push({attempt:i+1,...verdict});
        this.traces.push({requestId,botId:id,at:new Date().toISOString(),attempt:i+1,model,effort,pass:verdict.acceptable,modelVerified:verdict.modelVerified,policy:verdict.policy,
          reason:verdict.reason,observedModel:verdict.observedModel,observedEffort:verdict.observedEffort,evidenceSource:verdict.evidenceSource});
        if(this.traces.length>200)this.traces.splice(0,this.traces.length-200);
        if(verdict.acceptable){
          return {status:response.status,bytes,headers:Object.fromEntries(response.headers),model,effort,
            audit:{...verdict,attempts},requestId,threadId:completed?.threadId??admission.threadId??null,usage:completed?.usage??null,
            text:completed?.text??'',durationMs:Date.now()-started};
        }
        // Unverified attempt: drop all conversation/tool state for this credential.
        manager=new AeonChildSessionManager({maxStandby:0});this.sessions.set(key,manager);
      }catch(e){manager=new AeonChildSessionManager({maxStandby:0});this.sessions.set(key,manager);throw upstreamError(e);}
    }
    const error=new BotError(409,'model_identity_unverified','上游未提供一致的结构化模型证据；同模型重试后仍未通过，本次输出已拦截。');
    error.audit={pass:false,attempts};throw error;
  }
}
