// 应用内自动更新主进程模块（electron/updater.cjs）离线回归（零新增依赖）
//
// 为什么需要它：
//   · 下载地址 / 重定向 / 文件名校验是安全边界（防止被诱导下载任意程序并执行）；
//   · 已有安装包复用 + SHA-256 校验决定「重试是否安全、会不会执行错包」；
//   · 安装路径必须限制在 <userData>/updates/ 内，且开发模式不允许覆盖安装。
// 这些都不会被 typecheck 发现，且无法在 CI 里真的跑安装器，所以用离线桩（假 electron）直接断言。
//
// 用法：node scripts/updater-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import Module from 'node:module';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'offerclaw-updater-'));

const fakeElectron = {
  app: {
    isPackaged: true,
    getPath: () => dir,
  },
  shell: {
    openPath: async () => '',
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request) {
  if (request === 'electron') return fakeElectron;
  return originalLoad.apply(this, arguments);
};

let pass = 0;
const failures = [];
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; return; }
  failures.push(`${name}\n    期望 ${e}\n    实际 ${a}`);
}
function ok(name, cond, detail) {
  if (cond) { pass += 1; return; }
  failures.push(`${name}${detail ? '\n    ' + detail : ''}`);
}

try {
  const require_ = createRequire(import.meta.url);
  const updater = require_(join(root, 'electron', 'updater.cjs'));

  const releaseUrl = (name, version = '2.9.0') =>
    `https://github.com/Dkui97/OfferClaw/releases/download/v${version}/${name}`;

  // ===== 1. 下载地址白名单 =====
  const goodUrl = releaseUrl('OfferClaw-2.9.0-x64.exe');
  check('官方 Releases 下载地址通过', updater.validateDownloadUrl(goodUrl), goodUrl);
  let threw = false;
  try { updater.validateDownloadUrl(goodUrl.replace('https:', 'http:')); } catch { threw = true; }
  ok('http 地址被拒绝', threw);
  threw = false;
  try { updater.validateDownloadUrl('https://evil.example/OfferClaw-2.9.0-x64.exe'); } catch { threw = true; }
  ok('非官方 host 被拒绝', threw);
  threw = false;
  try { updater.validateDownloadUrl('https://github.com/someone/other/releases/download/v1/x.exe'); } catch { threw = true; }
  ok('非本仓库 Releases 路径被拒绝', threw);
  threw = false;
  try { updater.validateDownloadUrl('not a url'); } catch { threw = true; }
  ok('非法 URL 被拒绝', threw);

  // ===== 2. 重定向域名白名单 =====
  const redirectOk = 'https://objects.githubusercontent.com/github-production-release-asset/abc';
  check('objects.githubusercontent.com 重定向放行', updater.validateRedirectUrl(redirectOk), redirectOk);
  const redirectOk2 = 'https://release-assets.githubusercontent.com/abc';
  check('release-assets.githubusercontent.com 重定向放行', updater.validateRedirectUrl(redirectOk2), redirectOk2);
  threw = false;
  try { updater.validateRedirectUrl('https://evil.example/abc'); } catch { threw = true; }
  ok('未知重定向域名被拒绝', threw);
  threw = false;
  try { updater.validateRedirectUrl('http://objects.githubusercontent.com/abc'); } catch { threw = true; }
  ok('非 https 重定向被拒绝', threw);

  // ===== 3. 安装包文件名 / 扩展名校验 =====
  check('合法 Windows 安装包名', updater.assertValidAssetName('OfferClaw-2.9.0-x64.exe', 'win32'), 'OfferClaw-2.9.0-x64.exe');
  check('合法 Linux AppImage 名', updater.assertValidAssetName('OfferClaw-2.9.0-x86_64.AppImage', 'linux'), 'OfferClaw-2.9.0-x86_64.AppImage');
  for (const [label, name, platform] of [
    ['路径穿越（../）', '..\\evil.exe', 'win32'],
    ['带斜杠', 'sub/OfferClaw-2.9.0-x64.exe', 'win32'],
    ['不符合命名规范', 'evil.exe', 'win32'],
    ['扩展名与系统不匹配', 'OfferClaw-2.9.0-x64.exe', 'linux'],
    ['macOS 扩展名与 Windows 不匹配', 'OfferClaw-2.9.0-arm64.dmg', 'win32'],
  ]) {
    threw = false;
    try { updater.assertValidAssetName(name, platform); } catch { threw = true; }
    ok(`非法安装包名被拒绝：${label}`, threw);
  }

  // ===== 4. 已有安装包复用 + SHA-256 校验（离线，不发网络请求） =====
  const version = '2.9.0';
  const fileName = 'OfferClaw-2.9.0-x64.exe';
  const versionDir = join(dir, 'updates', `v${version}`);
  mkdirSync(versionDir, { recursive: true });
  const content = Buffer.from('fake-installer-bytes-for-regression');
  const filePath = join(versionDir, fileName);
  writeFileSync(filePath, content);
  const sha256 = createHash('sha256').update(content).digest('hex');

  const progressEvents = [];
  const r1 = await updater.downloadUpdate({
    version,
    name: fileName,
    url: releaseUrl(fileName),
    size: content.length,
    sha256,
  }, (p) => progressEvents.push(p));
  ok('已有完整安装包直接复用（ok=true）', r1.ok === true, JSON.stringify(r1));
  check('复用返回正确 filePath', r1.filePath, filePath);
  check('复用返回 reused=true', r1.reused, true);
  check('复用返回字节数', r1.bytes, content.length);
  const phases = progressEvents.map((p) => p.phase);
  ok('复用过程推送 verifying 与 done', phases.includes('verifying') && phases.includes('done'), JSON.stringify(phases));

  // 非法版本 / 非法地址 → 直接失败，不触碰文件
  const r2 = await updater.downloadUpdate({ version: '2.9', name: fileName, url: releaseUrl(fileName) });
  ok('非法版本号返回 ok=false', r2.ok === false && /版本号/.test(r2.error || ''), JSON.stringify(r2));
  const r3 = await updater.downloadUpdate({ version, name: fileName, url: 'https://evil.example/x.exe' });
  ok('非法下载地址返回 ok=false', r3.ok === false && /非官方/.test(r3.error || ''), JSON.stringify(r3));

  // ===== 5. 安装入口校验 =====
  const r4 = await updater.installUpdate({ filePath: join(dir, '..', 'outside.exe') });
  ok('updates 目录之外的路径被拒绝', r4.ok === false && /非法/.test(r4.error || ''), JSON.stringify(r4));
  const r5 = await updater.installUpdate({ filePath: join(versionDir, 'not-exist.exe') });
  ok('不存在的安装包返回可读错误', r5.ok === false && /不存在/.test(r5.error || ''), JSON.stringify(r5));
  const txtPath = join(versionDir, 'OfferClaw-2.9.0-x64.txt');
  writeFileSync(txtPath, 'x');
  const r6 = await updater.installUpdate({ filePath: txtPath });
  ok('不支持的扩展名被拒绝', r6.ok === false && /不匹配/.test(r6.error || ''), JSON.stringify(r6));

  fakeElectron.app.isPackaged = false;
  const r7 = await updater.installUpdate({ filePath });
  ok('开发模式禁止安装更新', r7.ok === false && /开发模式/.test(r7.error || ''), JSON.stringify(r7));
  fakeElectron.app.isPackaged = true;

  // ===== 6. 取消下载（无进行中任务时安全返回） =====
  const c1 = updater.cancelDownload();
  ok('无下载任务时取消返回 ok=true, canceled=false', c1.ok === true && c1.canceled === false, JSON.stringify(c1));
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 偶发占用，忽略 */ }
}

if (failures.length) {
  console.error(`\n[自动更新主进程回归] 通过 ${pass} 项，失败 ${failures.length} 项`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`[自动更新主进程回归] 通过 ${pass} 项，失败 0 项`);
