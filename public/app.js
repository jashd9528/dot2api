(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const DEFAULT_MESSAGE = 'Reply with exactly: BOT-OK';
  const API_BASE = 'http://127.0.0.1:14326/v1';
  const MAX_AUTH_FILE_BYTES = 1024 * 1024;
  const EFFORT_LABELS = { none: 'none · 无', minimal: 'minimal · 最低', low: 'low · 低', medium: 'medium · 中', high: 'high · 高', xhigh: 'xhigh · 极高' };
  const MODE_LABELS = { local: 'LOCAL', token: 'TOKEN', oauth: 'OAUTH' };
  const OAUTH_POPUP_KEY = 'dot2api.oauthPopup';
  const state = {
    bots: [], defaultBotId: null, selectedId: null, loaded: false, busy: false,
    dirty: false, fileVersion: 0, models: new Map(), checks: new Map(), tests: new Map(), conversations: new Map(),
    modelConsistencyEnabled: null, savingConsistency: false, testController: null,
    oauthStarting: false, oauthSessionId: '', oauthBotId: '', oauthStatus: '', oauthWindow: null, oauthUrl: '',
  };

  function text(value, fallback = '') {
    return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
  }

  // Server messages are text, never markup. Known credential patterns and any
  // secrets from the current request are removed before a message reaches DOM.
  function redact(value, secrets = []) {
    let result = text(value);
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length > 0) result = result.split(secret).join('[已隐藏凭据]');
    }
    return result
      .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏凭据]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[已隐藏凭据]')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[已隐藏凭据]')
      .replace(/((?:access_token|refresh_token|id_token|api_key|authorization)["']?\s*[:=]\s*["']?)[^\s,"'<>}]+/gi, '$1[已隐藏凭据]');
  }

  function collectSecrets(body) {
    const secrets = [];
    const visit = (value, key = '') => {
      if (typeof value === 'string' && /token|key|secret|password/i.test(key)) secrets.push(value);
      else if (value && typeof value === 'object') Object.entries(value).forEach(([childKey, child]) => visit(child, childKey));
    };
    if (body && typeof body === 'object') visit(body);
    return secrets;
  }

  function uiError(message, code = 'client_error') {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function csrfToken() {
    const token = document.querySelector('meta[name="csrf-token"]')?.content?.trim();
    if (!token || token === '__CSRF_TOKEN__') {
      throw uiError('管理页面尚未注入 CSRF Token。请通过正在运行的 Dot2API 服务打开此页，再刷新。', 'csrf_missing');
    }
    return token;
  }

  async function api(path, { method = 'GET', body, timeout = 90000, signal, conversationId } = {}) {
    if (!path.startsWith('/api/') || path.startsWith('//') || path.includes('#')) throw uiError('管理接口地址格式错误。');
    const token = csrfToken();
    const controller = new AbortController();
    const timeoutId = timeout > 0 ? window.setTimeout(() => controller.abort(), timeout) : null;
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const secrets = collectSecrets(body);
    try {
      const headers = { Accept: 'application/json', 'X-CSRF-Token': token };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (conversationId) headers['X-Dot2api-Conversation'] = conversationId;
      const response = await fetch(path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: requestSignal,
      });
      if (response.status === 204 && response.ok) return null;
      let data;
      try { data = await response.json(); }
      catch (error) { if (requestSignal.aborted) throw error; throw uiError(`服务端返回了非 JSON 响应（HTTP ${response.status}）。请检查本地服务状态。`, 'invalid_response'); }
      if (!response.ok) {
        const error = uiError(redact(data?.error?.message, secrets) || `管理请求失败（HTTP ${response.status}）。`, text(data?.error?.code, 'http_error'));
        error.status = response.status;
        throw error;
      }
      requestSignal.throwIfAborted();
      return data;
    } catch (error) {
      if (signal?.aborted) throw uiError('请求已取消，已停止等待并通知服务端取消。', 'request_cancelled');
      if (requestSignal.aborted) throw uiError('请求超时；服务端任务可能仍在执行。请先刷新状态，再决定是否重试。', 'request_timeout');
      if (error.code) throw error;
      throw uiError('本地服务连接中断。请检查后台状态后刷新页面。', 'network_error');
    } finally {
      window.clearTimeout(timeoutId);
      secrets.fill('');
    }
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = redact(content);
    return node;
  }

  function notice(message, tone = 'success') {
    const toast = element('div', 'toast');
    toast.dataset.tone = tone;
    toast.append(element('span', '', message));
    const close = element('button', '', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭提示');
    close.addEventListener('click', () => toast.remove());
    toast.append(close);
    $('toast-stack').append(toast);
    while ($('toast-stack').children.length > 4) $('toast-stack').firstElementChild.remove();
    window.setTimeout(() => toast.remove(), tone === 'error' ? 12000 : 6500);
  }

  function showPageError(message) {
    $('page-alert').textContent = redact(message);
    $('page-alert').hidden = !message;
  }

  function normalizeCredential(value = {}) {
    return {
      configured: value.configured === true,
      source: ['token', 'oauth', 'local'].includes(value.source) ? value.source : '',
      expires: typeof value.expires === 'string' || typeof value.expires === 'number' ? value.expires : null,
      hasRefreshToken: value.hasRefreshToken === true,
    };
  }

  function normalizeBot(value) {
    if (!value || typeof value !== 'object' || !text(value.id)) throw uiError('服务端 Bot 数据缺少 ID。', 'invalid_response');
    const mode = Object.hasOwn(MODE_LABELS, value.mode) ? value.mode : 'local';
    return {
      id: text(value.id), name: redact(text(value.name, '未命名 Bot')), mode,
      model: text(value.model), effort: text(value.effort), instructions: text(value.instructions), enabled: value.enabled === true,
      revision: Number.isSafeInteger(value.revision) ? value.revision : 0,
      credential: normalizeCredential(value.credential),
      dot: value.dot && typeof value.dot === 'object' && text(value.dot.url) ? { url: text(value.dot.url), id: text(value.dot.id) } : null,
      createdAt: text(value.createdAt), updatedAt: text(value.updatedAt),
    };
  }

  function normalizeModels(models) {
    if (!Array.isArray(models)) throw uiError('服务端模型列表格式错误。', 'invalid_response');
    const seen = new Set();
    return models.flatMap((model) => {
      if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id || seen.has(model.id)) return [];
      seen.add(model.id);
      const hasEfforts = Array.isArray(model.supported_reasoning_efforts);
      const efforts = hasEfforts ? model.supported_reasoning_efforts.map((item) => typeof item === 'string' ? item : text(item?.reasoning_effort || item?.effort || item?.id)).filter(Boolean) : [];
      return [{ id: model.id, displayName: text(model.display_name, model.id), efforts: [...new Set(efforts)], hasEfforts, defaultEffort: text(model.default_reasoning_effort) }];
    });
  }

  function selectedBot() { return state.bots.find((bot) => bot.id === state.selectedId) || null; }
  function selectedMode() { return document.querySelector('input[name="mode"]:checked')?.value || 'local'; }
  function botPath(id, suffix = '') { return `/api/bots/${encodeURIComponent(id)}${suffix}`; }

  function conversationKey(id) { return `dot2api:conversation:${id}`; }

  function normalizeConversation(value, botId, expectedId) {
    if (!value || typeof value.id !== 'string' || !value.id || value.botId !== botId ||
        (expectedId && value.id !== expectedId) || typeof value.model !== 'string' || !value.model ||
        typeof value.effort !== 'string' || !value.effort || !['new', 'idle', 'tools', 'running', 'submitting', 'blocked'].includes(value.status)) {
      throw uiError('服务端会话绑定记录不完整或与已保存 ID 不一致。', 'invalid_response');
    }
    return { id: value.id, model: value.model, effort: value.effort, status: value.status, threadId: text(value.threadId) };
  }

  async function restoreConversation(bot) {
    if (!bot || state.conversations.has(bot.id)) return;
    const conversation = { id: '', data: null, loading: true, error: '' };
    state.conversations.set(bot.id, conversation);
    updateActions();
    try {
      conversation.id = localStorage.getItem(conversationKey(bot.id)) || '';
      if (conversation.id) {
        const result = await api(botPath(bot.id, `/conversations/${encodeURIComponent(conversation.id)}`));
        conversation.data = normalizeConversation(result, bot.id, conversation.id);
      }
    } catch (error) {
      conversation.error = `会话加载未完成：${error.message} 请刷新重试；已保存的会话 ID 保持不变。`;
    } finally {
      conversation.loading = false;
      if (state.selectedId === bot.id) updateActions();
    }
  }

  function renderConversation() {
    const dotBot = selectedBot();
    if (dotBot?.dot) { $('conversation-binding').textContent = redact(`已绑定 Dot · ${dotBot.dot.url}。测试与 API 请求只发送最后一条用户文本到该 Dot，不建立持久会话；上下文由 Dot 自己保存。`); return; }
    const conversation = state.conversations.get(state.selectedId);
    let message = '尚未建立会话；首次发送时固定模型与思考强度，之后只发送新增消息。';
    if (conversation?.loading) message = `正在读取会话绑定${conversation.id ? ` · ${conversation.id}` : ''}…`;
    else if (conversation?.error) message = `${conversation.id ? `会话 ${conversation.id} · ` : ''}${conversation.error}`;
    else if (conversation?.data) {
      const value = conversation.data;
      message = `会话 ${value.id} · 模型 ${value.model} · 思考强度 ${value.effort} · 最近状态 ${value.status}。刷新、取消或切换 Bot 保留此绑定；修改 Bot 默认值只影响以后建立的会话。`;
    }
    $('conversation-binding').textContent = redact(message);
  }

  function dateLabel(value) {
    if (value === null || value === undefined || value === '') return '未报告';
    const number = typeof value === 'number' ? (value < 100000000000 ? value * 1000 : value) : value;
    const date = new Date(number);
    return Number.isNaN(date.getTime()) ? '未报告' : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  }

  function clearCredential({ announce = false } = {}) {
    state.fileVersion += 1;
    $('credential-input').value = '';
    $('credential-file').value = '';
    $('credential-format').value = 'auto';
    $('credential-file-status').textContent = '未选择文件 · 最大 1 MB';
    if (announce) notice('已清空本次输入；服务端已保存凭据保持不变。');
  }

  function renderSummary() {
    $('metric-total').textContent = state.loaded ? String(state.bots.length) : '—';
    $('metric-enabled').textContent = state.loaded ? String(state.bots.filter((bot) => bot.enabled).length) : '—';
    $('metric-default').textContent = state.bots.find((bot) => bot.id === state.defaultBotId)?.name || (state.loaded ? '尚未设置' : '—');
    $('bot-count').textContent = state.loaded ? String(state.bots.length) : '—';
  }

  function renderBotList() {
    const list = $('bot-list');
    list.replaceChildren();
    list.setAttribute('aria-busy', String(state.busy));
    const query = $('bot-search').value.trim().toLowerCase();
    const bots = state.bots.filter((bot) => `${bot.name} ${bot.id} ${bot.model}`.toLowerCase().includes(query));
    if (!bots.length) {
      const empty = element('div', 'list-empty');
      empty.append(element('span', 'empty-symbol', '+'), element('strong', '', query ? '没有匹配的 Bot' : state.loaded ? '创建你的第一个 Bot' : '等待本地服务'), element('p', '', query ? '试试其他名称、ID 或模型。' : state.loaded ? '点击右上角 +，配置一个独立身份。' : '连接服务后刷新此页。'));
      list.append(empty);
      return;
    }
    for (const bot of bots) {
      const button = element('button', 'bot-item');
      button.type = 'button';
      button.disabled = state.busy;
      button.setAttribute('aria-pressed', String(bot.id === state.selectedId));
      button.setAttribute('aria-label', `${bot.name}，${bot.enabled ? '已启用' : '已停用'}${bot.id === state.defaultBotId ? '，默认 Bot' : ''}`);
      const top = element('span', 'bot-item-top');
      top.append(element('span', 'bot-item-avatar', Array.from(bot.name.trim())[0]?.toUpperCase() || 'D'), element('span', 'bot-item-name', bot.name));
      const dot = element('span', `bot-item-state${bot.enabled ? ' enabled' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      top.append(dot);
      button.append(top, element('span', 'bot-item-model', bot.model || '尚未选择模型'));
      const tags = element('span', 'bot-item-tags');
      tags.append(element('span', 'bot-tag', MODE_LABELS[bot.mode]));
      if (bot.id === state.defaultBotId) tags.append(element('span', 'bot-tag default', '默认'));
      if (!bot.enabled) tags.append(element('span', 'bot-tag', '已停用'));
      button.append(tags);
      button.addEventListener('click', () => selectBot(bot.id));
      list.append(button);
    }
  }

  function renderCredential() {
    const bot = selectedBot();
    const credential = bot?.credential;
    $('credential-meta').className = `credential-meta${credential?.configured ? ' tone-success' : ''}`;
    if (!bot) { $('credential-summary').textContent = '保存后显示服务端凭据状态'; return; }
    if (!credential.configured) { $('credential-summary').textContent = '服务端未配置凭据 · 可先保存草稿'; return; }
    const source = credential.source === 'local' ? '本机 Codex' : credential.source === 'oauth' ? 'OpenAI OAuth' : credential.source === 'token' ? '独立凭据' : '服务端';
    const pending = selectedMode() === 'oauth' && bot.mode !== 'oauth' ? ' · OAuth 授权成功后替换' : '';
    $('credential-summary').textContent = `已配置 · ${source} · 到期：${dateLabel(credential.expires)} · Refresh Token：${credential.hasRefreshToken ? '有' : '未报告'}${pending}`;
  }

  function renderOAuth() {
    const bot = selectedBot();
    const active = Boolean(state.oauthSessionId && state.oauthBotId === bot?.id);
    $('oauth-login').disabled = state.busy || state.oauthStarting || Boolean(state.oauthSessionId) || !bot || selectedMode() !== 'oauth';
    $('oauth-login').setAttribute('aria-busy', String(state.oauthStarting || Boolean(state.oauthSessionId)));
    $('oauth-cancel').hidden = !active;
    $('oauth-link-box').hidden = !active || !state.oauthUrl;
    $('oauth-url').textContent = active ? state.oauthUrl : '';
    $('oauth-status').hidden = !bot || state.oauthBotId !== bot.id || !state.oauthStatus;
    $('oauth-status').textContent = state.oauthStatus;
  }

  function renderMode() {
    const mode = selectedMode();
    $('local-note').hidden = mode !== 'local';
    $('token-fields').hidden = mode !== 'token';
    $('oauth-fields').hidden = mode !== 'oauth';
    renderOAuth();
    renderCredential();
  }

  let activeModelIndex = -1;

  function closeModelOptions() {
    $('model-options').hidden = true;
    $('bot-model').setAttribute('aria-expanded', 'false');
    $('bot-model').removeAttribute('aria-activedescendant');
    $('model-toggle').setAttribute('aria-expanded', 'false');
    $('model-toggle').setAttribute('aria-label', '展开模型列表');
    activeModelIndex = -1;
  }

  // Opening shows the entire catalog; only an input event filters it.
  function renderModelOptions(query = null) {
    const catalog = state.models.get(state.selectedId);
    const list = $('model-options');
    closeModelOptions();
    list.replaceChildren();
    const search = (query || '').trim().toLowerCase();
    const models = (catalog?.data || []).filter((model) => `${model.id} ${model.displayName}`.toLowerCase().includes(search));
    for (const [index, model] of models.entries()) {
      const option = element('div', 'model-option');
      option.id = `model-option-${index}`;
      option.dataset.model = model.id;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(model.id === $('bot-model').value.trim()));
      option.append(element('span', 'model-option-id', model.id));
      if (model.displayName !== model.id) option.append(element('span', 'model-option-name', model.displayName));
      list.append(option);
    }
    if (!models.length) list.append(element('div', 'model-empty', catalog ? '没有匹配的模型；仍可填写精确 ID。' : '先拉取实时模型，或直接填写精确 ID。'));
    if (query !== null && !state.busy) {
      list.hidden = false;
      $('bot-model').setAttribute('aria-expanded', 'true');
      $('model-toggle').setAttribute('aria-expanded', 'true');
      $('model-toggle').setAttribute('aria-label', '收起模型列表');
    }
    renderEfforts();
  }

  function chooseModel(option) {
    $('bot-model').value = option.dataset.model;
    closeModelOptions();
    renderEfforts();
    setDirty();
    $('bot-model').focus();
  }

  function renderEfforts() {
    const catalog = state.models.get(state.selectedId);
    const modelId = $('bot-model').value.trim();
    const model = catalog?.data.find((item) => item.id === modelId);
    const current = $('bot-effort').value;
    const efforts = model?.hasEfforts ? model.efforts : Object.keys(EFFORT_LABELS);
    const select = $('bot-effort');
    select.replaceChildren();
    const option = document.createElement('option');
    option.value = '';
    option.textContent = model?.defaultEffort ? `模型默认（${model.defaultEffort}）` : '模型默认';
    select.append(option);
    for (const effort of efforts) {
      const item = document.createElement('option');
      item.value = effort;
      item.textContent = EFFORT_LABELS[effort] || effort;
      select.append(item);
    }
    if (current && !efforts.includes(current)) {
      const unverified = document.createElement('option');
      unverified.value = current;
      unverified.textContent = `${current} · 当前列表未支持`;
      select.append(unverified);
    }
    select.value = current;
    const source = catalog?.source === 'live' ? '实时模型' : '连接检查返回模型';
    let help = !state.selectedId ? '新建可先保存草稿，再拉取实时模型；模型为空时不发送生成测试。' : !catalog ? '模型列表尚未拉取。只使用精确模型 ID，不自动选择或切换到其他模型。' : `${source} ${catalog.data.length} 个 · ${catalog.fetchedAt}。`;
    if (catalog && modelId && !model) help += ' 当前模型不在列表中；保留原值，等待服务端严格核验。';
    if (model?.hasEfforts && current && !model.efforts.includes(current)) help += ' 当前思考强度不在支持列表中，请显式选择。';
    $('model-help').textContent = help;
  }

  function renderSavedContext() {
    const bot = selectedBot();
    $('bot-header').textContent = bot ? `x-dot2api-bot: ${bot.id}` : 'x-dot2api-bot: <保存后获取 ID>';
    $('api-base-url').textContent = API_BASE;
    $('copy-bot-header').disabled = !bot;
    $('test-context').textContent = bot ? `${bot.name}${state.dirty ? ' · 待保存' : ' · 已保存配置'}` : '尚未保存 Bot';
    $('save-note').textContent = state.dirty ? '有未保存更改 · 保存不会生成内容' : bot ? `已保存 · ${dateLabel(bot.updatedAt)}` : '保存配置不会生成内容';
    $('unsaved-chip').hidden = !state.dirty;
  }

  function updateActions() {
    const bot = selectedBot();
    const conversation = state.conversations.get(bot?.id);
    const dotBound = Boolean(bot?.dot);
    const conversationBlocked = !dotBound && (conversation?.loading || conversation?.error || ['running', 'submitting', 'blocked'].includes(conversation?.data?.status));
    const boundModel = dotBound || conversation?.data?.model || bot?.model;
    const blocked = state.busy || !bot || state.dirty;
    $('config-fields').disabled = state.busy;
    if (state.busy) closeModelOptions();
    $('new-bot').disabled = state.busy;
    $('refresh-all').disabled = state.busy || state.savingConsistency;
    $('save-bot').disabled = state.busy;
    $('save-check').disabled = state.busy;
    $('reset-form').disabled = state.busy;
    $('set-default').disabled = blocked || bot?.id === state.defaultBotId;
    $('set-default').textContent = bot?.id === state.defaultBotId ? '默认 Bot' : '设为默认';
    $('delete-bot').disabled = state.busy || !bot || bot.id === state.defaultBotId;
    $('delete-bot').title = bot?.id === state.defaultBotId ? '默认 Bot 保留；请先切换默认 Bot' : '删除当前 Bot（操作前将确认）';
    $('load-models').disabled = blocked || !bot?.credential.configured;
    $('check-connection').disabled = blocked || !bot?.credential.configured;
    $('send-test').disabled = blocked || conversationBlocked || !bot?.credential.configured || !bot?.enabled || !boundModel;
    $('cancel-test').hidden = !state.testController;
    $('cancel-test').disabled = !state.testController || state.testController.signal.aborted;
    $('test-input').disabled = state.busy;
    $('bot-form').setAttribute('aria-busy', String(state.busy));
    let help = dotBound ? '仅点击按钮才发送；消息直接发到绑定的 Dot，不建立会话，模型核验不适用。' : conversation?.id ? '仅发送新增消息，沿用已保存会话的模型与思考强度。' : '仅点击按钮才生成；首次发送前保存当前模型与思考强度的会话绑定。';
    if (!bot) help = '请先保存 Bot；此操作会发送一次生成请求。';
    else if (state.dirty) help = '请先保存更改，再使用已保存的配置发送测试。';
    else if (!bot.credential.configured) help = '请先保存并验证凭据，再发送生成测试。';
    else if (!bot.enabled) help = '请先启用 Bot 并保存，再发送生成测试。';
    else if (conversationBlocked) help = '会话记录正在读取或尚未就绪；请查看下方绑定状态，必要时刷新重试。不会自动新建替代会话。';
    else if (!boundModel) help = '请明确选择模型并保存；此处不自动选择或更换模型。';
    $('test-help').textContent = help;
    renderSavedContext();
    renderConversation();
    renderConsistency();
    renderOAuth();
    for (const button of $('bot-list').querySelectorAll('button')) button.disabled = state.busy;
  }

  function setDirty() {
    state.dirty = true;
    updateActions();
  }

  function fillEditor() {
    const bot = selectedBot();
    clearCredential();
    state.dirty = false;
    $('bot-name').value = bot?.name || 'My Dot';
    $('bot-enabled').checked = bot ? bot.enabled : true;
    document.querySelectorAll('input[name="mode"]').forEach((input) => { input.checked = input.value === (bot?.mode || 'local'); });
    $('bot-model').value = bot?.model || '';
    $('bot-instructions').value = bot?.instructions || '';
    $('bot-dot-url').value = bot?.dot?.url || '';
    // Preserve the exact stored effort even when a model catalog is not loaded.
    $('bot-effort').replaceChildren();
    const effortOption = document.createElement('option');
    effortOption.value = bot?.effort || '';
    effortOption.textContent = bot?.effort || '模型默认';
    $('bot-effort').append(effortOption);
    $('editor-avatar').textContent = bot ? Array.from(bot.name.trim())[0]?.toUpperCase() || 'D' : '+';
    $('editor-title').textContent = bot?.name || '新建 Bot';
    $('editor-kicker').textContent = bot ? 'BOT CONFIGURATION' : 'NEW BOT';
    $('editor-subtitle').textContent = bot ? `ID / ${bot.id}` : '从一个独立的接入身份开始。';
    $('test-input').value = DEFAULT_MESSAGE;
    renderMode();
    renderCredential();
    renderModelOptions();
    renderConnection();
    renderTest();
    renderSummary();
    renderBotList();
    updateActions();
    restoreConversation(bot);
  }

  function confirmAction({ title, message, label = '确认' }) {
    return new Promise((resolve) => {
      const dialog = $('confirm-dialog');
      $('confirm-title').textContent = title;
      $('confirm-message').textContent = redact(message);
      $('confirm-accept').textContent = label;
      let settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        $('confirm-cancel').removeEventListener('click', cancel);
        $('confirm-accept').removeEventListener('click', accept);
        dialog.removeEventListener('cancel', escape);
        dialog.removeEventListener('close', close);
        dialog.close();
        resolve(result);
      }
      const cancel = () => finish(false);
      const accept = () => finish(true);
      const escape = (event) => { event.preventDefault(); finish(false); };
      const close = () => finish(false);
      $('confirm-cancel').addEventListener('click', cancel);
      $('confirm-accept').addEventListener('click', accept);
      dialog.addEventListener('cancel', escape);
      dialog.addEventListener('close', close);
      dialog.showModal();
    });
  }

  async function allowDiscard() {
    if (!state.dirty && !$('credential-input').value) return true;
    return confirmAction({ title: '丢弃未保存的更改？', message: '配置更改与本次输入的凭据将被清空。服务端已保存的配置和凭据保持不变。', label: '丢弃更改' });
  }

  async function selectBot(id) {
    if (state.busy || id === state.selectedId || !(await allowDiscard())) return;
    state.selectedId = id;
    fillEditor();
    if (window.matchMedia('(max-width: 800px)').matches) $('editor-title').scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }

  async function newBot() {
    if (state.busy || !(await allowDiscard())) return;
    state.selectedId = null;
    fillEditor();
    $('bot-name').focus();
  }

  function renderConsistency() {
    const enabled = state.modelConsistencyEnabled;
    const toggle = $('model-consistency-toggle');
    toggle.disabled = state.savingConsistency || (state.busy && !state.testController) || typeof enabled !== 'boolean';
    toggle.setAttribute('aria-checked', String(enabled !== false));
    toggle.setAttribute('aria-busy', String(state.savingConsistency));
    toggle.textContent = state.savingConsistency ? '保存中…' : enabled === null ? '读取中…' : enabled ? '已开启' : '已关闭';
    $('consistency-control').dataset.enabled = String(enabled !== false);
    $('consistency-description').textContent = enabled === null ? '正在读取全局设置…' : enabled ? '未通过持续重试 · 不换模型' : '跳过一致性拦截 · 不自动重试';
    $('consistency-policy').textContent = enabled === null ? '正在读取模型一致性设置…' : enabled ? '模型一致性已开启 · 未通过时按同一模型与强度持续重试，可取消请求。' : '模型一致性已关闭 · 放行未核验结果，仍检查上游错误、完成状态与工具归属。';
  }

  async function toggleConsistency() {
    if (state.savingConsistency || (state.busy && !state.testController) || typeof state.modelConsistencyEnabled !== 'boolean') return;
    state.savingConsistency = true;
    updateActions();
    try {
      const result = await api('/api/settings', { method: 'PATCH', body: { modelConsistencyEnabled: !state.modelConsistencyEnabled } });
      if (typeof result?.modelConsistencyEnabled !== 'boolean') throw uiError('服务端设置格式错误。', 'invalid_response');
      state.modelConsistencyEnabled = result.modelConsistencyEnabled;
      notice(state.modelConsistencyEnabled ? '模型一致性已开启，核验未通过时持续重试同一模型。' : '模型一致性已关闭；正在等待的请求在本轮完整响应后按新设置处理。', state.modelConsistencyEnabled ? 'success' : 'warning');
      renderTest();
    } catch (error) { notice(error.message, 'error'); }
    finally { state.savingConsistency = false; updateActions(); }
  }

  function renderSystem(system) {
    $('service-indicator').dataset.state = 'ready';
    $('service-state').textContent = '本地服务在线';
    $('system-pid').textContent = text(system.pid, '未报告');
    $('system-version').textContent = redact(text(system.version, '未报告'));
    $('system-backend').textContent = redact(text(system.backend, '未报告'));
    $('system-instance').textContent = redact(text(system.instanceId, '未报告'));
    $('api-auth-note').textContent = system.authRequiredForApi === true ? 'API 已要求鉴权，请按服务端配置传入 API 凭据。上游 Token 不属于 Base URL 或 hash。' : system.authRequiredForApi === false ? '当前服务报告 API 未要求额外鉴权。上游 Token 只在凭据区域提交，不进入 Base URL 或 hash。' : 'API 鉴权要求未报告。上游 Token 只在凭据区域提交，不进入 Base URL 或 hash。';
    // system.csrfToken is deliberately ignored: the server-injected meta is the
    // sole source, and the system response is never rendered as raw JSON.
    state.modelConsistencyEnabled = typeof system.settings?.modelConsistencyEnabled === 'boolean' ? system.settings.modelConsistencyEnabled : null;
    renderConsistency();
  }

  async function refresh({ initial = false } = {}) {
    if (state.busy || state.savingConsistency || (!initial && !(await allowDiscard()))) return;
    state.busy = true;
    updateActions();
    $('refresh-all').setAttribute('aria-busy', 'true');
    try {
      const [botsResult, systemResult] = await Promise.allSettled([api('/api/bots'), api('/api/system')]);
      const messages = [];
      if (systemResult.status === 'fulfilled') renderSystem(systemResult.value || {});
      else {
        $('service-indicator').dataset.state = 'error';
        $('service-state').textContent = '服务状态待确认';
        messages.push(systemResult.reason.message);
      }
      if (botsResult.status === 'fulfilled') {
        const payload = botsResult.value;
        if (!Array.isArray(payload?.data)) throw uiError('服务端 Bot 列表格式错误。', 'invalid_response');
        state.bots = payload.data.map(normalizeBot);
        state.defaultBotId = text(payload.defaultBotId) || null;
        state.loaded = true;
        state.models.clear(); state.checks.clear(); state.tests.clear(); state.conversations.clear();
        if (!state.bots.some((bot) => bot.id === state.selectedId)) state.selectedId = state.bots.find((bot) => bot.id === state.defaultBotId)?.id || state.bots[0]?.id || null;
        fillEditor();
        $('last-synced').textContent = `已同步 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
      } else {
        messages.push(botsResult.reason.message);
        renderBotList();
      }
      showPageError([...new Set(messages)].join(' '));
      if (!initial && !messages.length) notice('已同步服务与 Bot 配置。');
    } catch (error) { showPageError(error.message); }
    finally {
      state.busy = false;
      $('refresh-all').removeAttribute('aria-busy');
      $('bot-list').setAttribute('aria-busy', 'false');
      updateActions();
    }
  }

  function parseAuthJson(raw) {
    let json;
    try { json = JSON.parse(raw); } catch { throw uiError('auth JSON 格式错误。请导入完整 JSON 对象；内容不会回显。', 'invalid_auth_json'); }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw uiError('auth JSON 应为对象，而不是数组、字符串或空值。', 'invalid_auth_json');
    return json;
  }

  function formPayload() {
    const mode = selectedMode();
    const name = $('bot-name').value.trim();
    if (!name) throw uiError('请填写 Bot 名称。');
    const payload = {
      name, mode, model: $('bot-model').value.trim(), effort: $('bot-effort').value,
      instructions: $('bot-instructions').value, enabled: $('bot-enabled').checked,
      dotUrl: $('bot-dot-url').value.trim(),
    };
    if (mode === 'token') {
      const value = $('credential-input').value.trim();
      if (value) {
        if (new TextEncoder().encode(value).length > MAX_AUTH_FILE_BYTES) throw uiError('凭据内容超过 1 MB，请检查选中的文件。');
        const format = $('credential-format').value;
        if (format === 'json' || (format === 'auto' && /^[\[{]/.test(value))) payload.authJson = parseAuthJson(value);
        else {
          if (/\s/.test(value)) throw uiError('access_token 应为不含空白的完整 Token。若粘贴的是 JSON，请选择 auth JSON 格式。');
          payload.accessToken = value;
        }
      }
    }
    return payload;
  }

  async function readCredentialFile() {
    const file = $('credential-file').files?.[0];
    if (!file) return;
    const version = ++state.fileVersion;
    $('credential-input').value = '';
    try {
      if (!/\.json$/i.test(file.name)) throw uiError('请选择 .json 文件。');
      if (!file.size || file.size > MAX_AUTH_FILE_BYTES) throw uiError('请选择非空且不超过 1 MB 的 JSON 文件。');
      const raw = await file.text();
      if (version !== state.fileVersion) return;
      parseAuthJson(raw);
      $('credential-input').value = raw;
      $('credential-format').value = 'json';
      $('credential-file-status').textContent = 'JSON 已读取，内容已隐藏 · 待保存';
      setDirty();
    } catch (error) {
      if (version === state.fileVersion) {
        clearCredential();
        notice(error.message, 'error');
      }
    } finally { if (version === state.fileVersion) $('credential-file').value = ''; }
  }

  function storeBot(bot) {
    const index = state.bots.findIndex((item) => item.id === bot.id);
    if (index >= 0) state.bots[index] = bot;
    else state.bots.push(bot);
    state.loaded = true;
    state.selectedId = bot.id;
  }

  async function saveBot({ check = false } = {}) {
    if (state.busy || !$('bot-form').reportValidity()) return;
    let payload;
    try { payload = formPayload(); }
    catch (error) { notice(error.message, 'error'); return; }
    const previousId = state.selectedId;
    state.busy = true;
    // Blank credential fields are omitted, so PATCH preserves old credentials.
    // Clear immediately after capture, including when a request later fails.
    clearCredential();
    updateActions();
    const button = check ? $('save-check') : $('save-bot');
    const originalLabel = button.textContent;
    button.textContent = '正在保存…';
    let saved = false;
    try {
      const response = await api(previousId ? botPath(previousId) : '/api/bots', { method: previousId ? 'PATCH' : 'POST', body: payload });
      const bot = normalizeBot(response?.data);
      storeBot(bot);
      state.models.delete(bot.id); state.checks.delete(bot.id); state.tests.delete(bot.id);
      fillEditor();
      saved = true;
      notice('Bot 已保存。凭据输入已清空，未发送生成请求。');
      if (check) {
        if (!bot.credential.configured) notice('已保存草稿；配置凭据后再进行连接验证。', 'warning');
        else {
          button.textContent = '正在验证…';
          await performCheck(bot);
        }
      }
      // Creation may establish the first default route; refresh only metadata,
      // never call generation, and keep the just-saved editor intact.
      if (!previousId) {
        try {
          const current = await api('/api/bots');
          if (Array.isArray(current?.data)) {
            state.bots = current.data.map(normalizeBot);
            state.defaultBotId = text(current.defaultBotId) || null;
            renderSummary(); renderBotList();
          }
        } catch { notice('Bot 已创建；默认路由状态等待下次刷新同步。', 'warning'); }
      }
    } catch (error) {
      notice(`${saved ? '配置已保存；验证未通过：' : '保存未完成：'}${error.message}`, 'error');
      if (!saved) state.dirty = true;
    } finally {
      if (payload) { delete payload.accessToken; delete payload.authJson; }
      clearCredential();
      state.busy = false;
      button.textContent = originalLabel;
      updateActions();
    }
  }

  async function pollOAuthLogin(sessionId, botId) {
    while (state.oauthSessionId === sessionId) {
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
      if (state.oauthSessionId !== sessionId) return;
      if (state.oauthWindow?.closed) {
        await api(`/api/oauth/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
        state.oauthSessionId = '';
        state.oauthStatus = 'OAuth 登录窗口已关闭。';
        updateActions();
        return;
      }
      const result = await api(`/api/oauth/${encodeURIComponent(sessionId)}`);
      if (result.status === 'pending') continue;
      state.oauthSessionId = '';
      if (result.status === 'completed' && result.bot) {
        const bot = normalizeBot(result.bot);
        const index = state.bots.findIndex((item) => item.id === botId);
        if (index >= 0) state.bots[index] = bot;
        state.models.delete(botId); state.checks.delete(botId); state.tests.delete(botId);
        state.oauthStatus = 'OpenAI OAuth 登录完成，凭据已加密保存。';
        renderSummary(); renderBotList(); renderCredential();
        notice(state.oauthStatus);
      } else {
        state.oauthStatus = redact(result.error || (result.status === 'cancelled' ? 'OAuth 登录已取消。' : 'OAuth 登录未完成。'));
        notice(state.oauthStatus, result.status === 'cancelled' ? 'warning' : 'error');
      }
      state.oauthWindow?.close();
      state.oauthWindow = null;
      updateActions();
      return;
    }
  }

  async function startOAuthLogin() {
    const bot = selectedBot();
    if (state.oauthStarting || state.oauthSessionId || !bot || selectedMode() !== 'oauth') return;
    let popup = null;
    if ($('oauth-popup').checked) {
      try { popup = window.open('about:blank', 'dot2api-openai-oauth', 'popup,width=520,height=720'); } catch {}
      if (!popup) notice('浏览器阻止了授权窗口，请复制下方授权链接打开。', 'warning');
    }
    state.oauthStarting = true; state.oauthBotId = bot.id; state.oauthStatus = '正在启动 OpenAI OAuth…'; state.oauthWindow = popup; state.oauthUrl = '';
    renderOAuth();
    let sessionId = '';
    try {
      const session = await api(botPath(bot.id, '/oauth'), { method: 'POST', body: { revision: bot.revision } });
      if (typeof session?.id !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(session.id)) throw uiError('OAuth 会话响应格式错误。', 'invalid_response');
      sessionId = session.id;
      state.oauthSessionId = sessionId;
      const authorizationUrl = new URL(session.authorizationUrl);
      if (authorizationUrl.origin !== 'https://auth.openai.com') throw uiError('OAuth 授权地址无效。', 'invalid_response');
      state.oauthUrl = authorizationUrl.href;
      popup?.location.replace(authorizationUrl.href);
      state.oauthStatus = popup ? '请在新窗口完成 OpenAI 登录并授权。' : '请复制授权链接，在本机浏览器打开并完成授权。';
      state.oauthStarting = false;
      updateActions();
      await pollOAuthLogin(sessionId, bot.id);
    } catch (error) {
      if (sessionId) try { await api(`/api/oauth/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }); } catch {}
      state.oauthSessionId = '';
      state.oauthStatus = `OAuth 登录未完成：${redact(error.message)}`;
      state.oauthWindow?.close(); state.oauthWindow = null;
      notice(state.oauthStatus, 'error');
    } finally {
      state.oauthStarting = false;
      updateActions();
    }
  }

  async function cancelOAuthLogin() {
    const sessionId = state.oauthSessionId;
    if (!sessionId) return;
    try {
      const result = await api(`/api/oauth/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      state.oauthStatus = result.status === 'cancelled' ? 'OAuth 登录已取消。' : 'OAuth 登录已结束。';
      state.oauthSessionId = '';
      state.oauthWindow?.close(); state.oauthWindow = null;
      updateActions();
    } catch (error) { notice(`取消 OAuth 登录失败：${error.message}`, 'error'); }
  }

  async function fetchModels() {
    const bot = selectedBot();
    if (state.busy || state.dirty || !bot?.credential.configured) return;
    state.busy = true; updateActions();
    const button = $('load-models');
    button.textContent = '正在拉取…';
    try {
      const response = await api(botPath(bot.id, '/models'));
      if (response?.source !== 'live') throw uiError('模型列表未标记为 live；不将缓存或推测结果标记为实时可用。', 'model_source_unverified');
      const data = normalizeModels(response.data);
      state.models.set(bot.id, { data, source: 'live', fetchedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
      renderModelOptions();
      notice(`已拉取 ${data.length} 个实时模型；当前模型保持不变。`, data.length ? 'success' : 'warning');
    } catch (error) { notice(error.message, 'error'); }
    finally { state.busy = false; button.textContent = '拉取实时模型 ↗'; updateActions(); }
  }

  async function performCheck(bot) {
    state.checks.set(bot.id, { state: 'pending', title: '正在验证连接…', message: '正在获取模型列表，不发送生成请求。' });
    renderConnection();
    try {
      const result = await api(botPath(bot.id, '/check'), { method: 'POST' });
      const models = normalizeModels(result?.models || []);
      const current = state.bots.find((item) => item.id === bot.id);
      if (current && result?.credential) current.credential = normalizeCredential(result.credential);
      const ok = result?.ok === true;
      const message = redact(result?.message) || (ok ? '凭据与模型列表检查完成；尚未执行生成测试。' : '服务端连接检查未通过。');
      state.checks.set(bot.id, {
        state: ok ? 'success' : 'error',
        title: ok ? '凭据连接通过' : '连接检查未通过',
        message, details: `返回模型 ${models.length} 个${result?.binding?.message ? ` · ${redact(result.binding.message)}` : ''}`,
      });
      if (ok) state.models.set(bot.id, { data: models, source: 'check', fetchedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
      renderConnection(); renderCredential(); renderModelOptions(); renderBotList();
      notice(ok ? '连接检查完成，未生成内容。' : message, ok ? 'success' : 'error');
    } catch (error) {
      state.checks.set(bot.id, { state: 'error', title: '连接检查未通过', message: error.message });
      renderConnection();
      throw error;
    }
  }

  async function checkConnection() {
    const bot = selectedBot();
    if (state.busy || state.dirty || !bot?.credential.configured) return;
    state.busy = true; updateActions();
    $('check-connection').textContent = '正在验证连接…';
    try { await performCheck(bot); }
    catch (error) { notice(error.message, 'error'); }
    finally { state.busy = false; $('check-connection').textContent = '验证凭据与连接 ↗'; updateActions(); }
  }

  function renderConnection() {
    const result = state.checks.get(state.selectedId);
    $('connection-result').dataset.state = result?.state || 'idle';
    $('connection-status').textContent = result?.title || '等待验证';
    $('connection-message').textContent = redact(result?.message) || '保存 Bot 并配置凭据后，显式点击开始。';
    $('connection-details').textContent = redact(result?.details);
    $('connection-details').hidden = !result?.details;
  }

  function auditField(label, value) {
    const group = document.createElement('div');
    group.append(element('dt', '', label), element('dd', '', value));
    return group;
  }

  function renderTest() {
    const result = state.tests.get(state.selectedId);
    $('test-output').dataset.state = result?.state || 'idle';
    $('test-result-status').textContent = result?.state === 'pending' ? (state.modelConsistencyEnabled ? '正在生成并核验…' : '正在生成 · 核验已关闭') : result?.title || '尚未发送';
    $('test-response').textContent = redact(result?.text) || (result?.state === 'pending' ? (state.modelConsistencyEnabled ? '核验未通过会持续重试同一模型与强度，每轮间隔 1 秒。可取消请求或关闭模型一致性。' : '正在等待完整响应，模型一致性核验已关闭。可取消请求。') : result ? '服务端未返回文本。' : '响应与模型核验证据将在这里显示。');
    $('test-error').textContent = redact(result?.error);
    $('test-error').hidden = !result?.error;
    const audit = $('test-audit');
    audit.replaceChildren();
    audit.hidden = !result?.audit;
    if (result?.audit) {
      const value = result.audit;
      audit.append(
        auditField('请求模型', result.requestedModel || '未报告'),
        auditField('绑定思考强度', result.effort || '未报告'),
        auditField('响应模型', result.model || '未报告'),
        auditField('实际观察模型', value.observedModel || '未报告'),
        auditField('实际观察思考强度', value.observedEffort || '未报告'),
        auditField('证据来源', value.evidenceSource || '未报告'),
        auditField('策略放行 / 尝试次数', `${value.acceptable === true ? '已放行' : '未放行'} / ${value.attempts}`),
        auditField('模型身份', value.modelVerified ? '已证实' : '未证实'),
        auditField('思考强度核验', value.effortVerified ? '已证实' : '未证实'),
        auditField('核验策略', value.policy || '未报告'),
      );
      if (result.conversationId) audit.append(auditField('Conversation ID', result.conversationId));
      if (result.threadId) audit.append(auditField('Thread ID', result.threadId));
      if (result.usage) audit.append(auditField('用量', result.usage));
    }
  }

  function normalizeTestResult(result, binding) {
    if (result?.backend === 'dot' || result?.audit?.policy === 'not-applicable') {
      const ok = result?.ok === true && result?.backend === 'dot' && result?.audit?.policy === 'not-applicable' && Boolean(text(result?.text));
      return {
        state: ok ? 'warning' : 'error', title: ok ? 'Dot 回复 · 模型核验不适用' : 'Dot 未返回有效回复',
        text: redact(result?.text), error: ok ? '' : redact(result?.error?.message || 'Dot 响应不完整，未标记为成功。'),
        requestedModel: '', model: text(result?.model), effort: '', conversationId: '', threadId: '', usage: '',
        audit: { pass: false, acceptable: ok, modelVerified: false, effortVerified: false, policy: 'not-applicable', observedModel: '', observedEffort: '', evidenceSource: 'Dot', attempts: text(result?.audit?.attemptCount, '1') },
      };
    }
    const audit = result?.audit || {};
    const observedModel = text(audit.observedModel);
    const observedEffort = text(audit.observedEffort);
    const evidenceSource = Array.isArray(audit.evidenceSource) ? audit.evidenceSource.map((value) => text(value)).filter(Boolean).join(' / ') : text(audit.evidenceSource);
    const requestedModel = text(result?.requested_model);
    const responseModel = text(result?.model);
    const effort = text(result?.effort);
    const conversationId = text(result?.conversation_id);
    const threadId = text(result?.thread_id);
    const evidencePresent = evidenceSource && !/^(?:none|unknown|unverified|null)$/i.test(evidenceSource);
    const matches = conversationId === binding.id && requestedModel === binding.model && responseModel === binding.model &&
      effort === binding.effort && Boolean(threadId) && (!binding.threadId || threadId === binding.threadId);
    const disabled = audit.enabled === false && audit.policy === 'disabled';
    const modelVerified = audit.modelVerified === true && observedModel === binding.model;
    const effortVerified = audit.effortVerified === true && observedEffort === binding.effort;
    const accepted = result?.ok === true && audit.acceptable === true && audit.failed !== true && matches &&
      (disabled || (audit.policy === 'strict-model-and-effort-evidence' && Boolean(evidencePresent) && modelVerified && effortVerified));
    let error = redact(result?.error?.message || (typeof result?.error === 'string' ? result.error : ''));
    if (!accepted && !error) error = '核验策略未放行或响应证据不一致。未将此结果标记为成功，也未切换模型。';
    const usage = result?.usage;
    const usageParts = usage && typeof usage === 'object' ? ['input_tokens', 'output_tokens', 'total_tokens', 'prompt_tokens', 'completion_tokens'].filter((key) => typeof usage[key] === 'number').map((key) => `${key}: ${usage[key]}`) : [];
    return {
      state: accepted ? (disabled ? 'warning' : 'success') : 'error',
      title: accepted ? (disabled ? '响应完成 · 模型核验已关闭' : '响应成功 · 模型与思考强度已证实') : '核验未放行',
      text: redact(result?.text), error, requestedModel, model: responseModel, effort, conversationId, threadId, usage: usageParts.join(' / '),
      audit: { pass: audit.pass, acceptable: accepted, modelVerified, effortVerified, policy: text(audit.policy), observedModel, observedEffort, evidenceSource, attempts: text(audit.attemptCount, Array.isArray(audit.attempts) ? String(audit.attempts.length) : text(audit.attempts, '未报告')) },
    };
  }

  async function sendTest() {
    const bot = selectedBot();
    const conversation = state.conversations.get(bot?.id);
    const dotBound = Boolean(bot?.dot);
    if (state.busy || state.dirty || !bot || (!dotBound && (!conversation || conversation.loading || conversation.error ||
        ['running', 'submitting', 'blocked'].includes(conversation.data?.status) || !(conversation.data?.model || bot.model))) ||
        !bot.enabled || !bot.credential.configured) return;
    const input = $('test-input').value.trim();
    if (!input) { notice('请填写测试消息。', 'warning'); $('test-input').focus(); return; }
    state.testController = new AbortController();
    state.busy = true; updateActions();
    state.tests.set(bot.id, { state: 'pending', title: dotBound ? '正在等待 Dot 回复…' : '正在生成并核验…' });
    renderTest();
    $('send-test').textContent = '正在生成…';
    try {
      if (!dotBound && !conversation.id) {
        try {
          // Finish saving this identity even if generation is cancelled while
          // creation is in flight, so a cancellation never replaces a session.
          const created = await api(botPath(bot.id, '/conversations'), { method: 'POST', body: {} });
          conversation.data = normalizeConversation(created, bot.id);
          conversation.id = conversation.data.id;
          localStorage.setItem(conversationKey(bot.id), conversation.id);
          renderConversation();
        } catch (error) {
          conversation.error = `会话绑定未保存：${error.message} 请刷新后确认；本次尚未发送生成请求。`;
          throw error;
        }
      }
      if (state.testController.signal.aborted) throw uiError('请求已取消，会话绑定已保留。', 'request_cancelled');
      // This is the only generation request in the application. It is called
      // exclusively by the explicit, type=button send-test click handler.
      const result = await api(botPath(bot.id, '/test'), { method: 'POST', body: { input }, conversationId: dotBound ? undefined : conversation.id, timeout: 0, signal: state.testController.signal });
      const normalized = normalizeTestResult(result, dotBound ? null : conversation.data);
      if (normalized.state !== 'error' && !dotBound) {
        conversation.data.threadId = normalized.threadId;
        conversation.data.status = 'idle';
      }
      state.tests.set(bot.id, normalized);
      notice(normalized.state === 'error' ? normalized.error : normalized.title, normalized.state);
    } catch (error) {
      const cancelled = error.code === 'request_cancelled';
      state.tests.set(bot.id, { state: cancelled ? 'warning' : 'error', title: cancelled ? '请求已取消' : '测试未通过', error: error.message });
      notice(error.message, cancelled ? 'warning' : 'error');
    } finally {
      state.testController = null;
      state.busy = false;
      $('send-test').textContent = '发送测试消息 ↗';
      renderTest(); updateActions();
    }
  }

  async function setDefaultBot() {
    const bot = selectedBot();
    if (state.busy || state.dirty || !bot || bot.id === state.defaultBotId) return;
    const confirmed = await confirmAction({ title: '切换默认 Bot？', message: `未携带 x-dot2api-bot 请求头的调用将路由到「${bot.name}」。现有 Bot 配置保持不变。`, label: '设为默认' });
    if (!confirmed) return;
    state.busy = true; updateActions();
    try {
      const result = await api(botPath(bot.id, '/default'), { method: 'POST' });
      if (!text(result?.defaultBotId)) throw uiError('服务端未返回默认 Bot ID，请刷新确认。', 'invalid_response');
      state.defaultBotId = text(result.defaultBotId);
      renderSummary(); renderBotList();
      notice('默认路由已更新。');
    } catch (error) { notice(error.message, 'error'); }
    finally { state.busy = false; updateActions(); }
  }

  async function deleteBot() {
    const bot = selectedBot();
    if (state.busy || !bot || bot.id === state.defaultBotId) return;
    const confirmed = await confirmAction({ title: `删除「${bot.name}」？`, message: '此操作将删除 Bot 配置及其保存的凭据。使用该 Bot ID 的调用将失效；其他 Bot 与后台服务保持不变。此操作不可撤销。', label: '确认删除' });
    if (!confirmed) return;
    state.busy = true; updateActions();
    try {
      await api(botPath(bot.id), { method: 'DELETE' });
      state.bots = state.bots.filter((item) => item.id !== bot.id);
      state.models.delete(bot.id); state.checks.delete(bot.id); state.tests.delete(bot.id);
      state.selectedId = state.bots.find((item) => item.id === state.defaultBotId)?.id || state.bots[0]?.id || null;
      fillEditor();
      notice('Bot 已删除；后台服务继续运行。');
    } catch (error) { notice(error.message, 'error'); }
    finally { state.busy = false; updateActions(); }
  }

  async function copyText(id) {
    if (!['api-base-url', 'bot-header', 'command-start', 'command-status', 'command-stop', 'oauth-url'].includes(id)) return;
    const value = $(id).textContent;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else {
        const input = document.createElement('textarea');
        input.value = value;
        input.className = 'sr-only';
        document.body.append(input);
        const previousFocus = document.activeElement;
        input.select();
        const copied = document.execCommand('copy');
        input.remove();
        previousFocus?.focus();
        if (!copied) throw uiError('剪贴板未写入。');
      }
      notice('已复制。命令仅复制到剪贴板，未执行。');
    } catch { notice('剪贴板写入失败，请选择文字手动复制。', 'warning'); }
  }

  $('bot-model').addEventListener('click', () => { if ($('model-options').hidden) renderModelOptions(''); });
  $('model-toggle').addEventListener('click', () => {
    if ($('model-options').hidden) renderModelOptions('');
    else closeModelOptions();
    $('bot-model').focus();
  });
  $('model-options').addEventListener('mousedown', (event) => {
    if (event.target.closest('[role="option"]')) event.preventDefault();
  });
  $('model-options').addEventListener('click', (event) => {
    const option = event.target.closest('[role="option"]');
    if (option && !state.busy) chooseModel(option);
  });
  $('model-picker').addEventListener('focusout', (event) => {
    if (!$('model-picker').contains(event.relatedTarget)) closeModelOptions();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!$('model-picker').contains(event.target)) closeModelOptions();
  });
  $('bot-model').addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    const list = $('model-options');
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) renderModelOptions('');
      const options = [...list.querySelectorAll('[role="option"]')];
      if (!options.length) return;
      activeModelIndex = event.key === 'ArrowDown' ? (activeModelIndex + 1) % options.length : (activeModelIndex <= 0 ? options.length - 1 : activeModelIndex - 1);
      options.forEach((option, index) => {
        option.classList.toggle('is-active', index === activeModelIndex);
        option.setAttribute('aria-selected', String(index === activeModelIndex));
      });
      const active = options[activeModelIndex];
      $('bot-model').setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && !list.hidden) {
      event.preventDefault();
      const option = list.querySelectorAll('[role="option"]')[activeModelIndex];
      if (option) chooseModel(option);
      else closeModelOptions();
    } else if (event.key === 'Escape' || event.key === 'Tab') closeModelOptions();
  });
  $('bot-form').addEventListener('submit', (event) => { event.preventDefault(); saveBot(); });
  $('bot-form').addEventListener('input', (event) => {
    if (event.target.id === 'credential-file' || event.target.id === 'oauth-popup') return;
    if (event.target.id === 'credential-input') $('credential-file-status').textContent = event.target.value ? '凭据已输入，内容已隐藏 · 待保存' : '未选择文件 · 最大 1 MB';
    if (event.target.id === 'bot-model') renderModelOptions(event.target.value);
    setDirty();
  });
  $('bot-form').addEventListener('change', (event) => {
    if (event.target.id === 'oauth-popup') { localStorage.setItem(OAUTH_POPUP_KEY, event.target.checked ? 'on' : 'off'); return; }
    if (event.target.name === 'mode') { clearCredential(); renderMode(); }
    if (event.target.id !== 'credential-file') setDirty();
  });
  $('credential-file').addEventListener('change', readCredentialFile);
  $('clear-credential').addEventListener('click', () => clearCredential({ announce: true }));
  $('save-check').addEventListener('click', () => saveBot({ check: true }));
  $('refresh-all').addEventListener('click', () => refresh());
  $('new-bot').addEventListener('click', newBot);
  $('bot-search').addEventListener('input', renderBotList);
  $('load-models').addEventListener('click', fetchModels);
  $('oauth-login').addEventListener('click', startOAuthLogin);
  $('oauth-popup').checked = localStorage.getItem(OAUTH_POPUP_KEY) !== 'off';
  $('oauth-cancel').addEventListener('click', cancelOAuthLogin);
  $('check-connection').addEventListener('click', checkConnection);
  $('send-test').addEventListener('click', sendTest);
  $('cancel-test').addEventListener('click', () => { state.testController?.abort(); updateActions(); });
  $('model-consistency-toggle').addEventListener('click', toggleConsistency);
  $('set-default').addEventListener('click', setDefaultBot);
  $('delete-bot').addEventListener('click', deleteBot);
  $('reset-form').addEventListener('click', async () => { if (!state.busy && await allowDiscard()) fillEditor(); });
  document.querySelectorAll('[data-copy]').forEach((button) => button.addEventListener('click', () => copyText(button.dataset.copy)));
  window.addEventListener('pagehide', () => {
    state.testController?.abort(); clearCredential(); state.oauthWindow?.close();
    if (state.oauthSessionId) {
      try { void fetch(`/api/oauth/${encodeURIComponent(state.oauthSessionId)}`, { method: 'DELETE', headers: { 'X-CSRF-Token': csrfToken() }, credentials: 'same-origin', mode: 'same-origin', keepalive: true }); } catch {}
    }
  });
  window.addEventListener('beforeunload', (event) => { if (state.dirty) { event.preventDefault(); event.returnValue = ''; } });

  fillEditor();
  refresh({ initial: true });
})();
