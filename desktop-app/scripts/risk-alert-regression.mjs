// 风控提示（弹框 + 系统通知文案）回归断言（零新增依赖）
//
// 为什么必须断言：命中风控时用户在几十秒内要做对一件事（验滑块 / 停手 / 重登）。文案或动作配错方向
// 的后果不是「不好看」，而是**把 1 天封禁推到 3 天**（见 safety.ts 头注释的升级链路）：
//   · 32 封禁却给出「去验证 / 重试」→ 用户照做 → 升级；
//   · 35 滑块却没有「去完成验证」的入口 → 用户找不到那一页 → 验证超时 → 升级；
//   · 1006 限速却要求人工介入 → 用户反复刷新 → 升级。
// 另外 toast 正文被主进程截到 300 字（electron/main.cjs::showSystemNotification），
// 超长会把最关键的「下一步」截掉，因此长度也是断言项。
//
// 用法：node scripts/risk-alert-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

async function load() {
  const dir = mkdtempSync(join(tmpdir(), 'bossclaw-risk-alert-'));
  const outfile = join(dir, 'bundle.cjs');
  await build({
    stdin: {
      contents: "export * from './src/lib/bossclaw/riskAlert.ts';\nexport * as bus from './src/lib/bossclaw/riskBus.ts';\nexport * as safety from './src/lib/bossclaw/safety.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent',
  });
  const m = require(outfile);
  return { m, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

const { m: R, cleanup } = await load();

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const MIN = 60_000;
const makeAlert = (code, cooldownMin = 30, message = '') =>
  R.buildRiskAlert({ code, message, cooldownMs: cooldownMin * MIN });
const stepsOf = (a) => a.steps.join('｜');

// ===== A. 32 封禁：绝不允许出现「去验证 / 重试」这类继续动作 =====
{
  const a = makeAlert(32, 120, '账户已被限制');
  eq('32 severity', a.severity, 'banned');
  eq('32 tone', a.tone, 'error');
  eq('32 不需要人工验证（已封禁，验证无意义）', a.humanActionRequired, false);
  eq('32 冷却分钟数原样透传', a.cooldownMinutes, 120);
  ok('32 明确劝阻重试（防升级）', /不要/.test(stepsOf(a)) && /重试/.test(stepsOf(a)), stepsOf(a));
  ok('32 提到解禁后先人工使用', /人工/.test(stepsOf(a)));
  ok('32 声明不绕过风控', /不会/.test(stepsOf(a)) && /绕过/.test(stepsOf(a)));
}

// ===== B. 35 滑块：必须给「去完成验证」入口与「在那一页完成」的指引 =====
{
  const a = makeAlert(35);
  eq('35 severity', a.severity, 'challenge');
  eq('35 需要人工动作', a.humanActionRequired, true);
  eq('35 主按钮文案', a.actionLabel, '去完成验证');
  ok('35 指引在右侧浏览器完成', /右侧浏览器/.test(stepsOf(a)), stepsOf(a));
  ok('35 提到滑块/点选', /滑块|点选/.test(stepsOf(a)));
  ok('35 劝阻未完成时重试', /不要/.test(stepsOf(a)));
}

// ===== C. 36 账户异常：必须提示「重试会升级为封禁」 =====
{
  const a = makeAlert(36, 60);
  eq('36 severity', a.severity, 'challenge');
  eq('36 主按钮文案', a.actionLabel, '去处理');
  ok('36 提示会升级为封禁', /升级/.test(stepsOf(a)) && /封禁/.test(stepsOf(a)), stepsOf(a));
  eq('36 冷却分钟数', a.cooldownMinutes, 60);
}

// ===== D. 37/38 环境异常：指引核对同机同网 + 指纹版本 =====
{
  for (const code of [37, 38]) {
    const a = makeAlert(code);
    eq(code + ' severity', a.severity, 'env');
    eq(code + ' 需要人工动作', a.humanActionRequired, true);
    ok(code + ' 提示核对网络/代理', /代理|网络/.test(stepsOf(a)), stepsOf(a));
    ok(code + ' 提示指纹版本自检', /PROFILE-VERSION-MISMATCH|内核/.test(stepsOf(a)), stepsOf(a));
  }
}

// ===== E. 1006 限速：只退避，不要求人工（否则用户会去反复刷新） =====
{
  const a = makeAlert(1006, 10);
  eq('1006 severity', a.severity, 'rate_limited');
  eq('1006 tone', a.tone, 'warning');
  eq('1006 不要求人工动作', a.humanActionRequired, false);
  eq('1006 无主按钮', a.actionLabel, null);
  eq('1006 冷却分钟数', a.cooldownMinutes, 10);
  ok('1006 提示调低每分钟动作', /每分钟动作/.test(stepsOf(a)), stepsOf(a));
}

// ===== F. 31 登录失效：给「去登录」，且不进冷却 =====
{
  const a = makeAlert(31, 0);
  eq('31 severity', a.severity, 'login');
  eq('31 主按钮文案', a.actionLabel, '去登录');
  eq('31 冷却为 0', a.cooldownMinutes, 0);
}

// ===== G. 未知码 / 空码：兜底为 challenge，且不得崩 =====
{
  const a = makeAlert(null, 30, '某个没见过的拦截');
  eq('未知码 code 保留 null', a.code, null);
  eq('未知码 severity 兜底 challenge', a.severity, 'challenge');
  ok('未知码保留平台原文', a.summary.includes('某个没见过的拦截'), a.summary);
  const b = R.buildRiskAlert({ cooldownMs: 0 });
  ok('空入参也能构造（不抛错）', Boolean(b && b.steps.length >= 2));
}

// ===== H. 冷却分钟数归一：负数 / NaN / 超大值 =====
{
  eq('负冷却 → 0', R.buildRiskAlert({ code: 35, cooldownMs: -1 }).cooldownMinutes, 0);
  eq('NaN 冷却 → 0', R.buildRiskAlert({ code: 35, cooldownMs: NaN }).cooldownMinutes, 0);
  eq('超大冷却夹到 24h', R.buildRiskAlert({ code: 32, cooldownMs: 99 * 60 * MIN }).cooldownMinutes, 24 * 60);
}

// ===== I. 系统通知文案：标题带码，正文不超 300 字且含「下一步」 =====
{
  for (const code of [31, 32, 35, 36, 37, 38, 1006]) {
    const a = makeAlert(code, 30);
    const title = R.notifyTitleFor(a);
    const body = R.notifyBodyFor(a);
    ok(code + ' 通知标题含风控码', title.includes(String(code)), title);
    ok(code + ' 通知标题不超 80 字', title.length <= 80, String(title.length));
    ok(code + ' 通知正文不超 300 字', body.length <= 300, String(body.length));
    ok(code + ' 通知正文含编号步骤', /1\.\s/.test(body), body);
    ok(code + ' 通知正文带结论', body.includes(a.summary.slice(0, 8)), body);
  }
}

// ===== J. 风控总线：任何引擎都能广播，订阅者异常不得影响处置 =====
{
  const got = [];
  const off = R.bus.subscribeRisk((evt) => { got.push(evt); });
  ok('订阅后计数 +1', R.bus.riskSubscriberCount() >= 1);

  R.bus.publishRisk({ code: '35', message: '测试', cooldownMs: -5, source: 'drill' });
  eq('字符串码归一为数字', got[0].code, 35);
  eq('负冷却归一为 0', got[0].cooldownMs, 0);
  eq('来源透传', got[0].source, 'drill');

  // 一个订阅者抛错，不能影响其它订阅者（风控处置本身必须继续）
  const offBad = R.bus.subscribeRisk(() => { throw new Error('boom'); });
  R.bus.publishRisk({ code: 1006, message: '第二个', cooldownMs: 600000 });
  eq('抛错的订阅者不影响后续投递', got.length, 2);
  offBad();

  off();
  const before = got.length;
  R.bus.publishRisk({ code: 32, message: '退订后', cooldownMs: 0 });
  eq('退订后不再收到', got.length, before);
}

// ===== L. 瞬时环境检查页（BOSS 登录后 security.html?code=37）：只延迟上报，不改变风险级别 =====
{
  const S = R.safety;
  const checkUrl =
    'https://www.zhipin.com/web/passport/zp/security.html?callbackUrl=https%3A%2F%2Fwww.zhipin.com%2Fweb%2Fgeek%2Fjobs' +
    '&appName=zhipin_geek_spa_web&code=37&seed=LHDL&ts=1798536082587&name=b959db78' +
    '&srcReferer=https%3A%2F%2Fwww.zhipin.com%2Fweb%2Fuser%2F%3Fka%3Dheader-login';
  const landedUrl = 'https://www.zhipin.com/web/geek/jobs?_security_check=1_1798536083341';
  ok('L1 登录后瞬时检查页识别为自动通过型', S.isAutoPassEnvCheckUrl(checkUrl));
  eq('L2 该 URL 的风险级别仍为 37 env（仅上报时机延后）', S.classifyRiskUrl(checkUrl)?.severity, 'env');
  ok('L3 自动跳回后的业务页不识别为检查页', !S.isAutoPassEnvCheckUrl(landedUrl));
  eq('L4 自动跳回后的业务页不触发风控', S.classifyRiskUrl(landedUrl), null);
  ok('L5 其它风控 URL 不被豁免（security-check / verify-slider / code=32）',
    !S.isAutoPassEnvCheckUrl('https://www.zhipin.com/web/common/security-check.html?seed=x') &&
    !S.isAutoPassEnvCheckUrl('https://www.zhipin.com/web/user/verify-slider?x=1') &&
    !S.isAutoPassEnvCheckUrl('https://www.zhipin.com/web/common/403.html?code=32'));
  eq('L6 security-check 仍按 37 兜底分类', S.classifyRiskUrl('https://www.zhipin.com/web/common/security-check.html?seed=x')?.code, 37);
  ok('L7 非 BOSS 域名 / 非 37 码 / 非检查页路径一律不识别',
    !S.isAutoPassEnvCheckUrl('https://evil.example/web/passport/zp/security.html?code=37') &&
    !S.isAutoPassEnvCheckUrl('https://www.zhipin.com/web/passport/zp/security.html?code=35') &&
    !S.isAutoPassEnvCheckUrl('https://www.zhipin.com/web/passport/zp/security.html?seed=x') &&
    !S.isAutoPassEnvCheckUrl('https://www.zhipin.com/web/geek/jobs?code=37') &&
    !S.isAutoPassEnvCheckUrl('not a url'));
}

// ===== K. 静态接线守卫：提示链路被删/被绕过时必须红（文案对了但没接到界面等于没有）=====
{
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const workbench = read('src/pages/Workbench.tsx');
  const autochat = read('src/store/useAutoChatStore.ts');
  const browser = read('src/components/BrowserView.tsx');
  const defaults = read('src/lib/bossclaw/defaults.ts');
  const notify = read('src/lib/notify.ts');

  ok('工作台发布风控事件', /publishRisk\(\{/.test(workbench));
  ok('工作台订阅风控事件（弹框 + 通知的总出口）', /subscribeRisk\(/.test(workbench));
  ok('工作台渲染风控弹框', /<RiskAlertModal/.test(workbench));
  ok('工作台用统一文案构造弹框', /buildRiskAlert\(\{ code: event\.code/.test(workbench));
  ok('AutomChat 通道也发布风控（否则后台被拦无人知）', /source: 'auto-chat'/.test(autochat));
  ok('跟聊监听通道也发布风控', /source: 'watch'/.test(autochat));
  ok('浏览器上报风控时带 tabId（弹框才能定位到被拦页）', /onRiskRedirect\?\.\(\{[^}]*tabId \}\)/.test(browser));
  ok('浏览器对瞬时检查页延迟复核后再上报 37（不得导航瞬间熔断）',
    /isAutoPassEnvCheckUrl\(url\)/.test(browser) && /ENV_CHECK_SETTLE_MS/.test(browser) && /riskDeferTimersRef/.test(browser));
  ok('浏览器暴露 activateTab 供弹框主按钮使用', /activateTab,/.test(browser) && /activateTab\?:/.test(browser));
  ok('通知模块提供风控专用入口', /export function notifyRiskAlert/.test(notify));
  ok('默认采集节奏已收紧到 6 秒', /collectSpeedMs: 6000/.test(defaults));
  ok('默认单批岗位上限已收紧', /maxJobsPerRun: 40/.test(defaults));
  ok('采集循环按预算换算间隔', /effectiveCollectGapMs\(\{/.test(workbench));
  ok('采集卡片计入账号级预算', /sharedPacer\(useSettingsStore\.getState\(\)\.config\.maxActionsPerMinute\)/.test(workbench));
  ok('命中风控时页内采集循环也被停掉', /sendInTab\(collectTab, 'collect-control', \{ action: 'stop' \}\)/.test(workbench));
  ok('暂停时同时停掉隐身引擎（否则它继续搜/发）', /cfxActiveRef\.current = false/.test(workbench));
  ok('就绪判定校验目标页身份', /sameCollectTarget\(String\(st\?\.url\), expectedUrl\)/.test(workbench));
  ok('开发态风控演练入口存在（用于无需真实请求的验收）', /【风控演练】/.test(workbench));
}

cleanup();

console.log('[风控提示回归] 通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length) {
  for (const f of fails) console.log('  FAIL  ' + f);
  process.exit(1);
}
