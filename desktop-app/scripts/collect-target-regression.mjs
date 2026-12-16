// 采集「目标页身份」判定回归断言（零新增依赖）
//
// 为什么必须断言：`waitTabReady` 原先只看 readyState / 卡片数 / 正文长度。上一组合的页面同样满足
// 这三个条件 → 新导航刚发起就被判「已就绪」→ 下一轮 loadURLInTab 把还在加载的页顶掉。
// 症状是日志成片 `ERR_ABORTED`、点到空卡片、岗位解析不全（用户实际看到的就是这个）。
//
// 判定的两条硬要求（两边都不能松）：
//   ① 太松（只比 path）→ 所有关键词的搜索页 path 都是 /web/geek/jobs，等于没有校验；
//   ② 太紧（比全部查询参数）→ 平台会丢弃/改写等于默认值的筛选参数，正常页被判不匹配而白等到超时。
// 因此只比 host + path + query + city（结果集的语义身份）。
//
// 用法：node scripts/collect-target-regression.mjs   （EXIT 0 = 全通过，1 = 有失败）
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

async function load() {
  const dir = mkdtempSync(join(tmpdir(), 'bossclaw-collect-target-'));
  const outfile = join(dir, 'bundle.cjs');
  await build({
    stdin: { contents: "export * from './src/lib/bossclaw/collectTarget.ts';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent',
  });
  const m = require(outfile);
  return { m, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

const { m: T, cleanup } = await load();

let pass = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; return; }
  fails.push(name + (detail ? '  → ' + detail : ''));
}
function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}

const jobUrl = (kw, city = '101020100', extra = '') =>
  `https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(kw)}&city=${city}&jobType=1903${extra}`;

// ===== A. 命中：参数顺序 / 平台附加参数 / 尾斜杠都不应影响 =====
{
  const target = jobUrl('Java兼职');
  ok('完全相同的 URL', T.sameCollectTarget(target, target));
  ok('参数顺序被打乱仍算同一页',
    T.sameCollectTarget('https://www.zhipin.com/web/geek/jobs?city=101020100&jobType=1903&query=Java%E5%85%BC%E8%81%8C', target));
  ok('平台补了 seoRefer 等附加参数仍算同一页', T.sameCollectTarget(jobUrl('Java兼职', '101020100', '&seoRefer=index'), target));
  ok('path 有尾斜杠仍算同一页', T.sameCollectTarget('https://www.zhipin.com/web/geek/jobs/?query=Java%E5%85%BC%E8%81%8C&city=101020100', target));
  ok('协议 http/https 不同但 host 相同 → 同一页', T.sameCollectTarget(target.replace('https://', 'http://'), target));
}

// ===== B. 不命中：这才是要拦的「读到上一组合」 =====
{
  const target = jobUrl('Java兼职');
  ok('不同关键词 → 不同页', !T.sameCollectTarget(jobUrl('Python兼职'), target));
  ok('不同城市 → 不同页', !T.sameCollectTarget(jobUrl('Java兼职', '101010100'), target));
  ok('缺少 city → 不同页（无 city 会回退到定位城市，结果集不同）',
    !T.sameCollectTarget('https://www.zhipin.com/web/geek/jobs?query=Java%E5%85%BC%E8%81%8C&jobType=1903', target));
  ok('缺少 query → 不同页（无关键字采集结果集不同）',
    !T.sameCollectTarget('https://www.zhipin.com/web/geek/jobs?city=101020100&jobType=1903', target));
  ok('不同 host → 不同页', !T.sameCollectTarget(target.replace('www.zhipin.com', 'www.liepin.com'), target));
  ok('不同 path（详情页）→ 不同页',
    !T.sameCollectTarget('https://www.zhipin.com/job_detail/abc.html?query=Java%E5%85%BC%E8%81%8C&city=101020100', target));
}

// ===== C. 平台丢弃「等于默认值」的筛选参数时，仍必须判为同一页（否则白等到超时）=====
{
  const target = jobUrl('Java兼职');
  ok('平台丢掉 jobType 仍算同一页',
    T.sameCollectTarget('https://www.zhipin.com/web/geek/jobs?query=Java%E5%85%BC%E8%81%8C&city=101020100', target));
  ok('平台丢掉 experience/degree/salary 仍算同一页',
    T.sameCollectTarget(jobUrl('Java兼职').replace('&jobType=1903', ''), target));
}

// ===== D. 空值 / 非法值：一律判「不匹配」，绝不能因为「无法比对」而放行 =====
{
  ok('空串 → 不匹配', !T.sameCollectTarget('', jobUrl('Java兼职')));
  ok('空串 target → 不匹配', !T.sameCollectTarget(jobUrl('Java兼职'), ''));
  ok('about:blank → 不匹配', !T.sameCollectTarget('about:blank', jobUrl('Java兼职')));
  ok('非法 URL → 不匹配', !T.sameCollectTarget('not a url', jobUrl('Java兼职')));
  eq('非法 URL 的 key 为空串', T.collectTargetKey('not a url'), '');
  eq('非 http(s) 的 key 为空串', T.collectTargetKey('file:///C:/a.html'), '');
}

// ===== E. sameCollectPath：只用于「诊断文案」，不能替代严格比对 =====
{
  const a = jobUrl('Java兼职');
  const b = jobUrl('Python兼职');
  ok('不同关键词 path 相同（所以不能只比 path）', T.sameCollectPath(a, b));
  ok('严格比对仍为 false（诊断能力不削弱校验）', !T.sameCollectTarget(a, b));
  ok('详情页 path 不同', !T.sameCollectPath('https://www.zhipin.com/job_detail/x.html', a));
}

// ===== F. 稳定性：同一 URL 反复归一结果一致（排序实现不能依赖插入顺序）=====
{
  const a = T.collectTargetKey(jobUrl('Vue兼职'));
  const b = T.collectTargetKey(jobUrl('Vue兼职'));
  eq('归一结果稳定', a, b);
  ok('键里含 host 与 path', a.startsWith('www.zhipin.com/web/geek/jobs'), a);
  ok('键里含 query 与 city', a.includes('query=') && a.includes('city='), a);
}

cleanup();

console.log('[采集目标页回归] 通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length) {
  for (const f of fails) console.log('  FAIL  ' + f);
  process.exit(1);
}
