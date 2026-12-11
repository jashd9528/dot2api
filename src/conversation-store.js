import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicPrivateJson, BotError } from './bot-store.js';

/** Durable routing metadata only: no tokens, prompts, tool arguments or outputs. */
export class ConversationStore {
  constructor(dir) {
    this.file=path.join(dir,'conversations.json');
    this.data=fs.existsSync(this.file)?JSON.parse(fs.readFileSync(this.file,'utf8')):{version:1,conversations:[]};
    if(this.data.version!==1||!Array.isArray(this.data.conversations))throw new Error('Unsupported conversation store.');
  }
  get(id) {
    const record=this.data.conversations.find(c=>c.id===id);
    if(!record)throw new BotError(404,'conversation_not_found','会话不存在；请使用原服务保存的会话 ID。');
    return record;
  }
  create(binding) {
    const now=new Date().toISOString();
    const record={...binding,id:`conv_${crypto.randomUUID()}`,threadId:null,activeTurnId:null,status:'new',
      responseIds:[],pendingTools:[],lastVerified:null,lastAudit:null,totalAttempts:0,createdAt:now,updatedAt:now};
    const next={...this.data,conversations:[...this.data.conversations,record]};
    atomicPrivateJson(this.file,next);this.data=next;return record;
  }
  update(id,patch) {
    const record={...this.get(id),...patch,updatedAt:new Date().toISOString()};
    const next={...this.data,conversations:this.data.conversations.map(c=>c.id===id?record:c)};
    atomicPrivateJson(this.file,next);this.data=next;return record;
  }
  findResponse(botId,responseId) {return this.data.conversations.find(c=>c.botId===botId&&c.responseIds.includes(responseId));}
  findTools(botId,callId) {return this.data.conversations.filter(c=>c.botId===botId&&c.pendingTools.some(t=>t.callId===callId));}
  public(record) {
    const {subjectHash,pendingTools,responseIds,clientUserMessageId,...view}=record;
    return view;
  }
}

export function conversationSubject(botId,cred) {
  const identity=cred.accountId||cred.userId?[cred.accountId||'',cred.userId||'']:[cred.accessToken];
  return crypto.createHash('sha256').update(JSON.stringify([botId,...identity])).digest('hex');
}
