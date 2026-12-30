// electron/updater.cjs —— 应用内自动更新（下载安装包 → 校验 → 按系统安装 → 自动重启）
//
// 目标体验（类微信更新）：检查到新版本后先询问用户，确认后由应用自己下载并完成安装，
// 界面上不出现「前往下载」按钮，也不把用户跳到浏览器打开 GitHub。
//
// 各系统落地方式：
//   · Windows：下载 NSIS 安装包，静默执行 `OfferClaw-x.x.x-x64.exe /S --updated --force-run`；
//              安装器会等本应用退出（/S 下自动放行）并在安装结束后自动拉起新版本；
//              便携版（PORTABLE_EXECUTABLE_FILE）走隐藏 PowerShell 助手：等进程退出后替换原文件并重启。
//   · macOS：下载 .dmg 并调用系统打开（挂载后由用户拖入「应用程序」；未签名无法静默替换自身）。
//   · Linux：AppImage 由隐藏 sh 助手在退出后替换原文件并重启；.deb 交给系统安装器打开。
//
// 安全约束：
//   · 下载地址仅允许本仓库 GitHub Releases（github.com/{repo}/releases/download/...）及其官方重定向域名；
//   · 文件名白名单 + 扩展名校验 + 路径必须落在 <userData>/updates/ 内，防路径穿越；
//   · 校验字节数与 SHA-256（GitHub asset digest），避免半包 / 错包被执行；
//   · 安装包体积上限 600MB，下载带空闲超时，可取消。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app, shell } = require('electron');

const RELEASES_REPO = 'Dkui97/OfferClaw';
const UPDATE_DIR_NAME = 'updates';
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const ALLOWED_EXT = {
  win32: ['.exe'],
  darwin: ['.dmg', '.zip'],
  linux: ['.appimage', '.deb'],
};
const ASSET_NAME_RE = /^OfferClaw-\d+\.\d+\.\d+-[A-Za-z0-9._-]+$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

/** 当前进行中的下载（同一时间只允许一个） */
let activeDownload = null;

function updatesRoot() {
  return path.join(app.getPath('userData'), UPDATE_DIR_NAME);
}

function assertInsideUpdates(target) {
  const root = path.resolve(updatesRoot());
  const resolved = path.resolve(String(target || ''));
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('非法的安装包路径');
  }
  return resolved;
}

function assertValidVersion(version) {
  const v = String(version || '').trim();
  if (!VERSION_RE.test(v)) throw new Error('版本号格式不正确');
  return v;
}

function assertValidAssetName(name, platform = process.platform) {
  const n = String(name || '');
  if (!n || n.includes('/') || n.includes('\\') || n.includes('..') || n.length > 160 || !ASSET_NAME_RE.test(n)) {
    throw new Error('安装包文件名不合法');
  }
  const allowed = ALLOWED_EXT[platform] || [];
  const lower = n.toLowerCase();
  if (!allowed.some((ext) => lower.endsWith(ext))) {
    throw new Error('安装包类型与当前系统不匹配');
  }
  return n;
}

/** 下载入口地址白名单：只认本仓库 Releases 下载地址 */
function validateDownloadUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { throw new Error('安装包地址不合法'); }
  if (u.protocol !== 'https:') throw new Error('安装包地址必须为 https');
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) throw new Error(`拒绝从非官方地址下载：${host}`);
  if (host === 'github.com') {
    const prefix = `/${RELEASES_REPO}/releases/download/`;
    if (!u.pathname.startsWith(prefix)) throw new Error('安装包地址不属于 OfferClaw 发布页');
  }
  return u.toString();
}

/** 重定向地址校验（GitHub Releases 会 302 到 objects.githubusercontent.com 等官方域名） */
function validateRedirectUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { throw new Error('下载重定向地址不合法'); }
  if (u.protocol !== 'https:') throw new Error('下载重定向地址必须为 https');
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host) && !host.endsWith('.githubusercontent.com')) {
    throw new Error(`拒绝重定向到未知地址：${host}`);
  }
  return u.toString();
}

function emitProgress(onProgress, payload) {
  try {
    if (typeof onProgress === 'function') onProgress(payload);
  } catch {
    /* 窗口已关闭等：忽略进度推送失败 */
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (d) => hash.update(d));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * 流式下载（跟随重定向）→ 写入 dest（调用方传 .part）。
 * 进度节流 200ms；state.abort 供取消；失败统一清理流与请求。
 */
function downloadFile(url, dest, state, onProgress, expectedSize = 0) {
  return new Promise((resolve, reject) => {
    let currentReq = null;
    let outStream = null;
    let settled = false;

    const cleanup = () => {
      try { if (outStream) outStream.destroy(); } catch { /* ignore */ }
      try { if (currentReq) currentReq.destroy(); } catch { /* ignore */ }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const succeed = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    state.abort = () => fail(new Error('已取消'));

    const go = (targetUrl, redirects) => {
      if (settled) return;
      if (state.aborted) { fail(new Error('已取消')); return; }
      if (redirects > 5) { fail(new Error('下载重定向次数过多')); return; }
      let parsed;
      try { parsed = new URL(targetUrl); } catch { fail(new Error('下载地址不合法')); return; }
      let req;
      try {
        req = https.get(parsed, {
          headers: {
            'User-Agent': 'OfferClaw-Updater',
            Accept: 'application/octet-stream, */*',
            'Accept-Encoding': 'identity',
          },
        }, (res) => {
          const code = Number(res.statusCode || 0);
          if (code >= 300 && code < 400 && res.headers.location) {
            res.resume();
            let next;
            try { next = validateRedirectUrl(new URL(res.headers.location, targetUrl).toString()); }
            catch (e) { fail(e); return; }
            go(next, redirects + 1);
            return;
          }
          if (code !== 200) {
            res.resume();
            fail(new Error(`下载失败：HTTP ${code}`));
            return;
          }
          const headerTotal = Number(res.headers['content-length'] || 0);
          const total = Math.max(0, headerTotal || Number(expectedSize) || 0);
          if (total > MAX_DOWNLOAD_BYTES) {
            res.resume();
            fail(new Error('安装包体积超过上限'));
            return;
          }
          let received = 0;
          const out = fs.createWriteStream(dest);
          outStream = out;
          let lastEmit = 0;
          let lastBytes = 0;
          let lastTime = Date.now();
          res.on('data', (chunk) => {
            if (settled) return;
            received += chunk.length;
            if (received > MAX_DOWNLOAD_BYTES) {
              fail(new Error('安装包体积超过上限'));
              return;
            }
            const now = Date.now();
            if (now - lastEmit > 200) {
              const dt = Math.max(1, now - lastTime);
              const speed = Math.max(0, Math.round(((received - lastBytes) * 1000) / dt));
              lastEmit = now;
              lastBytes = received;
              lastTime = now;
              emitProgress(onProgress, {
                phase: 'downloading',
                received,
                total,
                percent: total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0,
                bytesPerSecond: speed,
              });
            }
          });
          res.on('error', (e) => fail(e));
          res.on('aborted', () => fail(new Error('下载连接中断')));
          out.on('error', (e) => fail(e));
          out.on('finish', () => {
            if (settled) return;
            if (total > 0 && received !== total) {
              fail(new Error(`下载不完整（${received}/${total} 字节）`));
              return;
            }
            emitProgress(onProgress, {
              phase: 'downloading',
              received,
              total: total || received,
              percent: 100,
              bytesPerSecond: 0,
            });
            succeed({ received, total: total || received });
          });
          res.pipe(out);
        });
      } catch (e) {
        fail(e);
        return;
      }
      currentReq = req;
      req.setTimeout(DOWNLOAD_IDLE_TIMEOUT_MS, () => {
        try { req.destroy(new Error('下载超时，请检查网络后重试')); } catch { /* ignore */ }
      });
      req.on('error', (e) => { if (!settled) fail(e); });
    };

    go(url, 0);
  });
}

function errorText(e) {
  return String((e && e.message) || e || '下载失败');
}

/**
 * 下载更新安装包。
 * @param payload {{ version: string, name: string, url: string, size?: number, sha256?: string }}
 * @param onProgress 进度回调：{ phase: 'downloading'|'verifying'|'done', received, total, percent, bytesPerSecond? }
 */
async function downloadUpdate(payload, onProgress) {
  try {
    if (activeDownload) return { ok: false, error: '已有更新正在下载，请稍候' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const version = assertValidVersion(p.version);
    const platform = process.platform;
    const name = assertValidAssetName(p.name, platform);
    const url = validateDownloadUrl(p.url);
    const expectedSize = Math.max(0, Number(p.size) || 0);
    const expectedSha = SHA256_RE.test(String(p.sha256 || '')) ? String(p.sha256).toLowerCase() : '';

    const root = updatesRoot();
    const versionDir = path.join(root, `v${version}`);
    const dest = assertInsideUpdates(path.join(versionDir, name));
    fs.mkdirSync(versionDir, { recursive: true });

    // 清理其它旧版本目录：只保留本次更新的安装包
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (path.resolve(full) === path.resolve(versionDir)) continue;
        try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* 可能被占用，忽略 */ }
      }
    } catch { /* 目录不可读等，不影响下载 */ }

    // 已有完整安装包（下载过但安装失败/被取消后重试）：校验通过则直接复用
    try {
      const st = fs.statSync(dest);
      if (st.isFile() && st.size > 0 && (!expectedSize || st.size === expectedSize)) {
        let reusable = !expectedSha;
        if (expectedSha) {
          emitProgress(onProgress, { phase: 'verifying', percent: 100, received: st.size, total: st.size });
          const got = (await sha256File(dest)).toLowerCase();
          reusable = got === expectedSha;
          if (!reusable) { try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ } }
        }
        if (reusable) {
          emitProgress(onProgress, { phase: 'done', percent: 100, received: st.size, total: st.size, filePath: dest, bytes: st.size, reused: true });
          return { ok: true, filePath: dest, bytes: st.size, version, name, sha256: expectedSha || undefined, reused: true };
        }
      } else {
        try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
      }
    } catch { /* 文件不存在：继续下载 */ }

    const partPath = `${dest}.part`;
    try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
    const state = { aborted: false, abort: null };
    activeDownload = state;
    emitProgress(onProgress, { phase: 'downloading', received: 0, total: expectedSize, percent: 0, bytesPerSecond: 0 });
    try {
      const dl = await downloadFile(url, partPath, state, onProgress, expectedSize);
      if (state.aborted) throw new Error('已取消');
      emitProgress(onProgress, { phase: 'verifying', percent: 100, received: dl.received, total: dl.total });
      if (expectedSha) {
        const got = (await sha256File(partPath)).toLowerCase();
        if (got !== expectedSha) throw new Error('安装包校验失败（SHA-256 不匹配），请重试');
      } else if (expectedSize > 0 && dl.received !== expectedSize) {
        throw new Error('安装包大小与发布信息不一致，请重试');
      }
      try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
      fs.renameSync(partPath, dest);
      emitProgress(onProgress, { phase: 'done', percent: 100, received: dl.received, total: dl.total, filePath: dest, bytes: dl.received });
      return { ok: true, filePath: dest, bytes: dl.received, version, name, sha256: expectedSha || undefined };
    } catch (e) {
      try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
      if (state.aborted || /已取消/.test(errorText(e))) {
        return { ok: false, canceled: true, error: '已取消更新' };
      }
      return { ok: false, error: errorText(e) };
    } finally {
      if (activeDownload === state) activeDownload = null;
    }
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}

function cancelDownload() {
  const state = activeDownload;
  if (!state) return { ok: true, canceled: false };
  state.aborted = true;
  try { if (typeof state.abort === 'function') state.abort(); } catch { /* ignore */ }
  return { ok: true, canceled: true };
}

/** 启动一个脱离父进程的子进程；resolve 仅表示 spawn 成功 */
function spawnDetached(command, args, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok, error) => {
      if (settled) return;
      settled = true;
      resolve({ ok, error });
    };
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, ...options });
    } catch (e) {
      done(false, e);
      return;
    }
    child.once('error', (e) => done(false, e));
    child.once('spawn', () => {
      try { child.unref(); } catch { /* ignore */ }
      done(true);
    });
  });
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function spawnPowerShellHidden(script) {
  const encoded = Buffer.from(String(script), 'utf16le').toString('base64');
  return spawnDetached('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', encoded,
  ]);
}

/**
 * 按系统安装更新。
 * @param payload {{ filePath: string }}
 * @returns {{ ok: boolean, willQuit?: boolean, mode?: string, message?: string, error?: string }}
 */
async function installUpdate(payload) {
  try {
    if (!app.isPackaged) {
      return { ok: false, error: '当前为开发模式，无法在应用内安装更新' };
    }
    const p = payload && typeof payload === 'object' ? payload : {};
    const filePath = assertInsideUpdates(p.filePath);
    let stat;
    try { stat = fs.statSync(filePath); } catch {
      return { ok: false, error: '安装包不存在或已被清理，请重新下载' };
    }
    if (!stat.isFile() || stat.size <= 0) {
      return { ok: false, error: '安装包文件损坏，请重新下载' };
    }
    const lower = path.basename(filePath).toLowerCase();
    const platform = process.platform;

    if (platform === 'win32') {
      if (!lower.endsWith('.exe')) return { ok: false, error: '安装包类型与当前系统不匹配' };
      const portableTarget = String(process.env.PORTABLE_EXECUTABLE_FILE || '');
      if (portableTarget && lower.endsWith('-portable.exe')) {
        // 便携版：原 exe 正被自身占用，等本进程退出后由隐藏 PowerShell 替换并重启
        const script = [
          `$parentPid = ${Number(process.pid)}`,
          `$newFile = ${psSingleQuote(filePath)}`,
          `$targetFile = ${psSingleQuote(portableTarget)}`,
          'for ($i = 0; $i -lt 300; $i++) { if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 100 }',
          'Start-Sleep -Milliseconds 300',
          '$copied = $false',
          'try { Copy-Item -LiteralPath $newFile -Destination $targetFile -Force -ErrorAction Stop; $copied = $true } catch {}',
          'if ($copied) { Start-Process -FilePath $targetFile } else { Start-Process -FilePath $newFile }',
        ].join('; ');
        const r = await spawnPowerShellHidden(script);
        if (!r.ok) return { ok: false, error: `无法启动更新助手：${errorText(r.error)}` };
        return { ok: true, willQuit: true, mode: 'portable-swap' };
      }
      // NSIS 安装版：/S 静默安装；--updated 让安装器等待应用退出；--force-run 安装完成后自动拉起新版本
      const r = await spawnDetached(filePath, ['/S', '--updated', '--force-run'], {
        cwd: path.dirname(filePath),
        windowsHide: true,
      });
      if (!r.ok) return { ok: false, error: `无法启动安装程序：${errorText(r.error)}` };
      return { ok: true, willQuit: true, mode: 'nsis-silent' };
    }

    if (platform === 'darwin') {
      if (!lower.endsWith('.dmg') && !lower.endsWith('.zip')) {
        return { ok: false, error: '安装包类型与当前系统不匹配' };
      }
      const openErr = await shell.openPath(filePath);
      if (openErr) return { ok: false, error: `无法打开安装包：${openErr}` };
      return {
        ok: true,
        willQuit: false,
        mode: lower.endsWith('.dmg') ? 'open-dmg' : 'open-zip',
        message: lower.endsWith('.dmg')
          ? '安装包已打开，请将 OfferClaw 拖入「应用程序」完成更新'
          : '安装包已打开，请按系统提示完成更新',
      };
    }

    if (platform === 'linux') {
      if (lower.endsWith('.deb')) {
        const openErr = await shell.openPath(filePath);
        if (openErr) return { ok: false, error: `无法打开安装包：${openErr}` };
        return { ok: true, willQuit: false, mode: 'open-deb', message: '安装包已打开，请按系统提示完成安装' };
      }
      if (lower.endsWith('.appimage')) {
        try { fs.chmodSync(filePath, 0o755); } catch { /* ignore */ }
        const appImageEnv = String(process.env.APPIMAGE || '');
        const target = appImageEnv && path.isAbsolute(appImageEnv) ? appImageEnv : '';
        const helper = [
          'pid="$1"; new="$2"; target="$3"',
          'i=0',
          'while [ "$i" -lt 300 ]; do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; i=$((i+1)); done',
          'sleep 0.3',
          'if [ -n "$target" ]; then',
          '  tmp="${target}.update.tmp"',
          '  if cp -f "$new" "$tmp" 2>/dev/null && chmod +x "$tmp" && mv -f "$tmp" "$target"; then run="$target"; else run="$new"; fi',
          'else',
          '  chmod +x "$new" 2>/dev/null',
          '  run="$new"',
          'fi',
          'if command -v setsid >/dev/null 2>&1; then setsid "$run" >/dev/null 2>&1 & else "$run" >/dev/null 2>&1 & fi',
        ].join('\n');
        const r = await spawnDetached('/bin/sh', ['-c', helper, 'sh', String(process.pid), filePath, target]);
        if (!r.ok) return { ok: false, error: `无法启动更新助手：${errorText(r.error)}` };
        return { ok: true, willQuit: true, mode: 'appimage-swap' };
      }
      return { ok: false, error: '安装包类型与当前系统不匹配' };
    }

    return { ok: false, error: '当前系统暂不支持应用内自动更新' };
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}

module.exports = {
  downloadUpdate,
  cancelDownload,
  installUpdate,
  // 供测试 / 诊断使用（不参与运行时主流程）
  validateDownloadUrl,
  validateRedirectUrl,
  assertValidAssetName,
};
