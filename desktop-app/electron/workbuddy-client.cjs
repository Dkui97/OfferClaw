'use strict';

// WorkBuddy 本机登录态接入（只读当前系统用户的桌面端登录文件；凭据只在主进程内存中使用）。
// 依据 WORKBUDDY-INTEGRATION.md：不做 OAuth，直接读 *.info 取 accessToken；
// 对话接口强制 stream:true 并在本地聚合成标准 chat.completion；
// token / refreshToken 绝不下发渲染层，preload 只暴露受限 IPC。
//
// 非官方用法：客户端升级可能导致路径/字段/接口变化，手动 OpenAI 兼容 provider 必须保留作回退。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BACKEND = process.env.WB_BACKEND || 'https://www.workbuddy.cn';
const REFRESH_MARGIN_MS = 60_000;
const TIMEOUT_MS = 90_000;
const MODELS_TIMEOUT_MS = 8_000;
const NON_CHAT_TAGS = new Set(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video']);
/** 仅在模型列表接口失败时展示的兜底 id；不据此断言模型一定可用 */
const FALLBACK_MODELS = ['auto', 'deepseek-v4-flash', 'deepseek-v4-pro', 'glm-5.2', 'kimi-k2.7'];

function wbError(code, message, status) {
  const err = new Error(message);
  err.code = code;
  if (status) err.status = status;
  return err;
}

function authDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  }
  const dataHome = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(dataHome, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

/**
 * BossClaw 自有的 WorkBuddy 登录目录（通过官方外链授权流程登录后保存的会话）。
 * 新版 WorkBuddy 桌面端（5.13+）把登录态加密存到 `~/.workbuddy/auth`，外部无法读取，
 * 因此改为在 BossClaw 内用官方授权流程（与 WorkBuddy 自带 CLI 的 /login 同一套接口）登录，
 * 会话保存在本目录，与桌面端的加密存储互不干扰。
 */
function ownAuthDir() {
  return path.join(os.homedir(), '.bossclaw', 'workbuddy-auth');
}

function listAuthFilesIn(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith('.info') && !n.toLowerCase().includes('.logout'))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

function listAuthFiles() {
  // 自有登录态优先参与择优；旧版 WorkBuddy 桌面端明文文件仍保持兼容
  return [...listAuthFilesIn(ownAuthDir()), ...listAuthFilesIn(authDir())];
}

function fileMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

/** 读取单份登录文件；缺明文 accessToken / 解析失败返回 null（供多文件择优时跳过坏文件，不抛错） */
function readSessionFile(filePath) {
  try {
    const session = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const auth = session && session.auth;
    // 必须是明文字符串（新版 WorkBuddy 加密字段是对象，避免把 [object Object] 当令牌）
    if (!auth || typeof auth.accessToken !== 'string' || !auth.accessToken) return null;
    return { filePath, session, auth, account: (session && session.account) || {} };
  } catch {
    return null;
  }
}

/**
 * 选取当前有效的登录文件（多份并存时择优，不再按文件名取第一个）。
 *
 * 背景：桌面端每次重新登录会新写一份 `workbuddy-desktop.info`，但旧会话的带时间戳快照
 * （`workbuddy-desktop.<ISO 时间>.<pid>.<uuid>.info`）仍留在 auth 目录里。旧实现
 * `readdirSync().sort()[0]` 按字母序恰好先命中这些旧快照（'.2…' < '.i…'），而服务端在重新登录
 * 时已吊销旧 token、本地 expiresAt 却仍显示"未过期"，于是无论怎么重登都稳定报
 * 「登录已失效（401）」。
 *
 * 现改为：全部解析 → 取 expiresAt 最新的一份（同分再看文件 mtime），坏文件直接跳过。
 */
function bestSessionFileIn(dir) {
  let best = '';
  let bestScore = -Infinity;
  for (const filePath of listAuthFilesIn(dir)) {
    const loaded = readSessionFile(filePath);
    if (!loaded) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(filePath).mtimeMs;
    } catch {
      /* 拿不到 mtime 时按 0 处理，仅影响同 expiresAt 时的排序 */
    }
    const score = (Number(loaded.auth.expiresAt || 0) || 0) * 1000 + mtime;
    if (score > bestScore) {
      best = filePath;
      bestScore = score;
    }
  }
  return best;
}

function findAuthFile() {
  // BossClaw 自有登录态（官方外链授权登录）优先；没有时再回退到旧版 WorkBuddy 桌面端明文文件
  return bestSessionFileIn(ownAuthDir()) || bestSessionFileIn(authDir());
}

function readSession() {
  const files = listAuthFiles();
  if (!files.length) throw wbError('WORKBUDDY_NOT_LOGGED_IN', '请先在「设置 → 大模型接入 → WorkBuddy 本机登录态」点击「登录 WorkBuddy 账号」完成授权');
  const filePath = findAuthFile();
  if (!filePath) throw wbError('WORKBUDDY_AUTH_INVALID', 'WorkBuddy 登录态无法解析或缺少访问令牌，请重新点击「登录 WorkBuddy 账号」');
  return readSessionFile(filePath);
}

function headers(auth, account, productName) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${auth.accessToken || ''}`,
    'X-User-Id': account.uid || '',
    'X-Enterprise-Id': account.enterpriseId || '',
    'X-Tenant-Id': account.enterpriseId || '',
    'X-Domain': auth.domain || 'www.codebuddy.cn',
    'User-Agent': `${productName}/1.0 (WorkBuddy Local)`,
  };
}

function describe(status, text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (status === 401) return 'WorkBuddy 登录已失效（401），请打开桌面端重新登录';
  if (status === 403) return `拒绝访问（403）：${raw}`;
  if (status === 429) return '请求过频或积分不足（429），请稍后再试';
  if (status === 400) return `请求参数或模型不可用（400）：${raw}`;
  return `接口返回 HTTP ${status} ${raw}`;
}

/** SSE 聚合：按 \n\n 分帧，处理跨 chunk 边界与 UTF-8 增量解码，只取 delta.content。 */
async function aggregate(res, fallbackModel) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let finishReason = null;
  let usage = null;
  let id = '';
  let created = 0;
  let model = fallbackModel;

  const handle = (block) => {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('');
    if (!data || data === '[DONE]') return;
    let chunk;
    try { chunk = JSON.parse(data); } catch { return; }
    const choice = chunk && chunk.choices && chunk.choices[0];
    id = id || chunk.id || '';
    created = created || chunk.created || 0;
    model = chunk.model || model;
    if (typeof (choice && choice.delta && choice.delta.content) === 'string') content += choice.delta.content;
    if (choice && choice.finish_reason) finishReason = choice.finish_reason;
    if (chunk.usage) usage = chunk.usage;
  };

  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) throw wbError('WORKBUDDY_SSE_UNSUPPORTED', '上游响应不支持流式读取');
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let i;
    while ((i = buffer.indexOf('\n\n')) !== -1) {
      handle(buffer.slice(0, i));
      buffer = buffer.slice(i + 2);
    }
  }
  if (buffer.trim()) handle(buffer);

  if (!content.trim()) throw wbError('WORKBUDDY_EMPTY_CONTENT', '模型没有返回内容（可能是模型不可用或积分不足）');
  return {
    id: id || `workbuddy-${Date.now()}`,
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model,
    usage: usage || null,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason || 'stop' }],
  };
}

function mapModels(models) {
  return models
    .filter((m) => m && typeof m.id === 'string' && m.id)
    .filter((m) => !(m.tags || []).some((tag) => NON_CHAT_TAGS.has(String(tag))))
    .map((m) => {
      const credits = String(m.credits || '');
      const matched = credits.match(/x\s*([0-9.]+)/i);
      return {
        id: m.id,
        name: m.name || m.id,
        credits: matched ? `x${matched[1]}` : credits,
        badges: (m.tags || [])
          .filter((tag) => String(tag).startsWith('badge:'))
          .map((tag) => {
            const parts = String(tag).split(':');
            return { text: parts[1] || '', color: parts[2] || '#22c55e' };
          })
          .filter((b) => b.text),
        description: m.descriptionZh || m.descriptionEn || '',
        context: Number(m.maxInputTokens || (m.contextWindow && m.contextWindow.defaultLength) || 0),
        default: Boolean(m.isDefault),
      };
    });
}

function createWorkBuddyClient({ fetchImpl, authFetchImpl, productName = 'BossClaw' } = {}) {
  const http = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args);
  // 登录/刷新这类 auth 路由不能走 Electron net.fetch（Chromium 网络栈会附带 Sec-Fetch-* 等浏览器请求头，
  // 服务端会以「login auth route must be requested via top-level navigation」拒绝）；用 Node fetch 裸请求即可。
  const authHttp = typeof authFetchImpl === 'function' ? authFetchImpl : (...args) => globalThis.fetch(...args);
  let modelsCache = { at: 0, list: [] };
  let refreshInFlight = null;
  let loginInFlight = null;

  async function refresh(loaded) {
    if (!loaded.auth.refreshToken) {
      throw wbError('WORKBUDDY_REFRESH_UNAVAILABLE', '登录已过期且无刷新令牌，请重新登录 WorkBuddy 账号');
    }
    // 单飞：避免并发调用同时刷新、互相顶掉 refreshToken
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const h = headers(loaded.auth, loaded.account, productName);
      h['X-Refresh-Token'] = loaded.auth.refreshToken;
      h['X-Auth-Refresh-Source'] = 'plugin';
      const res = await authHttp(`${BACKEND}/v2/plugin/auth/token/refresh`, {
        method: 'POST',
        headers: h,
        body: '{}',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const payload = await res.json().catch(() => ({}));
      const data = payload && payload.data;
      if (!res.ok || Number(payload && payload.code) !== 0 || !data || !data.accessToken) {
        throw wbError(
          'WORKBUDDY_REFRESH_FAILED',
          `刷新登录态失败：${(payload && payload.msg) || `HTTP ${res.status}`}`,
          res.status,
        );
      }
      const nextAuth = {
        ...data,
        domain: data.domain || loaded.auth.domain,
        lastRefreshTime: Date.now(),
      };
      if (!nextAuth.expiresAt && nextAuth.expiresIn) {
        nextAuth.expiresAt = Date.now() + Number(nextAuth.expiresIn) * 1000;
      }
      try {
        const tmp = `${loaded.filePath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...loaded.session, auth: nextAuth }, null, 2), 'utf8');
        fs.renameSync(tmp, loaded.filePath);
      } catch {
        // 回写失败只影响下次刷新，不影响本次请求（桌面端也会自行刷新）
      }
      return { ...loaded, auth: nextAuth };
    })();
    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  }

  async function getSession() {
    const loaded = readSession();
    const expiresAt = Number(loaded.auth.expiresAt || 0);
    if (expiresAt && Date.now() >= expiresAt - REFRESH_MARGIN_MS) return refresh(loaded);
    return loaded;
  }

  /**
   * 官方外链授权登录（与 WorkBuddy 自带 CLI 的 /login 同一套接口）：
   *   1. POST /v2/plugin/auth/state?platform=workbuddy 取 state + authUrl；
   *   2. 打开系统浏览器完成登录；
   *   3. 轮询 GET /v2/plugin/auth/token?state=... （code 11217 = 登录中）；
   *   4. 轮询 GET /v2/plugin/login/account?state=... （code 12151 = 绑定中）取账号；
   *   5. 会话保存到 BossClaw 自有目录，后续对话/刷新走既有链路。
   * 不依赖 WorkBuddy 桌面端 5.13+ 的加密登录文件。
   */
  async function login(opts = {}) {
    if (loginInFlight) return loginInFlight;
    loginInFlight = (async () => {
      const openExternal = typeof opts.openExternal === 'function' ? opts.openExternal : null;
      const timeoutMs = Math.max(30_000, Number(opts.timeoutMs) || 300_000);
      const domain = String(opts.domain || 'www.workbuddy.cn');
      const baseHeaders = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Domain': domain,
        'User-Agent': `${productName}/1.0 (WorkBuddy Local)`,
      };
      const anonHeaders = {
        ...baseHeaders,
        'X-No-Authorization': 'true',
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'X-No-Department-Info': 'true',
        'X-No-Tenant-Id': 'true',
      };
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      const stateRes = await authHttp(`${BACKEND}/v2/plugin/auth/state?platform=workbuddy`, {
        method: 'POST',
        headers: anonHeaders,
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      });
      const statePayload = await stateRes.json().catch(() => ({}));
      const stateData = statePayload && statePayload.data;
      if (!stateRes.ok || Number(statePayload && statePayload.code) !== 0 || !stateData || !stateData.state || !stateData.authUrl) {
        throw wbError(
          'WORKBUDDY_LOGIN_START_FAILED',
          `获取登录链接失败：${(statePayload && statePayload.msg) || `HTTP ${stateRes.status}`}`,
        );
      }
      const state = String(stateData.state);
      let authUrl = String(stateData.authUrl);
      try {
        const u = new URL(authUrl);
        if (!u.searchParams.has('version')) u.searchParams.set('version', '1.0.0');
        authUrl = u.toString();
      } catch { /* 保底使用原始链接 */ }
      if (openExternal) {
        let opened;
        try {
          opened = await openExternal(authUrl);
        } catch (e) {
          throw wbError('WORKBUDDY_LOGIN_OPEN_FAILED', `无法打开浏览器完成登录（${(e && e.message) || e}），请重试`);
        }
        if (opened === false) {
          throw wbError('WORKBUDDY_LOGIN_OPEN_FAILED', `无法打开浏览器完成登录，请手动访问：${authUrl}`);
        }
      }

      const deadline = Date.now() + timeoutMs;
      let authData = null;
      let lastLoginMsg = '';
      while (Date.now() < deadline) {
        await sleep(1000);
        let res;
        let payload;
        try {
          res = await authHttp(`${BACKEND}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
            method: 'GET',
            headers: anonHeaders,
            signal: AbortSignal.timeout(15_000),
          });
          payload = await res.json().catch(() => ({}));
        } catch (e) {
          lastLoginMsg = (e && e.message) || '网络异常';
          continue;
        }
        const code = Number(payload && payload.code);
        const data = payload && payload.data;
        if (res.ok && code === 0 && data && typeof data.accessToken === 'string' && data.accessToken) {
          authData = data;
          break;
        }
        if (code === 11217) continue; // 登录中
        lastLoginMsg = (payload && payload.msg) || `HTTP ${res.status}`;
        if (code && code !== 0) {
          throw wbError('WORKBUDDY_LOGIN_FAILED', `WorkBuddy 登录失败：${lastLoginMsg}`);
        }
      }
      if (!authData) {
        throw wbError('WORKBUDDY_LOGIN_TIMEOUT', lastLoginMsg ? `等待 WorkBuddy 登录超时（${lastLoginMsg}），请重试` : '等待 WorkBuddy 登录超时，请重试');
      }

      const now = Date.now();
      const auth = {
        ...authData,
        domain: authData.domain || domain,
        lastRefreshTime: now,
      };
      if (!auth.expiresAt && auth.expiresIn) auth.expiresAt = now + Number(auth.expiresIn) * 1000;
      if (!auth.refreshExpiresAt && auth.refreshExpiresIn) auth.refreshExpiresAt = now + Number(auth.refreshExpiresIn) * 1000;

      const authedHeaders = {
        ...baseHeaders,
        Authorization: `Bearer ${auth.accessToken}`,
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'X-No-Department-Info': 'true',
        'X-No-Tenant-Id': 'true',
      };
      let account = null;
      while (Date.now() < deadline) {
        let res;
        let payload;
        try {
          res = await authHttp(`${BACKEND}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
            method: 'GET',
            headers: authedHeaders,
            signal: AbortSignal.timeout(15_000),
          });
          payload = await res.json().catch(() => ({}));
        } catch {
          await sleep(1000);
          continue;
        }
        const code = Number(payload && payload.code);
        const data = payload && payload.data;
        if (res.ok && code === 0 && data && typeof data === 'object') {
          account = data;
          break;
        }
        if (code === 12151) { // 账号绑定中
          await sleep(1000);
          continue;
        }
        // 回退：直接查询当前账号
        try {
          const r2 = await authHttp(`${BACKEND}/v2/plugin/account`, {
            method: 'GET',
            headers: authedHeaders,
            signal: AbortSignal.timeout(15_000),
          });
          const p2 = await r2.json().catch(() => ({}));
          if (r2.ok && Number(p2 && p2.code) === 0 && p2.data) {
            account = p2.data;
            break;
          }
        } catch { /* 走下方错误提示 */ }
        throw wbError(
          'WORKBUDDY_LOGIN_ACCOUNT_FAILED',
          `获取 WorkBuddy 账号信息失败：${(payload && payload.msg) || `HTTP ${res.status}`}`,
        );
      }
      if (!account) {
        throw wbError('WORKBUDDY_LOGIN_ACCOUNT_FAILED', '获取 WorkBuddy 账号信息超时，请重试');
      }
      if (account.avatarUrl === undefined && account.avatar_url) account.avatarUrl = account.avatar_url;

      let allAccounts = [account];
      let accounts = [account];
      try {
        const r = await authHttp(`${BACKEND}/v2/plugin/accounts`, {
          method: 'GET',
          headers: { ...baseHeaders, Authorization: `Bearer ${auth.accessToken}`, 'X-User-Id': account.uid || '' },
          signal: AbortSignal.timeout(15_000),
        });
        const p = await r.json().catch(() => ({}));
        const list = p && p.data && Array.isArray(p.data.accounts) ? p.data.accounts : null;
        if (r.ok && Number(p && p.code) === 0 && list && list.length) {
          allAccounts = list;
          accounts = list.filter((a) => a && a.pluginEnabled !== false);
          if (!accounts.length) accounts = list;
        }
      } catch { /* 账号列表失败不影响登录 */ }

      const session = { account, accounts, allAccounts, auth };
      const filePath = path.join(ownAuthDir(), 'workbuddy-desktop.info');
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, filePath);
      } catch (e) {
        throw wbError('WORKBUDDY_LOGIN_SAVE_FAILED', `保存 WorkBuddy 登录态失败：${(e && e.message) || e}`);
      }
      modelsCache = { at: 0, list: [] };
      return {
        ok: true,
        loggedIn: true,
        nickname: account.nickname || '',
        uid: account.uid || '',
        expiresAt: Number(auth.expiresAt || 0) || undefined,
      };
    })();
    try {
      return await loginInFlight;
    } catch (err) {
      return {
        ok: false,
        loggedIn: false,
        code: (err && err.code) || 'WORKBUDDY_LOGIN_FAILED',
        error: (err && err.message) || String(err),
      };
    } finally {
      loginInFlight = null;
    }
  }

  /** 只返回非敏感状态给渲染层；nickname/uid 用于「已登录账号」展示。 */
  function status() {
    try {
      const loaded = readSession();
      const account = loaded.account || {};
      return {
        ok: true,
        loggedIn: true,
        nickname: account.nickname || '',
        uid: account.uid || '',
        expiresAt: Number(loaded.auth.expiresAt || 0) || undefined,
      };
    } catch (err) {
      return { ok: false, loggedIn: false, code: err.code, message: err.message };
    }
  }

  async function chat(messages, opts = {}) {
    const model = opts.model || 'auto';
    const effort = ['low', 'medium', 'high'].includes(opts.effort) ? opts.effort : 'medium';
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || TIMEOUT_MS);
    // 连接自检不带 reasoning_effort，避免把「网关不认参」误判成「连不上」
    const useEffortByDefault = opts.test !== true;

    const send = async (useEffort, loadedOverride) => {
      const loaded = loadedOverride || (await getSession());
      const body = {
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
      };
      if (useEffort && useEffortByDefault) body.reasoning_effort = effort;
      const res = await http(`${BACKEND}/v2/chat/completions`, {
        method: 'POST',
        headers: headers(loaded.auth, loaded.account, productName),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw wbError('WORKBUDDY_HTTP', describe(res.status, await res.text().catch(() => '')), res.status);
      // HTTP 200 但业务 code !== 0 时同样按失败处理（取 msg），避免误报连接成功。
      // 对话接口只返回 SSE；非 event-stream 响应直接解析为错误 JSON。
      const contentType = res.headers && res.headers.get ? String(res.headers.get('content-type') || '') : '';
      if (contentType && !/event-stream/i.test(contentType)) {
        const raw = await res.text().catch(() => '');
        let msg = String(raw).replace(/\s+/g, ' ').trim().slice(0, 160);
        try {
          const payload = JSON.parse(raw);
          if (payload && Number(payload.code) !== 0) msg = String(payload.msg || msg);
        } catch { /* 非 JSON 响应直接透出原文片段 */ }
        throw wbError('WORKBUDDY_API_ERROR', `WorkBuddy 接口返回异常：${msg}`);
      }
      return aggregate(res, model);
    };

    try {
      return await send(true);
    } catch (err) {
      const statusCode = Number(err && err.status) || 0;
      // 401：服务端已吊销该 token（桌面端重新登录 / 会话被顶掉）。本地 expiresAt 未必过期，
      // 光看时间判断不出来 → 必须显式刷新一次再重试，而不是直接让用户「去桌面端重新登录」。
      if (statusCode === 401) {
        try {
          const refreshed = await refresh(readSession());
          return await send(true, refreshed);
        } catch (refreshErr) {
          // 刷新也失败（无 refreshToken / 已被吊销）→ 抛出带原因的可读提示
          throw wbError(
            'WORKBUDDY_RELOGIN_REQUIRED',
            `WorkBuddy 登录已失效，且自动刷新失败（${(refreshErr && refreshErr.message) || '未知原因'}）。请在「设置 → 大模型接入 → WorkBuddy 本机登录态」重新点击「登录 WorkBuddy 账号」后再试`,
            401,
          );
        }
      }
      const is4xx = (statusCode >= 400 && statusCode < 500) || /4\d\d/.test(String((err && err.message) || err));
      if (!is4xx || !useEffortByDefault) throw err;
      // 老网关不认识 reasoning_effort：去掉该参数重试一次
      return send(false);
    }
  }

  async function listModels(opts = {}) {
    try {
      if (!opts.force && modelsCache.list.length && Date.now() - modelsCache.at < 300_000) {
        return { ok: true, models: modelsCache.list };
      }
      const loaded = await getSession();
      const res = await http(`${BACKEND}/v2/enterprises/personal/models`, {
        headers: headers(loaded.auth, loaded.account, productName),
        signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || Number(payload && payload.code) !== 0) {
        throw wbError(
          'WORKBUDDY_MODELS_FAILED',
          `获取模型列表失败：${(payload && payload.msg) || `HTTP ${res.status}`}`,
          res.status,
        );
      }
      const list = mapModels((payload.data && payload.data.models) || []);
      if (!list.length) throw wbError('WORKBUDDY_MODELS_EMPTY', '接口没有返回可用模型');
      modelsCache = { at: Date.now(), list };
      return { ok: true, models: list };
    } catch (err) {
      return {
        ok: false,
        code: err.code,
        error: err.message,
        fallbackModels: FALLBACK_MODELS,
      };
    }
  }

  return { status, login, chat, listModels };
}

module.exports = { createWorkBuddyClient, findAuthFile, authDir, ownAuthDir };
