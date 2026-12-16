// 采集节奏策略回归断言（零新增依赖）
//
// 为什么必须断言：采集通道此前**完全没进限速器**（`settleMs` 默认 1500ms ≈ 40 岗位/分钟，
// 每个岗位还带 1~2 次详情请求），而 safety.ts 自定的预算上限是 8 次/分钟、平台阈值约 30 次/分钟。
// 这次的修法是「由预算反推页内每卡间隔」，一旦算反（预算越大间隔越大 / 下限被抹掉），
// 就会出现「看着在保护、实际更快」的静默危险，typecheck 与 build 都发现不了。
//
// 用法：node scripts/collect-policy-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

async function load() {
  const dir = mkdtempSync(join(tmpdir(), 'bossclaw-collect-policy-'));
  const outfile = join(dir, 'bundle.cjs');
  await build({
    stdin: { contents: "export * from './src/lib/bossclaw/collectPolicy.ts';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent',
  });
  const m = require(outfile);
  return { m, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

const { m: P, cleanup } = await load();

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

// ===== A. 每分钟动作预算：夹在 [1, 8]，非法值回落默认 6 =====
{
  eq('预算缺省 → 6', P.collectActionBudget(undefined), 6);
  eq('预算 0 → 默认 6（0 不当成「不限」）', P.collectActionBudget(0), 6);
  eq('预算 3 → 3', P.collectActionBudget(3), 3);
  eq('预算 8 → 8', P.collectActionBudget(8), 8);
  eq('预算 99 → 夹到硬上限 8', P.collectActionBudget(99), 8);
  eq('预算负数 → 默认 6', P.collectActionBudget(-3), 6);
  eq('预算字符串可解析', P.collectActionBudget('4'), 4);
}

// ===== B. 每卡间隔：由预算反推，且用户调慢只会更慢 =====
{
  eq('默认配置（1500ms + 6/分钟）→ 10 秒/卡', P.effectiveCollectGapMs({ collectSpeedMs: 1500, maxActionsPerMinute: 6 }), 10000);
  eq('用户已调慢（20 秒）→ 尊重用户值', P.effectiveCollectGapMs({ collectSpeedMs: 20000, maxActionsPerMinute: 6 }), 20000);
  eq('未配采集速度 + 预算 8 → 7.5 秒/卡', P.effectiveCollectGapMs({ maxActionsPerMinute: 8 }), 7500);
  eq('预算 1/分钟 → 60 秒/卡', P.effectiveCollectGapMs({ maxActionsPerMinute: 1 }), MIN);
  eq('用户把采集速度调到极大 → 夹到 60 秒/卡', P.effectiveCollectGapMs({ collectSpeedMs: 999999 }), MIN);
  ok('任何配置下都不低于页内下限', P.effectiveCollectGapMs({ collectSpeedMs: 1 }) >= P.COLLECT_MIN_GAP_MS,
    String(P.effectiveCollectGapMs({ collectSpeedMs: 1 })));
  ok('任何配置下都不高于上限', P.effectiveCollectGapMs({ collectSpeedMs: 1e9 }) <= P.COLLECT_MAX_GAP_MS);
}

// ===== C. 单调性：预算越大间隔越小（方向写反就会「越保护越快」）=====
{
  const budgets = [1, 2, 3, 4, 5, 6, 7, 8];
  let monotonic = true;
  let prev = Infinity;
  for (const b of budgets) {
    const gap = P.effectiveCollectGapMs({ maxActionsPerMinute: b });
    if (gap > prev) monotonic = false;
    prev = gap;
  }
  ok('预算增大 → 间隔不增（8 档）', monotonic);
  // 与预算直接换算的关系：间隔 × 预算 ≥ 60s（即任意 1 分钟内不会超过预算）
  let covered = true;
  for (const b of budgets) {
    const budget = P.collectActionBudget(b);
    if (P.effectiveCollectGapMs({ maxActionsPerMinute: b }) * budget < 60000) covered = false;
  }
  ok('间隔 × 预算 ≥ 60 秒（换算不会漏放动作）', covered);
}

// ===== D. 单批岗位上限：老配置的 1000 必须被夹住 =====
{
  eq('缺省 → 40', P.effectiveCollectMaxJobs(undefined), 40);
  eq('0 → 40（0 不当成「不限」）', P.effectiveCollectMaxJobs(0), 40);
  eq('5 → 5', P.effectiveCollectMaxJobs(5), 5);
  eq('老配置 1000 → 夹到 120', P.effectiveCollectMaxJobs(1000), 120);
  eq('恰好硬上限 → 保持', P.effectiveCollectMaxJobs(120), 120);
  eq('超过硬上限 → 夹到 120', P.effectiveCollectMaxJobs(121), 120);
  eq('字符串可解析', P.effectiveCollectMaxJobs('30'), 30);
  ok('硬上限不高于建议值的 3 倍（防止「建议 40 / 实际 1000」）', P.COLLECT_JOBS_HARD_CAP <= P.COLLECT_JOBS_PER_RUN * 3);
}

cleanup();

console.log('[采集节奏回归] 通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length) {
  for (const f of fails) console.log('  FAIL  ' + f);
  process.exit(1);
}
