// 浏览器画像「版本自洽」回归断言（零新增依赖）
//
// 背景（2026-12 事故根因）：画像里写死 Chrome 148，而机器上实际安装的是 Electron 31.7.7
// （Chromium 126）。UA / Sec-CH-UA 声称 148，JS 能力与 TLS 指纹却是 126 —— 服务端一眼可见，
// 直接落「环境异常」，是账号被 1 天→3 天封禁的根因之一。
//
// 因此本轮把画像改成「由 process.versions.chrome 推导」，本脚本守三件事：
//   ① 版本永远等于内核真值（不写死、不可漂移）；
//   ② grease 按主版本查表（126→8，148→99），未登记主版本有保守兜底且不抛错；
//   ③ 任何 env 覆盖只要与内核主版本不同就被忽略（除非显式 BOSSCLAW_UA_FORCE=1）——
//      这条是防「有人为了伪装高版本又把它改回去」的最后一道闸。
//
// 用法：node scripts/stealth-profile-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
// 直接 require CJS 模块本身（其中没有任何 Electron 依赖，只读 process.versions / process.env）
const stealth = require(join(root, 'electron/preload/stealth.cjs'));

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

/** 在指定内核版本下执行（process.versions.chrome 可写，写后恢复） */
function withKernel(version, fn) {
  const prevVersions = process.versions.chrome;
  const prevVersionEnv = process.env.BOSSCLAW_UA_VERSION;
  const prevJsonEnv = process.env.BOSSCLAW_PROFILE_JSON;
  const prevForce = process.env.BOSSCLAW_UA_FORCE;
  process.versions.chrome = version;
  delete process.env.BOSSCLAW_UA_VERSION;
  delete process.env.BOSSCLAW_PROFILE_JSON;
  delete process.env.BOSSCLAW_UA_FORCE;
  try {
    return fn();
  } finally {
    if (prevVersions === undefined) delete process.versions.chrome;
    else process.versions.chrome = prevVersions;
    if (prevVersionEnv !== undefined) process.env.BOSSCLAW_UA_VERSION = prevVersionEnv;
    if (prevJsonEnv !== undefined) process.env.BOSSCLAW_PROFILE_JSON = prevJsonEnv;
    if (prevForce !== undefined) process.env.BOSSCLAW_UA_FORCE = prevForce;
  }
}

const chromiumBrand = (p) => p.brands.find((b) => /Chromium/i.test(b.brand)) || {};

// ===== A. 版本 = 内核真值（126 / 148 两个实测档）=====
{
  const p126 = withKernel('126.0.6478.234', () => stealth.resolveProfile());
  eq('[126] UA 版本等于内核', p126.uaChromeVersion, '126.0.6478.234');
  eq('[126] Chromium 品牌版本', chromiumBrand(p126).version, '126');
  eq('[126] Chromium 品牌完整版本与 UA 同源', chromiumBrand(p126).full, '126.0.6478.234');
  eq('[126] grease 实测值 8', p126.brands.find((b) => /Not\/A\)Brand/.test(b.brand)).version, '8');
  const ua126 = stealth.buildUserAgent(p126);
  ok('[126] UA 字符串含 Chrome/126.0.6478.234', ua126.includes('Chrome/126.0.6478.234'), ua126);
  ok('[126] UA 结构合规', /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/.test(ua126), ua126);

  const p148 = withKernel('148.0.7778.280', () => stealth.resolveProfile());
  eq('[148] UA 版本等于内核', p148.uaChromeVersion, '148.0.7778.280');
  eq('[148] grease 实测值 99', p148.brands.find((b) => /Not\/A\)Brand/.test(b.brand)).version, '99');
  eq('[148] Chromium 品牌版本', chromiumBrand(p148).version, '148');
}

// ===== B. 请求头与 UA 同源（三处同源是这套画像存在的全部意义）=====
{
  const p = withKernel('126.0.6478.234', () => stealth.resolveProfile());
  const h = stealth.buildRequestHeaderOverrides(p);
  ok('sec-ch-ua 含 Chromium v=126', /"Chromium";v="126"/.test(h['sec-ch-ua']), h['sec-ch-ua']);
  ok('sec-ch-ua 含 grease', /"Not\/A\)Brand";v="8"/.test(h['sec-ch-ua']), h['sec-ch-ua']);
  ok('sec-ch-ua 不含 Google Chrome（目标样本形态）', !/Google Chrome/.test(h['sec-ch-ua']), h['sec-ch-ua']);
  eq('user-agent 头 = buildUserAgent', h['user-agent'], stealth.buildUserAgent(p));
  ok('user-agent 里的版本 = 画像版本', h['user-agent'].includes('Chrome/' + p.uaChromeVersion));
  eq('sec-ch-ua-platform', h['sec-ch-ua-platform'], '"Windows"');
  eq('accept-language', h['accept-language'], 'zh-CN,zh;q=0.9');
}

// ===== C. env 覆盖：主版本不同必须被忽略（这是防回退的最后一道闸）=====
{
  const p = withKernel('126.0.6478.234', () => {
    process.env.BOSSCLAW_UA_VERSION = '148.0.7778.280';
    return stealth.resolveProfile();
  });
  eq('内核 126 + 声明 148 → 忽略声明，保持 126', p.uaChromeVersion, '126.0.6478.234');
  eq('同时 brands 也被纠正回 126', chromiumBrand(p).version, '126');

  const same = withKernel('126.0.6478.234', () => {
    process.env.BOSSCLAW_UA_VERSION = '126.0.6478.234';
    return stealth.resolveProfile();
  });
  eq('内核 126 + 声明 126 → 接受', same.uaChromeVersion, '126.0.6478.234');

  const forced = withKernel('126.0.6478.234', () => {
    process.env.BOSSCLAW_UA_VERSION = '148.0.7778.280';
    process.env.BOSSCLAW_UA_FORCE = '1';
    return stealth.resolveProfile();
  });
  eq('BOSSCLAW_UA_FORCE=1 时允许声明不同版本（对照实验）', forced.uaChromeVersion, '148.0.7778.280');
}

// ===== D. PROFILE_JSON 只改 UA 版本时，brands 必须被同步（不能只改一处）=====
{
  const p = withKernel('126.0.6478.234', () => {
    process.env.BOSSCLAW_PROFILE_JSON = JSON.stringify({ uaChromeVersion: '148.0.7778.280' });
    return stealth.resolveProfile();
  });
  eq('JSON 声明的 148 被回落为内核 126', p.uaChromeVersion, '126.0.6478.234');
  eq('brands 与回落后的版本同源', chromiumBrand(p).full, '126.0.6478.234');

  const langs = withKernel('126.0.6478.234', () => {
    process.env.BOSSCLAW_PROFILE_JSON = JSON.stringify({ languages: ['zh-CN'] });
    return stealth.resolveProfile();
  });
  eq('JSON 的其它字段仍生效（只守卫版本）', JSON.stringify(langs.languages), '["zh-CN"]');
  eq('其它字段生效时版本仍为内核真值', langs.uaChromeVersion, '126.0.6478.234');
}

// ===== E. 未登记主版本：保守兜底、不抛错 =====
{
  let p;
  let threw = false;
  try {
    p = withKernel('155.0.7000.1', () => stealth.resolveProfile());
  } catch {
    threw = true;
  }
  ok('未登记主版本不抛错', !threw);
  if (p) {
    eq('未登记主版本仍用内核真值', p.uaChromeVersion, '155.0.7000.1');
    eq('未登记主版本 grease 用保守值 8', p.brands.find((b) => /Not\/A\)Brand/.test(b.brand)).version, '8');
  }
}

// ===== F. 缺失/非法内核版本：兜底不崩，且 UA 仍是合法四段版本 =====
{
  for (const bad of ['', 'abc', '148']) {
    const p = withKernel(bad, () => stealth.resolveProfile());
    ok('内核版本 "' + bad + '" → 兜底为合法四段版本', /^\d+(\.\d+){3}$/.test(p.uaChromeVersion), p.uaChromeVersion);
    ok('内核版本 "' + bad + '" → brands 与 UA 同源', chromiumBrand(p).full === p.uaChromeVersion, JSON.stringify(p.brands));
  }
}

// ===== G. 幂等：连续解析结果完全一致（不能每次调用漂移）=====
{
  const a = withKernel('148.0.7778.280', () => JSON.stringify(stealth.resolveProfile()));
  const b = withKernel('148.0.7778.280', () => JSON.stringify(stealth.resolveProfile()));
  eq('连续两次解析结果一致', b, a);
}

// ===== H. 静态守卫：版本号不得再被写死成常量（除兜底常量外）=====
{
  const src = (await import('node:fs')).readFileSync(join(root, 'electron/preload/stealth.cjs'), 'utf8');
  ok('不再声明写死的 uaChromeVersion 目标值', !/uaChromeVersion:\s*'\d+\.\d+\.\d+\.\d+'/.test(src),
    (src.match(/uaChromeVersion:\s*'[^']*'/) || ['(无)'])[0]);
  ok('画像由 process.versions.chrome 推导', /process\.versions\.chrome/.test(src));
  ok('grease 走主版本查表', /GREASE_BY_MAJOR/.test(src));
  ok('保留伪造版本守卫（主版本不一致即回落）', /PROFILE-VERSION-MISMATCH/.test(src));
}

console.log('[浏览器画像回归] 通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length) {
  for (const f of fails) console.log('  FAIL  ' + f);
  process.exit(1);
}
