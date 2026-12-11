import { BotError } from './bot-store.js';

const endpoint = 'https://api.openai.com/v1/images/';
const maxInput = 24 * 1024 * 1024;
const maxOutput = 48 * 1024 * 1024;
const kinds = new Set(['generations','edits']);
const quotaCodes = new Set(['insufficient_quota','credit_balance_exhausted','organization_spend_limit_exceeded',
  'project_spend_limit_exceeded','api_key_spend_limit_exceeded','organization_usage_limit_exceeded']);

function contentType(kind, type){
  if(typeof type !== 'string' || type.length > 256 || /[\r\n]/.test(type))
    throw new BotError(415,'invalid_image_content_type','图片请求需要 JSON 或有效的 multipart 表单。');
  if(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type))return 'application/json';
  if(kind==='edits'&&/^multipart\/form-data\s*;\s*boundary=(?:"[-A-Za-z0-9'()+_,.\/:=?]{1,70}"|[-A-Za-z0-9'()+_,.\/:=?]{1,70})$/i.test(type))return type;
  throw new BotError(415,'invalid_image_content_type','生图使用 JSON；修图使用 JSON 或 multipart/form-data。');
}

async function readImageRequest(req,type){
  const advertised=Number(req.headers['content-length']);
  if(Number.isFinite(advertised)&&advertised>maxInput)throw new BotError(413,'image_request_too_large','图像请求超过 24 MiB。');
  const chunks=[];let size=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length;if(size>maxInput){req.resume();throw new BotError(413,'image_request_too_large','图像请求超过 24 MiB。');}
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks,size);
  if(!bytes.length)throw new BotError(400,'image_request_empty','图像请求不能为空。');
  if(type==='application/json'){
    let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{}
    if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.prompt!=='string'||!value.prompt.trim())
      throw new BotError(400,'invalid_image_request','图像请求需要有效的 JSON 对象和非空 prompt。');
  }
  return bytes;
}

async function readUpstream(response){
  if(!response.body)return Buffer.alloc(0);
  const reader=response.body.getReader();let size=0;const chunks=[];
  try{
    while(true){
      const {value,done}=await reader.read();if(done)break;
      size+=value.length;
      if(size>maxOutput){await reader.cancel();throw new BotError(502,'image_response_too_large','上游图像响应超过 48 MiB。');}
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks,size);
  }finally{reader.releaseLock();}
}

export function createImageService({apiKey,fetchImpl=fetch,timeoutMs=180000}={}){
  const enabled=typeof apiKey==='string'&&Boolean(apiKey.trim());
  let inFlight=0;
  return {
    enabled,
    async run(kind,req,{signal}={}){
      if(!enabled)throw new BotError(503,'image_provider_unconfigured','尚未配置独立的 OpenAI 图像 API 密钥。');
      if(!kinds.has(kind))throw new BotError(404,'not_found','图像接口不存在。');
      if(inFlight>=2)throw new BotError(429,'image_capacity_limit','本机图像并发已满。');
      inFlight++;
      try{
        const type=contentType(kind,req.headers['content-type']);
        const body=await readImageRequest(req,type);
        const deadline=AbortSignal.timeout(timeoutMs);
        const requestSignal=signal?AbortSignal.any([signal,deadline]):deadline;
        requestSignal.throwIfAborted();
        const result=await fetchImpl(endpoint+kind,{method:'POST',redirect:'error',signal:requestSignal,
          headers:{authorization:'Bearer '+apiKey,'content-type':type},body});
        if(!result.ok){
          // Never rebill or switch providers after an ambiguous outcome or an access denial.
          let details;
          try{details=JSON.parse((await readUpstream(result)).toString('utf8'))?.error;}catch{}
          const code=typeof details?.code==='string'&&details.code?details.code:null;
          if(result.status===429&&(quotaCodes.has(code)||(!code&&details?.type==='insufficient_quota')))
            throw new BotError(429,'image_quota_exhausted','已配置的 OpenAI 图像项目额度不足，未切换账号或重复提交。');
          const status=[400,401,403,404,413,415,422,429].includes(result.status)?result.status:502;
          throw new BotError(status,'image_upstream_error','OpenAI 图像 API 未接受请求。');
        }
        const resultType=result.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if(!['application/json','text/event-stream'].includes(resultType)){
          await result.body?.cancel();throw new BotError(502,'image_response_invalid','上游未返回图像 JSON 或事件流。');
        }
        return {status:result.status,type:resultType,bytes:await readUpstream(result)};
      }catch(e){
        if(e instanceof BotError)throw e;
        if(e?.name==='AbortError'||e?.name==='TimeoutError')throw new BotError(504,'image_upstream_timeout','图像请求取消或超时，未重复提交。');
        throw new BotError(502,'image_upstream_unavailable','图像 API 不可用，未重复提交。');
      }finally{inFlight--;}
    },
  };
}
