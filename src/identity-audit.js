/** Upstream evidence only. Request echoes, text echoes and replay from other turns never count. */
const SECRET_PATTERNS=[/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,/\bsk-[A-Za-z0-9_-]{8,}/g];
export function redactSecrets(value) {
  let text=String(value??'');
  for(const pattern of SECRET_PATTERNS) text=text.replace(pattern,'[redacted]');
  return text.slice(0,400);
}
export class IdentityAudit {
  constructor(expectedModel, expectedEffort) {
    this.expectedModel=expectedModel; this.expectedEffort=expectedEffort;
    this.tierReports=new Set();
    this.observedModel=null; this.observedEffort=null; this.sources=new Set(); this.conflicts=[]; this.events=0;
    this.turnId=null;this.threadId=null;this.terminal=false;this.failed=false;this.toolCalls=0;this.foreignToolCalls=0;
  }
  bind(threadId,turnId){this.threadId=threadId??null;this.turnId=turnId??null;}
  model(value,source){
    if(typeof value!=='string'||!value.trim())return;
    value=value.trim();this.observedModel=value;this.sources.add(source);
    if(value!==this.expectedModel)this.conflicts.push({field:'model',expected:this.expectedModel,observed:value,source});
  }
  effort(value,source){
    if(typeof value==='object'&&value)value=value.effort??value.string;
    if(typeof value!=='string'||!value.trim())return;
    value=value.trim();this.observedEffort=value;this.sources.add(source);
    if(value!==this.expectedEffort)this.conflicts.push({field:'effort',expected:this.expectedEffort,observed:value,source});
  }
  tier(value){
    if(value&&typeof value==='object')value=Object.hasOwn(value,'null')?'default':value.string;
    if(typeof value!=='string')return;
    const tier=value.trim().toLowerCase();
    if(['priority','fast','flex','ultrafast','default'].includes(tier))this.tierReports.add(tier==='priority'?'fast':tier);
  }
  current(p){return !!this.turnId&&p?.turnId===this.turnId&&(!this.threadId||!p.threadId||p.threadId===this.threadId);}
  /** Structured server fields only: configurationUpdate / modelRerouted / turnCompleted / error. */
  accept(env){
    this.events++;
    const tool=env?.result?.serverRequest?.itemToolCall?.params;
    if(tool){
      const sameThread=!this.threadId||!tool.threadId||tool.threadId===this.threadId;
      const sameTurn=!this.turnId||!tool.turnId||tool.turnId===this.turnId;
      if(sameThread&&sameTurn)this.toolCalls++;
      else{this.foreignToolCalls++;this.failed=true;}
      return;
    }
    const notif=env?.result?.notification;if(!notif)return;
    for(const [kind,value] of Object.entries(notif)){
      const p=value?.params;if(!p)continue;
      if(kind==='turnCompleted'){
        if(this.current({...p,turnId:p.turn?.id})){
          const status=p.turn?.status;
          this.terminal=(!status||['completed','TURN_STATUS_COMPLETED'].includes(status))&&!p.turn?.error;
          if(!this.terminal)this.failed=true;
        }
        continue;
      }
      if(!this.current(p))continue;
      if(kind==='error'&&p.willRetry===false)this.failed=true;
      if(kind==='modelRerouted')this.model(p.toModel,'modelRerouted');
      if(kind==='configurationUpdate'){
        this.model(p.model,'configurationUpdate');
        this.effort(p.reasoning?.effort??p.effort,'configurationUpdate');
        this.tier(p.serviceTier??p.service_tier);
      }
      if(kind==='rawResponseItemCompleted'){
        const cfg=p.item?.configurationUpdate;
        if(cfg){this.model(cfg.model,'configurationUpdate');this.effort(cfg.reasoning?.effort,'configurationUpdate');this.tier(cfg.serviceTier??cfg.service_tier);}
      }
    }
  }
  verdict(){
    const modelVerified=!!this.observedModel&&this.observedModel===this.expectedModel&&!this.conflicts.some(c=>c.field==='model');
    const effortVerified=!!this.observedEffort&&this.observedEffort===this.expectedEffort&&!this.conflicts.some(c=>c.field==='effort');
    const pass=modelVerified&&effortVerified&&!this.failed;
    return {pass,requestedModel:this.expectedModel,requestedEffort:this.expectedEffort,observedModel:this.observedModel,observedEffort:this.observedEffort,
      observedServiceTier:this.tierReports.size===1?[...this.tierReports][0]:null,
      serviceTierEvidence:this.tierReports.size>1?'conflicting':this.tierReports.size===1?'current-turn-configuration':'missing',
      modelVerified,effortVerified,evidenceSource:[...this.sources],
      reason:this.failed?'upstream_failed':this.conflicts.length?'mismatch':pass?'consistent':'missing_upstream_identity',
      conflicts:this.conflicts.slice(0,10),events:this.events,turnId:this.turnId,threadId:this.threadId,terminal:this.terminal,failed:this.failed,toolCalls:this.toolCalls,foreignToolCalls:this.foreignToolCalls,
      textEvidenceAccepted:false};
  }
}
