import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BotError } from './bot-store.js';

const ORIGIN='https://chatgpt.com';
const ROOM_RE=/^[A-Za-z0-9_-]{8,200}$/;
const MAX_INPUT=32000;
const stamp=v=>typeof v==='number'?(v<1e12?v*1000:v):(Date.parse(v)||0);
const unsupported=message=>new BotError(422,'dot_feature_unsupported',message);

function messageText(m){
  const c=m?.content;
  if(typeof c==='string')return c;
  if(typeof c?.text==='string')return c.text;
  if(Array.isArray(c?.parts))return c.parts.filter(p=>typeof p==='string').join('');
  return typeof m?.text==='string'?m.text:'';
}

/** Dot messaging client: OAuth Bearer only, no Cookie and no Sentinel. Exactly one POST per request. */
export class DotClient {
  constructor({fetchImpl=fetch,pollMs=1500,settleMs=4000,timeoutMs=120000,now=()=>Date.now(),sleep=(ms,signal)=>delay(ms,undefined,{signal})}={}){
    Object.assign(this,{fetchImpl,pollMs,settleMs,timeoutMs,now,sleep});
  }
  headers(cred,json){
    const h={accept:'application/json',authorization:`Bearer ${cred.accessToken}`,originator:'Codex Browser',
      'x-openai-web-frontend':'codex_webview','x-openai-codex-window-type':'browser',origin:ORIGIN,referer:`${ORIGIN}/`};
    h['chatgpt-account-id']=cred.accountId;
    if(json)h['content-type']='application/json';
    return h;
  }
  async call(cred,method,route,body,signal){
    if(!cred?.accessToken)throw new BotError(401,'token_required','Dot 请求需要可用的 Access Token。');
    if(typeof cred.accountId!=='string'||!cred.accountId.trim())
      throw new BotError(401,'dot_account_unknown','凭据中没有账号 ID，无法确认 Dot 归属，未发送请求。请用 OpenAI OAuth 登录，或导入带 account_id 的认证 JSON / 填写账号 ID。');
    const res=await this.fetchImpl(`${ORIGIN}/backend-api${route}`,{method,headers:this.headers(cred,body!==undefined),
      body:body===undefined?undefined:JSON.stringify(body),signal,redirect:'manual'});
    const raw=await res.text();
    if(!res.ok){
      if(res.status===401||res.status===403)throw new BotError(res.status,'dot_auth_failed','Dot 接口未接受当前凭据，请确认登录的账号就是 Dot 所属账号。');
      if(res.status===404)throw new BotError(404,'dot_not_found','Dot 不存在，或当前账号无权访问。');
      if(res.status===429)throw new BotError(429,'dot_rate_limited','Dot 接口限流，请稍后重试。');
      throw new BotError(502,'dot_upstream_error',`Dot 接口返回 HTTP ${res.status}。`);
    }
    try{return raw?JSON.parse(raw):{};}catch{throw new BotError(502,'dot_invalid_response','Dot 接口返回的不是 JSON。');}
  }
  async room(cred,dotId,signal){
    const tbo=await this.call(cred,'GET',`/tbo/${encodeURIComponent(dotId)}`,undefined,signal);
    const roomId=tbo?.messaging_room_id;
    if(typeof roomId!=='string'||!ROOM_RE.test(roomId))throw new BotError(502,'dot_room_missing','Dot 信息里没有可用的消息房间。');
    const owner=String(tbo.owner_account_user_id??'');
    if(!owner.endsWith(`__${cred.accountId}`))throw new BotError(403,'dot_account_mismatch','该 Dot 不属于当前凭据的账号。');
    if((tbo.status&&tbo.status!=='active')||tbo.is_paused||tbo.is_admin_paused)throw new BotError(409,'dot_unavailable','Dot 当前不可用（已暂停或不是 active 状态）。');
    return {roomId,status:tbo.status??'active'};
  }
  async send(cred,dotId,text,{signal,timeoutMs=this.timeoutMs}={}){
    const {roomId}=await this.room(cred,dotId,signal);
    const route=`/messaging/rooms/${roomId}/messages`;
    const list=async()=>{const d=await this.call(cred,'GET',`${route}?limit=32`,undefined,signal);return Array.isArray(d?.items)?d.items:[];};
    const seen=new Set((await list()).map(m=>m?.id).filter(Boolean));
    const sent=await this.call(cred,'POST',route,{content:{text},request_id:crypto.randomUUID(),idempotency_token:crypto.randomUUID(),
      timezone_offset_min:new Date().getTimezoneOffset()},signal);
    const userId=sent?.account_user_id;if(sent?.id)seen.add(sent.id);
    const start=this.now();let signature='';let changedAt=start;let replies=[];
    while(true){
      signal?.throwIfAborted();
      if(this.now()-start>=timeoutMs){
        if(replies.length)break;
        throw new BotError(504,'dot_reply_timeout','消息已发给 Dot，但限定时间内没有收到回复。');
      }
      await this.sleep(this.pollMs,signal);
      const fresh=(await list()).filter(m=>m?.id&&!seen.has(m.id)&&(!userId||m.account_user_id!==userId)
        &&(m.message_metadata?.turn_trigger??'chatgpt_messaging')==='chatgpt_messaging')
        .map(m=>({id:m.id,at:stamp(m.created_at),text:messageText(m).trim()})).filter(m=>m.text).sort((a,b)=>a.at-b.at);
      const next=JSON.stringify(fresh.map(m=>[m.id,m.text]));
      if(next!==signature){signature=next;changedAt=this.now();replies=fresh;}
      else if(replies.length&&this.now()-changedAt>=this.settleMs)break;
    }
    return {text:replies.map(m=>m.text).join('\n\n'),roomId,messageId:sent?.id??null,replyIds:replies.map(m=>m.id)};
  }
}

function partsText(content,allowed){
  if(typeof content==='string')return content;
  if(!Array.isArray(content))return '';
  return content.map(p=>{
    if(typeof p==='string')return p;
    if(allowed.includes(p?.type)&&typeof p.text==='string')return p.text;
    throw unsupported('绑定 Dot 的 Bot 只支持纯文本消息，不支持图片、文件或其他内容块。');
  }).join('\n');
}
/** Dot keeps its own room history, so only the latest user text is forwarded. */
export function lastUserText(protocol,body){
  let text='';
  if(protocol==='responses'&&typeof body?.input==='string')text=body.input;
  else{
    const items=protocol==='responses'?body?.input:body?.messages;
    const list=Array.isArray(items)?items:[];
    for(let i=list.length-1;i>=0;i--){
      const m=list[i];
      if(m?.role!=='user'||(protocol==='responses'&&m.type&&m.type!=='message'))continue;
      text=partsText(m.content,['text','input_text']);break;
    }
  }
  text=String(text??'').trim();
  if(!text)throw new BotError(400,'dot_empty_input','没有可发送给 Dot 的用户文本。');
  if(text.length>MAX_INPUT)throw new BotError(413,'dot_input_too_large','发送给 Dot 的文本过长。');
  return text;
}

const sse=(event,data)=>(event?`event: ${event}\n`:'')+`data: ${JSON.stringify(data)}\n\n`;
/** Render a finished Dot reply as a chat / responses / anthropic JSON or SSE body. */
export function dotPayload(protocol,text,stream,id,model='dot'){
  const created=Math.floor(Date.now()/1000);
  let body;
  if(protocol==='chat'){
    const cid=`chatcmpl-${id}`;
    if(!stream)body={id:cid,object:'chat.completion',created,model,choices:[{index:0,message:{role:'assistant',content:text},finish_reason:'stop'}]};
    else{
      const chunk=(delta,finish=null)=>({id:cid,object:'chat.completion.chunk',created,model,choices:[{index:0,delta,finish_reason:finish}]});
      body=sse(null,chunk({role:'assistant',content:text}))+sse(null,chunk({},'stop'))+'data: [DONE]\n\n';
    }
  }else if(protocol==='anthropic'){
    const message={id:`msg_${id}`,type:'message',role:'assistant',model,content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:0,output_tokens:0}};
    if(!stream)body=message;
    else body=sse('message_start',{type:'message_start',message:{...message,content:[],stop_reason:null}})
      +sse('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}})
      +sse('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text}})
      +sse('content_block_stop',{type:'content_block_stop',index:0})
      +sse('message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:0}})
      +sse('message_stop',{type:'message_stop'});
  }else{
    const part={type:'output_text',text,annotations:[]};
    const item={type:'message',id:`msg_${id}`,status:'completed',role:'assistant',content:[part]};
    const response={id:`resp_${id}`,object:'response',created_at:created,status:'completed',model,output:[item],output_text:text,usage:null};
    if(!stream)body=response;
    else{
      let n=0;const ev=(type,data)=>sse(type,{type,sequence_number:n++,...data});
      const at={item_id:item.id,output_index:0,content_index:0};
      body=ev('response.created',{response:{...response,status:'in_progress',output:[],output_text:''}})
        +ev('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}})
        +ev('response.content_part.added',{...at,part:{...part,text:''}})
        +ev('response.output_text.delta',{...at,delta:text})
        +ev('response.output_text.done',{...at,text})
        +ev('response.content_part.done',{...at,part})
        +ev('response.output_item.done',{output_index:0,item})
        +ev('response.completed',{response});
    }
  }
  const bytes=Buffer.from(typeof body==='string'?body:JSON.stringify(body),'utf8');
  return {status:200,headers:{'content-type':stream?'text/event-stream; charset=utf-8':'application/json; charset=utf-8'},bytes};
}
