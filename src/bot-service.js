import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BotError } from './bot-store.js';
import { DotClient, lastUserText, dotPayload } from './dot-backend.js';
import { IdentityAudit, redactSecrets } from './identity-audit.js';
import { ConversationStore, conversationSubject } from './conversation-store.js';
import { callAsbUnary, AeonChildSessionManager } from '../vendor/codex-aeon/lib/aeon-client.mjs';
import { RPC_METHODS, EFFECTIVE_MODEL_CONTEXT_WINDOW, getModelContextWindow, normalizeServiceTier, toMagpieServiceTiers } from '../vendor/codex-aeon/lib/constants.mjs';
import { executeProtocolRequest, parseResponsesRequest, parseChatRequest, parseAnthropicRequest } from '../vendor/codex-aeon/lib/translator.mjs';

const MAX_OUTPUT=16*1024*1024;
const timeoutSignal=ms=>AbortSignal.timeout(Math.max(1,Math.min(ms,300000)));
function upstreamError(e){
  if(e instanceof BotError)return e;
  const status=e.httpStatus;
  if(status===400)return new BotError(400,e.code==='invalid_json_schema'||e.code==='context_length_exceeded'?e.code:'upstream_invalid_request',redactSecrets(e.message??'ASB 未接受该请求。'));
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
    signal?.throwIfAborted();return Buffer.concat(chunks);
  }finally{signal?.removeEventListener('abort',abort);reader.releaseLock();}
}
function parseJson(bytes){try{return JSON.parse(bytes.toString('utf8'));}catch{return null;}}

const entries=value=>Array.isArray(value?.values)?value.values:Array.isArray(value)?value:[];
function modelCapabilities(model, id, extended){
  const tiers=[...new Set([...entries(model.serviceTiers),...entries(model.additionalSpeedTiers)]
    .map(x=>normalizeServiceTier(x?.id??x,null)).filter(Boolean))];
  const serviceTiers=toMagpieServiceTiers(tiers);
  const baseline=getModelContextWindow(id);
  const capacity=[model.contextWindow,model.context_window,model.maxContextWindow].find(n=>Number.isSafeInteger(n)&&n>0);
  const context_length=capacity!==undefined
    ? Math.min(capacity,extended?EFFECTIVE_MODEL_CONTEXT_WINDOW:baseline)
    : baseline;
  return {fast:serviceTiers.includes('priority'),serviceTiers,supported_service_tiers:tiers,context_length};
}
function bufferedProtocolFailure(bytes){
  const statuses={invalid_json_schema:400,context_length_exceeded:400,permission_error:403,authentication_error:401};
  for(const block of bytes.toString('utf8').split(/\r?\n\r?\n/)){
    const lines=block.split(/\r?\n/);
    const event=lines.find(l=>l.startsWith('event:'))?.slice(6).trim();
    const payload=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
    if(!payload||!payload.includes('"error"')&&event!=='error')continue;
    let data;try{data=JSON.parse(payload);}catch{continue;}
    const error=data?.error??(event==='error'&&data?.type==='error'?data:null);
    if(!error)continue;
    const code=error.code??error.type;
    const status=Object.hasOwn(statuses,code)?statuses[code]:null;
    if(status===401||status===403)return upstreamError({httpStatus:status});
    if(status===400)return new BotError(400,code,redactSecrets(error.message??'ASB 未接受该请求。'));
  }
  return null;
}
function rejectUnsupportedFiles(protocol, body){
  const turns=protocol==='responses'?body.input:body.messages;
  if(!Array.isArray(turns))return;
  const isFile=part=>['input_file','file','document'].includes(part?.type)||
    (part?.type==='input_image'&&part.file_id&&!part.image_url);
  if(turns.some(item=>isFile(item)||(Array.isArray(item?.content)&&item.content.some(isFile))))
    throw new BotError(422,'file_attachment_unsupported','当前后端没有已授权的文件上传接口，不能读取文件 ID、文档或本地路径。');
}

/** One direct ASB client; credentials, threads and audits isolated per Bot + credential. */
export class BotService {
  constructor({store,config,execute=executeProtocolRequest,rpc=callAsbUnary,fetchImpl=fetch,dot=null}){
    this.store=store;this.config=config;this.execute=execute;this.rpc=rpc;this.fetchImpl=fetchImpl;
    this.dot=dot??new DotClient({fetchImpl,pollMs:config?.dot?.pollMs,settleMs:config?.dot?.settleMs});
    this.conversations=store.conversations??=new ConversationStore(store.dir);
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
      supported_reasoning_efforts:entries(m.supportedReasoningEfforts).map(e=>e?.reasoningEffort??e).filter(x=>typeof x==='string'),
      ...modelCapabilities(m,String(m.model??m.id),this.config.aeon?.extendedContext===true),
      default_reasoning_effort:m.defaultReasoningEffort??null,source:'asb-discovery'}));
    this.catalogs.set(key,{at:Date.now(),data});
    if(this.catalogs.size>60)this.catalogs.delete(this.catalogs.keys().next().value);
    return {data,source:'live'};
  }
  async check(id,{signal}={}){
    const b=this.store.get(id);const list=await this.models(id,{signal,force:true});
    let binding={status:'unbound',message:'将使用此 Bot 的新独立 aeon_child 会话。'};
    if(b.dot){
      const cred=await this.store.credential(id,{signal});
      const room=await this.dot.room(cred,b.dot.id,deadlineOf(signal,20000)).catch(e=>{throw upstreamError(e);});
      binding={status:'bound',kind:'dot',dotUrl:b.dot.url,dotStatus:room.status,message:'生成请求会发到绑定的 Dot（扣 Codex 额度）；模型与思考强度核验不适用。'};
    }
    return {ok:true,models:list.data,credential:this.store.publicBot(b).credential,binding,
      message:'凭据可读取该账号的模型目录；具体模型的生成权限与额度需单独生成测试，此处不推断。'};
  }
  async usage(id,{signal}={}){
    const cred=await this.store.credential(id,{signal});
    try{const data=await this.rpc(RPC_METHODS.READ_RATE_LIMITS,{},cred,{signal:deadlineOf(signal,20000),fetchImpl:this.fetchImpl});return {source:'asb',data};}
    catch(e){throw upstreamError(e);}
  }
  async createConversation(id,body={}, {signal}={}){
    if(this.store.get(id).dot)throw new BotError(409,'dot_conversation_unsupported','绑定 Dot 的 Bot 不支持持久会话；每次请求只发送最后一条用户消息。');
    const cred=await this.store.credential(id,{signal});
    const b=this.store.get(id);
    const binding=await this.#resolveBinding(id,body.model??b.model,body.effort??b.effort,signal);
    return this.conversations.public(this.conversations.create({botId:id,...binding,subjectHash:conversationSubject(id,cred)}));
  }
  #ownedConversation(id,cid,cred){
    const c=this.conversations.get(cid);
    if(c.botId!==id)throw new BotError(404,'conversation_not_found','此 Bot 没有该会话。');
    if(c.subjectHash!==conversationSubject(id,cred))throw new BotError(409,'conversation_account_changed','会话绑定的账号或用户已改变，请恢复原凭据。');
    return c;
  }
  async getConversation(id,cid,{signal}={}){
    const cred=await this.store.credential(id,{signal});
    const c=this.#ownedConversation(id,cid,cred);
    if(this.locks.has(id))return this.conversations.public(c);
    const token=Symbol();this.locks.set(id,token);
    try{return this.conversations.public(await this.#recover(c,cred,deadlineOf(signal,20000)));}
    catch(e){throw upstreamError(e);}
    finally{if(this.locks.get(id)===token)this.locks.delete(id);}
  }
  async #resolveBinding(id,model,requestedEffort,signal){
    if(!model||typeof model!=='string')throw new BotError(422,'model_required','请先配置精确模型 ID。');
    const list=await this.models(id,{signal});signal?.throwIfAborted();const entry=list.data.find(m=>m.id===model);
    if(!entry)throw new BotError(422,'model_unavailable','请求的模型不在当前账号的 ASB 目录中；未替换为其它模型。');
    const effort=requestedEffort===''?entry.default_reasoning_effort:requestedEffort;
    if(!entry.supported_reasoning_efforts.includes(effort))throw new BotError(422,'effort_unavailable','该模型未声明支持请求的思考强度；未自动降档。');
    return {model,effort};
  }
  async #recover(c,cred,signal){
    if(c.status==='submitting'||c.status==='blocked'||c.pendingTools.some(t=>t.state==='sending'))
      throw new BotError(409,'conversation_state_unknown','原会话的提交结果未确定或工具轮次被拦截；已保留绑定，未重放。');
    if(c.status!=='running')return c;
    if(!c.activeTurnId)throw new BotError(409,'conversation_state_unknown','原会话缺少已确认的轮次 ID，未重放。');
    let turn,cursor;
    do{
      signal?.throwIfAborted();
      const result=await this.rpc(RPC_METHODS.LIST_TURNS,{threadId:c.threadId,limit:100,...(cursor?{cursor}:{})},cred,{signal,fetchImpl:this.fetchImpl});
      const turns=result?.data?.values;
      if(!Array.isArray(turns))throw new BotError(502,'upstream_state_invalid','上游轮次目录格式异常，原绑定保留。');
      turn=turns.find(t=>t.id===c.activeTurnId);cursor=result.nextCursor;
    }while(!turn&&cursor);
    if(!turn||!['completed','failed','interrupted','TURN_STATUS_COMPLETED','TURN_STATUS_FAILED','TURN_STATUS_INTERRUPTED'].includes(turn.status))
      throw new BotError(409,'conversation_state_unknown','上游尚未证实原轮次已结束，未新建或重放。');
    return this.conversations.update(c.id,{status:'idle',pendingTools:[],lastVerified:null});
  }
  async run(id,protocol,body,{signal,conversationId,headerServiceTier}={}){
    const b=this.store.get(id);if(!b.enabled)throw new BotError(409,'bot_disabled','该 Bot 已停用。');
    if(this.locks.has(id))throw new BotError(409,'bot_busy','该 Bot 正在执行请求。');
    if(this.locks.size>=4)throw new BotError(429,'concurrency_limit','当前并发已满，请稍后重试。');
    const token=Symbol();this.locks.set(id,token);
    try{return await this.#executeGuarded(id,protocol,body,{signal,conversationId,headerServiceTier});}
    catch(e){throw upstreamError(e);}
    finally{if(this.locks.get(id)===token)this.locks.delete(id);}
  }
  async #runDot(b,cred,protocol,body,{signal,conversationId}){
    const started=Date.now();
    if(conversationId||body.previous_response_id)
      throw new BotError(409,'dot_conversation_unsupported','绑定 Dot 的 Bot 不支持会话 ID 或 previous_response_id；Dot 自己保存上下文，每次只发送最后一条用户消息。');
    const format=protocol==='responses'?body?.text?.format:protocol==='chat'?body?.response_format:null;
    if((Array.isArray(body.tools)&&body.tools.length)||format?.type==='json_schema')
      throw new BotError(422,'dot_feature_unsupported','绑定 Dot 的 Bot 只支持纯文本，不支持工具调用或 json_schema 结构化输出。');
    const text=lastUserText(protocol,body);
    const timeoutMs=Number(this.config.requestTimeoutMs??120000);
    const reply=await this.dot.send(cred,b.dot.id,text,{signal:deadlineOf(signal,timeoutMs),timeoutMs});
    const requestId=crypto.randomUUID();
    const payload=dotPayload(protocol,reply.text,body.stream===true,requestId.replaceAll('-',''));
    return {...payload,text:reply.text,backend:'dot',model:'dot',effort:'',conversationId:null,threadId:null,requestId,usage:null,
      durationMs:Date.now()-started,requestedServiceTier:null,
      audit:{enabled:false,policy:'not-applicable',acceptable:true,pass:false,attemptCount:1,
        reason:'请求已发送到绑定的 Dot，回复由 Dot 生成；模型与思考强度核验不适用。'}};
  }
  async #executeGuarded(id,protocol,body,{signal,conversationId,headerServiceTier}){
    signal?.throwIfAborted();
    const format=protocol==='responses'?body?.text?.format:protocol==='chat'?body?.response_format:null;
    if(format?.type==='json_schema'){
      const schema=protocol==='responses'?format.schema:format.json_schema?.schema;
      if(!schema||typeof schema!=='object'||Array.isArray(schema)){
        const field=protocol==='responses'?'text.format.schema':'response_format.json_schema.schema';
        throw new BotError(400,'invalid_json_schema',field+' must be a JSON object.');
      }
    }
    if(Array.isArray(body.tools)&&body.tools.some(t=>t?.type==='image_generation'))
      throw new BotError(422,'image_tool_unsupported','当前文字后端不能直接使用原生 image_generation；请调用独立图像接口。');
    const toolChoice=typeof body.tool_choice==='string'?body.tool_choice:body.tool_choice?.type;
    if((toolChoice!=='none'&&Array.isArray(body.tools)&&body.tools.some(t=>t?.type==='custom'))||
      (protocol==='responses'&&Array.isArray(body.input)&&body.input.some(i=>['custom_tool_call','custom_tool_call_output'].includes(i?.type))))
      throw new BotError(422,'custom_tool_unsupported','当前 ASB 后端不能保留自定义工具的自由格式或 grammar；未转换为普通 function，也未提交工具请求。');
    if(['cwd','workspace','sandbox','sandboxPolicy','sandbox_policy'].some(field=>body[field]!=null))
      throw new BotError(422,'workspace_execution_unsupported','当前 ASB HTTP 入口不会启动本地 Codex 工作区；未应用请求中的目录或沙箱设置。');
    rejectUnsupportedFiles(protocol,body);
    const timeoutMs=Number(this.config.requestTimeoutMs??120000);
    const preparation=deadlineOf(signal,timeoutMs);
    const b=this.store.get(id);const cred=await this.store.credential(id,{signal:preparation});
    if(b.dot)return this.#runDot(b,cred,protocol,body,{signal,conversationId});
    const anthropicEffort=protocol==='anthropic'?(body.output_config?.effort??(body.thinking?.type==='enabled'?'high':undefined)):undefined;
    const requestedEffort=anthropicEffort??(protocol==='chat'
      ? body.reasoning_effort??body.reasoning?.effort
      : body.reasoning?.effort??body.reasoning_effort)??body.effort;
    const parser=protocol==='responses'?parseResponsesRequest:protocol==='chat'?parseChatRequest:parseAnthropicRequest;
    const selectors=parser(body,{model:b.model,defaultEffort:b.effort});
    let c=conversationId?this.#ownedConversation(id,conversationId,cred):null;
    if(selectors.previousResponseId){
      const previous=this.conversations.findResponse(id,selectors.previousResponseId);
      if(!previous)throw new BotError(409,'unknown_previous_response','previous_response_id 不属于此 Bot 的已放行响应。');
      if(c&&c.id!==previous.id)throw new BotError(409,'conversation_binding_conflict','会话 ID 与 previous_response_id 不属于同一会话。');
      c=this.#ownedConversation(id,previous.id,cred);
    }
    for(const tool of selectors.toolResults??[]){
      const owners=c?(c.pendingTools.some(t=>t.callId===tool.callId)?[c]:[]):this.conversations.findTools(id,tool.callId);
      if(owners.length>1)throw new BotError(409,'ambiguous_tool_call','工具调用 ID 属于多个会话，请显式指定会话 ID。');
      const owner=owners[0];
      if(!owner)throw new BotError(409,'unknown_tool_call','工具结果没有对应的持久会话调用，未发送。');
      if(c&&c.id!==owner.id)throw new BotError(409,'conversation_binding_conflict','工具结果与所选会话不一致。');
      c=this.#ownedConversation(id,owner.id,cred);
    }
    if(c&&((body.model!=null&&body.model!==c.model)||(requestedEffort!=null&&requestedEffort!==c.effort))){
      const error=new BotError(409,'conversation_binding_conflict','模型或思考强度与原会话绑定冲突；原绑定保留。');
      error.conversationId=c.id;throw error;
    }
    const {model,effort}=await this.#resolveBinding(id,c?.model??body.model??b.model,c?.effort??requestedEffort??b.effort,preparation);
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
    const parsed=parser(input,{model,defaultEffort:effort,headerServiceTier,defaultServiceTier:this.config.defaults?.serviceTier});
    c??=this.conversations.create({botId:id,model,effort,subjectHash:conversationSubject(id,cred)});
    try{
      c=await this.#recover(c,cred,preparation);
      const toolResults=parsed.toolResults??[];
      if(c.status==='tools'||toolResults.length){
        const pending=c.pendingTools.filter(t=>t.state==='pending');
        const ids=new Set(toolResults.map(t=>t.callId));
        if(c.status!=='tools'||ids.size!==toolResults.length||ids.size!==pending.length||pending.some(t=>!ids.has(t.callId)))
          throw new BotError(409,'unknown_tool_call','工具结果必须完整匹配本会话尚未提交的调用；未重复提交。');
      }
      let manager=this.sessions.get(c.id);
      if(!manager){manager=new AeonChildSessionManager({maxStandby:0});this.sessions.set(c.id,manager);}
      if(this.sessions.size>60)this.sessions.delete(this.sessions.keys().next().value);
      manager.clearPendingTurn(c.threadId);
      if(c.pendingTools.length)manager.registerPendingToolCalls({cred,threadId:c.threadId,turnId:c.activeTurnId,model,
        calls:c.pendingTools.filter(t=>t.state==='pending'),answeredRequestIds:c.pendingTools.filter(t=>t.state==='answered').map(t=>t.requestId)});
      return await this.#retryConversation(c,parsed,cred,manager,{signal,timeoutMs});
    }catch(e){const error=upstreamError(e);error.conversationId=c.id;throw error;}
  }
  async #retryConversation(c,parsed,cred,manager,{signal,timeoutMs}){
    const {model,effort,botId:id}=c;const toolContinuation=!!parsed.toolResults?.length;
    const update=patch=>{c=this.conversations.update(c.id,patch);};
    const attempts=[];const started=Date.now();const requestId=crypto.randomUUID();

    for(let i=0;;i++){
      signal?.throwIfAborted();
      const attemptSignal=deadlineOf(signal,timeoutMs);
      const audit=new IdentityAudit(model,effort);
      let completed=null;
      try{
        if(toolContinuation)audit.bind(c.threadId,c.activeTurnId);
        const response=await this.execute(parsed,cred,{warmPool:false,persistent:true,explicitThreadId:c.threadId,
          sessionManager:manager,signal:attemptSignal,fetchImpl:this.fetchImpl,
          onDebugEvent:env=>audit.accept(env),onComplete:info=>{completed=info;},
          onThreadReady:threadId=>{
            if(c.threadId&&c.threadId!==threadId)throw new BotError(409,'conversation_binding_conflict','上游线程与原会话绑定不一致。');
            if(!c.threadId)update({threadId});
          },
          onBeforeSubmit:(threadId,clientUserMessageId)=>update({status:'submitting',activeTurnId:null,clientUserMessageId,lastVerified:null}),
          onAdmission:(threadId,turnId)=>{
            if(c.threadId&&c.threadId!==threadId)throw new BotError(409,'conversation_binding_conflict','上游准入线程与原绑定不一致。');
            update({threadId,activeTurnId:turnId,status:'running',lastVerified:null});audit.bind(threadId,turnId);
          },
          onBeforeToolResult:callId=>update({status:'running',lastVerified:null,pendingTools:c.pendingTools.map(t=>t.callId===callId?{...t,state:'sending'}:t)}),
          onToolResult:callId=>update({pendingTools:c.pendingTools.map(t=>t.callId===callId?{...t,state:'answered'}:t)}),
        });
        const bytes=await boundedBytes(response,attemptSignal);attemptSignal.throwIfAborted();
        const contentType=response.headers.get('content-type')??'';
        if(!response.ok){
          const body=parseJson(bytes);
          const code=body?.error?.code;
          const knownBadRequest=response.status===400&&(code==='invalid_json_schema'||code==='context_length_exceeded');
          if(response.status===401||response.status===403)throw upstreamError({httpStatus:response.status});
          throw new BotError(response.status>=400?response.status:502,knownBadRequest?code:'upstream_error',
            redactSecrets(body?.error?.message??body?.message??'ASB 返回错误。'));
        }
        if(/^text\/event-stream(?:;|$)/i.test(contentType)){
          const failure=bufferedProtocolFailure(bytes);
          if(failure)throw failure;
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
          error.audit={...verdict,acceptable:false,attemptCount:i+1,attempts:[...attempts,{attempt:i+1,...verdict}].slice(-20)};throw error;
        }
        // The global switch controls only identity gating, not completion or tool integrity.
        // Evidence fields remain factual even when identity gating is disabled.
        verdict.enabled=this.store.settings().modelConsistencyEnabled;
        verdict.policy=verdict.enabled?'strict-model-and-effort-evidence':'disabled';
        verdict.acceptable=!verdict.enabled||verdict.pass;
        attempts.push({attempt:i+1,...verdict});
        if(attempts.length>20)attempts.shift();
        this.traces.push({requestId,botId:id,at:new Date().toISOString(),attempt:i+1,model,effort,pass:verdict.acceptable,enabled:verdict.enabled,modelVerified:verdict.modelVerified,policy:verdict.policy,
          reason:verdict.reason,observedModel:verdict.observedModel,observedEffort:verdict.observedEffort,evidenceSource:verdict.evidenceSource});
        if(this.traces.length>200)this.traces.splice(0,this.traces.length-200);
        const resultAudit={...verdict,attemptCount:i+1,attempts:[...attempts]};
        const pending=manager.pendingTurns.get(c.threadId);
        const pendingTools=parkedForTools&&pending?[...pending.calls.values()].map(t=>({callId:t.callId,requestId:t.requestId,name:t.name,state:t.answered?'answered':'pending'})):[];
        update({status:parkedForTools?(verdict.acceptable?'tools':'blocked'):'idle',pendingTools,
          totalAttempts:c.totalAttempts+1,lastAudit:resultAudit,
          lastVerified:verdict.pass?{at:new Date().toISOString(),threadId:c.threadId,turnId:audit.turnId,model,effort}:null,
          responseIds:verdict.acceptable&&completed?.responseId?[...c.responseIds,completed.responseId]:c.responseIds});
        if(verdict.acceptable){
          return {status:response.status,bytes,headers:Object.fromEntries(response.headers),model,effort,conversationId:c.id,
            audit:resultAudit,requestId,threadId:c.threadId,usage:completed?.usage??null,requestedServiceTier:parsed.serviceTier??null,
            text:completed?.text??'',durationMs:Date.now()-started};
        }
        if(toolContinuation||parkedForTools){
          const error=new BotError(409,'model_identity_unverified','工具轮次的模型或强度证据未通过；已保留原绑定，工具结果未自动重放。');
          error.audit=resultAudit;throw error;
        }
      }catch(e){
        // A confirmed terminal can be continued; uncertain submissions remain durable for recovery.
        if(audit.terminal&&c.status==='running'&&!c.pendingTools.some(t=>t.state==='sending'))update({status:'idle',pendingTools:[],lastVerified:null});
        throw e;
      }
      // Only an identity rejection reaches here. Keep one request in flight and
      // let the caller cancel both upstream work and the pause between attempts.
      const retryBudget=this.config.audit?.maxAttempts;
      if(Number.isSafeInteger(retryBudget)&&retryBudget>0&&i+1>=retryBudget){
        const error=new BotError(409,'model_identity_unverified','本次请求达到一致性复核次数上限；未放行输出，原会话绑定保留。');
        error.audit=c.lastAudit;throw error;
      }
      await delay(1000,undefined,{signal});
    }
  }
}
