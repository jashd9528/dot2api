import crypto from 'node:crypto';
import http from 'node:http';
import { BotError } from './bot-store.js';
import { extractTokenMeta } from '../vendor/codex-aeon/lib/auth.mjs';
import { OAUTH_CLIENT_ID, OAUTH_TOKEN_URL } from '../vendor/codex-aeon/lib/constants.mjs';

const AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
const CALLBACK_PATH = '/auth/callback';
const SESSION_TTL_MS = 10 * 60 * 1000;
const RESULT_TTL_MS = 5 * 60 * 1000;
const EXCHANGE_TIMEOUT_MS = 30 * 1000;

const html = (message) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Dot2API OAuth</title><body><main><h1>${message}</h1><p>可以关闭此页面并返回 Dot2API。</p></main></body></html>`;

export class OAuthLogin {
  constructor({store,fetchImpl=fetch,callbackHosts=['127.0.0.1','::1'],callbackPort=1455,authorizeUrl=AUTHORIZE_URL,tokenUrl=OAUTH_TOKEN_URL,clientId=OAUTH_CLIENT_ID,now=Date.now,sessionTtlMs=SESSION_TTL_MS,exchangeTimeoutMs=EXCHANGE_TIMEOUT_MS}) {
    this.store=store;this.fetchImpl=fetchImpl;this.callbackHosts=[...callbackHosts];this.callbackPort=callbackPort;
    this.authorizeUrl=authorizeUrl;this.tokenUrl=tokenUrl;this.clientId=clientId;this.now=now;this.sessionTtlMs=sessionTtlMs;
    this.exchangeTimeoutMs=exchangeTimeoutMs;this.sessions=new Map();this.states=new Map();this.server=null;this.servers=[];this.starting=null;this.closing=null;this.closed=false;
  }

  async ensureListener() {
    if(this.closed)throw new BotError(503,'oauth_unavailable','OAuth 登录服务正在关闭。');
    if(this.server?.listening)return this.redirectUri();
    if(this.starting)return this.starting;
    if(this.closing){await this.closing;this.closing=null;}
    this.starting=(async()=>{
      const servers=[];
      const listen=(server,port,host)=>new Promise((resolve,reject)=>{
        const failed=error=>{server.off('listening',listening);reject(error);};
        const listening=()=>{server.off('error',failed);resolve(server.address().port);};
        server.once('error',failed);server.once('listening',listening);server.listen(port,host);
      });
      let port=this.callbackPort;
      try {
        for(const host of this.callbackHosts) {
          const server=http.createServer((req,res)=>{void this.handleCallback(req,res);});
          servers.push(server);port=await listen(server,port,host);
        }
        this.servers=servers;this.server=servers[0];return this.redirectUri();
      } catch(error) {
        await Promise.all(servers.map(server=>new Promise(resolve=>server.close(()=>resolve()))));
        throw new BotError(409,'oauth_callback_unavailable',error.code==='EADDRINUSE'?'OAuth 回调端口 1455 已被占用，请关闭占用程序后重试。':'无法启动本机 OAuth 回调监听器。');
      }
    })().finally(()=>{this.starting=null;});
    return this.starting;
  }

  redirectUri() {
    const address=this.server?.address();
    const port=typeof address==='object'&&address?address.port:this.callbackPort;
    return `http://localhost:${port}${CALLBACK_PATH}`;
  }

  async start(botId,revision) {
    const bot=this.store.get(botId);
    if(!Number.isSafeInteger(revision)||revision!==bot.revision)throw new BotError(409,'oauth_bot_changed','Bot 配置已变化，请刷新后重新开始 OAuth 登录。');
    const redirectUri=await this.ensureListener();
    if(this.closed)throw new BotError(503,'oauth_unavailable','OAuth 登录服务正在关闭。');
    const sessionId=crypto.randomBytes(18).toString('base64url');
    const state=crypto.randomBytes(32).toString('base64url');
    const verifier=crypto.randomBytes(32).toString('base64url');
    const challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
    const session={id:sessionId,state,verifier,botId,revision,createdAt:this.now(),status:'pending',error:'',resultBot:null,timer:null};
    const url=new URL(this.authorizeUrl);
    for(const [key,value] of Object.entries({client_id:this.clientId,response_type:'code',redirect_uri:redirectUri,scope:'openid profile email offline_access',code_challenge:challenge,code_challenge_method:'S256',state,id_token_add_organizations:'true',codex_cli_simplified_flow:'true',originator:'codex_cli_rs'}))url.searchParams.set(key,value);
    session.timer=setTimeout(()=>this.finish(session,'failed','OAuth 登录已超时，请重新开始。'),this.sessionTtlMs);session.timer.unref?.();
    this.sessions.set(sessionId,session);this.states.set(state,session);
    return {id:sessionId,authorizationUrl:url.toString()};
  }

  status(id) {
    const session=this.sessions.get(id);
    if(!session)throw new BotError(404,'oauth_session_not_found','OAuth 登录会话不存在或已过期。');
    return {id:session.id,status:session.status,...(session.error?{error:session.error}:{}),...(session.resultBot?{bot:session.resultBot}:{})};
  }

  cancel(id) {
    const session=this.sessions.get(id);
    if(!session)throw new BotError(404,'oauth_session_not_found','OAuth 登录会话不存在或已过期。');
    if(session.status==='pending')this.finish(session,'cancelled','OAuth 登录已取消。');
    return this.status(id);
  }

  finish(session,status,error='') {
    if(session.status!=='pending')return;
    session.status=status;session.error=error;session.verifier='';
    clearTimeout(session.timer);this.states.delete(session.state);session.state='';
    const cleanup=setTimeout(()=>this.sessions.delete(session.id),RESULT_TTL_MS);cleanup.unref?.();
    this.closeIfIdle();
  }

  closeIfIdle() {
    if(!this.servers.length||[...this.sessions.values()].some(session=>session.status==='pending'))return;
    const servers=this.servers;this.servers=[];this.server=null;
    this.closing=Promise.all(servers.map(server=>new Promise(resolve=>server.close(()=>resolve()))));
  }

  async exchange(code,verifier,redirectUri) {
    const body=new URLSearchParams({grant_type:'authorization_code',client_id:this.clientId,code,redirect_uri:redirectUri,code_verifier:verifier});
    let response;
    try {response=await this.fetchImpl(this.tokenUrl,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',accept:'application/json'},body:body.toString(),signal:AbortSignal.timeout(this.exchangeTimeoutMs)});}
    catch {throw new BotError(502,'oauth_exchange_failed','OAuth Token 交换失败，请重新登录。');}
    let data;
    try {data=await response.json();}catch{data=null;}
    if(!response.ok||!data||typeof data!=='object')throw new BotError(502,'oauth_exchange_failed','OAuth Token 交换失败，请重新登录。');
    const accessToken=typeof data.access_token==='string'?data.access_token.trim():'';
    const refreshToken=typeof data.refresh_token==='string'?data.refresh_token.trim():'';
    const idToken=typeof data.id_token==='string'?data.id_token.trim():'';
    if(!accessToken||!refreshToken||accessToken.length>32768||refreshToken.length>32768||idToken.length>32768||/\s/.test(accessToken)||/\s/.test(refreshToken))
      throw new BotError(502,'oauth_tokens_invalid','OAuth 响应缺少可续期凭据，请重新登录。');
    const meta=extractTokenMeta(accessToken,idToken);
    const expires=meta.expires||(Number.isFinite(Number(data.expires_in))&&Number(data.expires_in)>0?this.now()+Number(data.expires_in)*1000:this.now()+3600*1000);
    return {accessToken,refreshToken,idToken,accountId:meta.accountId,email:meta.email,plan:meta.plan,isFedramp:meta.isFedramp,expires,userId:meta.userId,source:'oauth'};
  }

  async handleCallback(req,res) {
    const requestUrl=new URL(req.url||'/',`http://localhost:${this.server?.address()?.port||this.callbackPort}`);
    const port=this.server?.address()?.port||this.callbackPort;
    const validHost=new Set([`localhost:${port}`,`127.0.0.1:${port}`,`[::1]:${port}`]);
    if(req.method!=='GET'||requestUrl.pathname!==CALLBACK_PATH||!validHost.has(String(req.headers.host||'').toLowerCase())) {
      res.writeHead(404,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(html('OAuth 回调地址无效'));return;
    }
    const states=requestUrl.searchParams.getAll('state');
    const codes=requestUrl.searchParams.getAll('code');
    const session=states.length===1?this.states.get(states[0]):null;
    if(!session||session.status!=='pending'||session.processing||this.now()-session.createdAt>this.sessionTtlMs) {
      res.writeHead(400,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(html('OAuth 登录链接无效或已使用'));return;
    }
    session.processing=true;
    const oauthError=requestUrl.searchParams.get('error');
    if(oauthError||codes.length!==1||!codes[0]||codes[0].length>8192) {
      this.finish(session,'failed',oauthError==='access_denied'?'你已取消 OpenAI OAuth 授权。':'OAuth 授权未完成，请重新开始。');
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(html('OAuth 授权未完成'));return;
    }
    try {
      const verifier=session.verifier;
      const credential=await this.exchange(codes[0],verifier,this.redirectUri());
      if(session.status!=='pending') {
        res.writeHead(400,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(html('OAuth 登录已结束'));return;
      }
      const bot=this.store.saveOAuthCredential(session.botId,credential,session.revision);
      session.resultBot=bot;this.finish(session,'completed');
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(html('OpenAI OAuth 登录完成'));
    } catch(error) {
      const message=error instanceof BotError&&error.code==='oauth_bot_changed'?'Bot 配置已变化，本次登录结果未覆盖现有凭据。':'OAuth 登录失败，请重新开始。';
      this.finish(session,'failed',message);
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(html('OAuth 登录失败'));
    }
  }

  async close() {
    this.closed=true;
    for(const session of this.sessions.values())if(session.status==='pending')this.finish(session,'cancelled','OAuth 登录服务已关闭。');
    if(this.starting)try{await this.starting;}catch{}
    if(this.servers.length){const servers=this.servers;this.servers=[];this.server=null;this.closing=Promise.all(servers.map(server=>new Promise(resolve=>server.close(()=>resolve()))));}
    if(this.closing)await this.closing;
  }
}
