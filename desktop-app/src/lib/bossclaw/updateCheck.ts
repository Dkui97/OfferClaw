// lib/bossclaw/updateCheck.ts —— 版本更新检查 + 安装包选择（应用内自动更新第一步）
//
// 口径（类微信更新）：
//   · 进入应用时每天自动检查一次（同一自然日只联网一次，见 checkForUpdatesDaily）；
//   · 手动「检查更新」忽略 6 小时缓存强制联网；
//   · 发现新版本后只返回结果（含与当前系统匹配的安装包信息），由 useUpdateStore 询问用户，
//     用户确认后经主进程 `jc:app-update-download` / `jc:app-update-install` 完成下载、校验、安装与重启；
//   · 界面上不再给出「前往下载」按钮，也不把用户跳到浏览器打开 GitHub。
//
// 网络通道：走主进程 `jc:fetch-url`（electronApi.fetchUrl），不直连 —— 渲染层直连会被 CORS 拦，
// 且主进程侧已有出站白名单、超时与 32MB 响应上限。

import { electronApi } from '@/lib/electronApi';

const REPO = 'Dkui97/OfferClaw';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const CACHE_KEY = 'bossclaw-update-check';
/** 同一会话内 6 小时内不重复打 GitHub API（未认证限流 60 次/小时，够用但没必要浪费） */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** 每日自动检查的「已检查日」标记（本地自然日，YYYY-MM-DD） */
const AUTO_CHECK_DAY_KEY = 'bossclaw-update-auto-check-day';

export interface UpdateAsset {
  name: string;
  url: string;
  size?: number;
  sha256?: string;
}

/** GitHub Releases API 的 asset 原始字段（仅列出用得到的） */
export interface UpdateAssetCandidate {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  current: string;
  latest?: string;
  hasUpdate?: boolean;
  /** 对应 release 的网页地址（仅保留作诊断字段，界面不再展示 / 打开） */
  url?: string;
  /** 与当前系统 / 架构匹配的安装包；找不到时为 undefined（界面提示暂无适配安装包） */
  asset?: UpdateAsset;
  publishedAt?: string;
  checkedAt?: number;
  error?: string;
}

/** 取三段版本号；解析不出返回空数组（**宁可不判更新，也不误报**） */
export function parseVersion(input: string): number[] {
  const m = String(input || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return [];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** latest 是否严格新于 current（相等 / 解析失败 / 降级一律 false） */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (a.length !== 3 || b.length !== 3) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** 字节数 → 可读体积（用于安装包大小 / 下载进度；最大到 GB） */
export function formatBytes(bytes: number): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = n;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const text = idx === 0 || value >= 100 ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${units[idx]}`;
}

function archTokens(platform: string, arch: string): string[] {
  const a = String(arch || '').toLowerCase();
  if (!a || a === 'unknown') return [];
  if (a === 'x64' || a === 'x86_64' || a === 'amd64') {
    return platform === 'linux' ? ['x86_64', 'amd64', 'x64'] : ['x64'];
  }
  if (a === 'arm64' || a === 'aarch64') return platform === 'linux' ? ['arm64', 'aarch64'] : ['arm64'];
  if (a === 'ia32' || a === 'x86') return ['ia32', 'x86'];
  return [a];
}

function hasArchToken(name: string, tokens: string[]): boolean {
  if (!tokens.length) return true;
  const lower = name.toLowerCase();
  return tokens.some((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[-_.])${escaped}([-_.]|$)`, 'i').test(lower);
  });
}

export interface SelectAssetOptions {
  /** 当前是否运行便携版（Windows 选 -portable.exe，否则选 NSIS 安装包） */
  portable?: boolean;
  /** 目标版本号；给出时只接受文件名以 OfferClaw-<version>- 开头的 asset */
  version?: string;
}

/**
 * 按平台 / 架构从 release assets 中挑选安装包：
 *   Windows：安装版 → 非 portable 的 .exe；便携版 → -portable.exe
 *   macOS：优先 .dmg，其次 .zip
 *   Linux：优先 .AppImage，其次 .deb
 * 找不到对应架构时返回 undefined（宁可不更新，也不下错架构的包）。
 */
export function selectUpdateAsset(
  assets: UpdateAssetCandidate[] | undefined,
  platform: string | undefined,
  arch: string | undefined,
  opts: SelectAssetOptions = {},
): UpdateAsset | undefined {
  if (!Array.isArray(assets) || !platform) return undefined;
  const versionPrefix = opts.version ? `offerclaw-${String(opts.version).toLowerCase()}-` : 'offerclaw-';
  const candidates: UpdateAsset[] = [];
  for (const raw of assets) {
    const name = String(raw?.name || '');
    const url = String(raw?.browser_download_url || '');
    if (!name || !/^https?:\/\//i.test(url)) continue;
    if (!name.toLowerCase().startsWith(versionPrefix)) continue;
    if (/\.(blockmap|ya?ml|json|txt|sig|sha256)$/i.test(name)) continue;
    const size = Number(raw?.size);
    const digest = String(raw?.digest || '');
    const sha = digest.match(/^sha256:([0-9a-f]{64})$/i);
    candidates.push({
      name,
      url,
      size: Number.isFinite(size) && size > 0 ? size : undefined,
      sha256: sha ? sha[1].toLowerCase() : undefined,
    });
  }
  if (!candidates.length) return undefined;

  const lower = (a: UpdateAsset) => a.name.toLowerCase();
  const tokens = archTokens(platform, arch || '');
  const archOk = (a: UpdateAsset) => hasArchToken(a.name, tokens);
  const pick = (pred: (a: UpdateAsset) => boolean) => candidates.find(pred);

  if (platform === 'win32') {
    const isPortable = (a: UpdateAsset) => /-portable\.exe$/.test(lower(a));
    if (opts.portable) {
      // 便携版产物名是 OfferClaw-<version>-portable.exe（不带架构段），只按 portable 后缀挑
      return pick((a) => lower(a).endsWith('.exe') && isPortable(a));
    }
    return pick((a) => lower(a).endsWith('.exe') && !isPortable(a) && archOk(a));
  }
  if (platform === 'darwin') {
    return (
      pick((a) => lower(a).endsWith('.dmg') && archOk(a)) ||
      pick((a) => lower(a).endsWith('.zip') && archOk(a))
    );
  }
  if (platform === 'linux') {
    return (
      pick((a) => lower(a).endsWith('.appimage') && archOk(a)) ||
      pick((a) => lower(a).endsWith('.deb') && archOk(a))
    );
  }
  return undefined;
}

function readCache(current: string): UpdateCheckResult | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw) as UpdateCheckResult;
    if (!cached || cached.current !== current) return null;
    if (!cached.checkedAt || Date.now() - cached.checkedAt > CACHE_TTL_MS) return null;
    return cached;
  } catch {
    return null;
  }
}

function writeCache(result: UpdateCheckResult): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(result));
  } catch {
    // 缓存写失败（配额）不影响检查本身，忽略
  }
}

/** 本地自然日（不是 UTC）——「每天一次」按用户所在时区算，跨时区/跨零点不会错位 */
function localDayKey(now = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${m}-${d}`;
}

function readAutoCheckDay(): string {
  try {
    return localStorage.getItem(AUTO_CHECK_DAY_KEY) || '';
  } catch {
    return '';
  }
}

function writeAutoCheckDay(day: string): void {
  try {
    localStorage.setItem(AUTO_CHECK_DAY_KEY, day);
  } catch {
    // 写不进就退回「每次启动都查」，不影响功能
  }
}

function clearAutoCheckDay(): void {
  try {
    localStorage.removeItem(AUTO_CHECK_DAY_KEY);
  } catch {
    /* ignore */
  }
}

/** 并发去重：StrictMode 双挂载 / 同一帧内重复调用只跑一次 */
let dailyCheckInFlight: Promise<UpdateCheckResult | null> | null = null;

/**
 * 每日自动检查（进入应用时调用）：同一自然日只真正检查一次，今天已查过返回 null。
 * 不抛异常；读不到当前版本（窗口未就绪 / 非 Electron）时不占当天额度，下次启动会重试。
 */
export function checkForUpdatesDaily(): Promise<UpdateCheckResult | null> {
  if (dailyCheckInFlight) return dailyCheckInFlight;
  const today = localDayKey();
  if (readAutoCheckDay() === today) return Promise.resolve(null);
  // 先占坑再发请求：同日多次进入应用不会重复联网
  writeAutoCheckDay(today);
  dailyCheckInFlight = (async () => {
    try {
      // force=true：每日这一次就走真实请求，不受 6 小时手动检查缓存影响
      const r = await checkForUpdates(true);
      if (!r.current) {
        clearAutoCheckDay();
        return null;
      }
      return r;
    } catch {
      return null;
    } finally {
      dailyCheckInFlight = null;
    }
  })();
  return dailyCheckInFlight;
}

/**
 * 检查更新。
 * @param force true = 忽略 6 小时缓存（用户主动点按钮时用）
 */
export async function checkForUpdates(force = false): Promise<UpdateCheckResult> {
  let current = '';
  let platform = '';
  let arch = '';
  let portable = false;
  try {
    const info = await electronApi.getAppInfo();
    current = String(info?.version || '');
    platform = String(info?.platform || '');
    arch = String(info?.arch || '');
    portable = Boolean(info?.portable);
  } catch {
    current = '';
  }
  const base: UpdateCheckResult = { ok: false, current };

  if (!current) return { ...base, error: '读不到当前版本号（窗口未就绪）' };
  if (!force) {
    const cached = readCache(current);
    if (cached) return cached;
  }

  const res = await electronApi.fetchUrl(RELEASES_API);
  if (!res.ok || !res.text) {
    // 国内网络常连不上更新服务：这不是缺陷，给出可读原因即可（界面不提供跳转入口）
    const reason = res.error || `HTTP ${res.status || 0}`;
    return { ...base, error: `无法连接更新服务（${reason}）` };
  }

  let latest = '';
  let url = RELEASES_PAGE;
  let publishedAt: string | undefined;
  let rawAssets: UpdateAssetCandidate[] = [];
  try {
    const data = JSON.parse(res.text) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      assets?: UpdateAssetCandidate[];
      message?: string;
    };
    if (data?.message && !data.tag_name) {
      // 例如 API 限流：{ "message": "API rate limit exceeded ..." }
      return { ...base, error: `更新服务返回：${String(data.message).slice(0, 120)}` };
    }
    latest = String(data?.tag_name || '').replace(/^v/i, '');
    if (data?.html_url) url = String(data.html_url);
    publishedAt = data?.published_at || undefined;
    if (Array.isArray(data?.assets)) rawAssets = data.assets;
  } catch {
    return { ...base, error: '解析更新服务返回内容失败' };
  }

  if (!latest) return { ...base, error: '更新服务返回的最新版本号为空' };

  const hasUpdate = isNewerVersion(latest, current);
  const asset = hasUpdate
    ? selectUpdateAsset(rawAssets, platform, arch, { portable, version: latest })
    : undefined;
  const result: UpdateCheckResult = {
    ok: true,
    current,
    latest,
    hasUpdate,
    url,
    asset,
    publishedAt,
    checkedAt: Date.now(),
  };
  writeCache(result);
  return result;
}
