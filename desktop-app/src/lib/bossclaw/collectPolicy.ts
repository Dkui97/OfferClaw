// 采集节奏策略（唯一权威）：把「每分钟动作预算」翻译成页内实际的每卡间隔。
//
// 背景：`settleMs`（设置页「采集速度」）此前是纯粹的观感参数（默认 1500ms ≈ 40 岗位/分钟），
// 而 safety.ts 自定的上限是 8 次/分钟、平台阈值约 30 次/分钟 —— 采集通道实际超出自身预算
// 5~10 倍，是账号被限速 → 验证 → 封禁链路的**主要贡献项**。
//
// 设计：不阻塞页内循环（页内无法 await 宿主），而是**由预算反推最小间隔**：
//   gap = max(用户设置的采集速度, 60000 / 每分钟动作预算)
// 这样默认配置下自动变成 6 次/分钟，用户在设置里调慢只会更慢，调快也不会突破预算。
// （单批采集 15 分钟时长上限已按用户要求移除：整批搜索组合一次跑完，不按时长强制收口。）

import { SAFETY_LIMITS } from './safety';

/** 页内每卡最小间隔下限（低于此值滚动/点击会互相打断，也会明显提速） */
export const COLLECT_MIN_GAP_MS = 4000;
/** 每卡间隔上限（防止用户把预算设成 1 后等成假死） */
export const COLLECT_MAX_GAP_MS = 60000;
/** 单次采集建议上限（岗位数）：默认值，设置页可调 */
export const COLLECT_JOBS_PER_RUN = 40;
/** 单次采集**硬上限**：旧配置存的是 1000（≈ 一千次详情请求），只靠默认值改不动老用户，必须夹 */
export const COLLECT_JOBS_HARD_CAP = 120;

/** 采集通道每分钟允许的动作数：夹在 [1, SAFETY_LIMITS.MAX_ACTIONS_PER_MINUTE] */
export function collectActionBudget(perMinute?: number): number {
  const n = Math.floor(Number(perMinute));
  const base = Number.isFinite(n) && n > 0 ? n : 6;
  return Math.max(1, Math.min(SAFETY_LIMITS.MAX_ACTIONS_PER_MINUTE, base));
}

export interface CollectPaceInput {
  /** 设置页「采集速度」（毫秒/步），用户可调 */
  collectSpeedMs?: number;
  /** 设置页「每分钟动作」，用户可调 */
  maxActionsPerMinute?: number;
}

/**
 * 页内每卡实际间隔（毫秒）。
 * 取值 = clamp(max(设置速度, 60000/预算), COLLECT_MIN_GAP_MS, COLLECT_MAX_GAP_MS)
 */
export function effectiveCollectGapMs(input: CollectPaceInput = {}): number {
  const budget = collectActionBudget(input.maxActionsPerMinute);
  const byBudget = Math.ceil(60000 / budget);
  const userSpeed = Math.max(0, Number(input.collectSpeedMs) || 0);
  const gap = Math.max(userSpeed, byBudget);
  return Math.max(COLLECT_MIN_GAP_MS, Math.min(COLLECT_MAX_GAP_MS, gap));
}

/**
 * 单次采集的岗位数上限：夹在 [1, COLLECT_JOBS_HARD_CAP]。
 * 存在的意义：老配置文件里存着 1000，改默认值对它无效（默认值只影响新装/重置）。
 */
export function effectiveCollectMaxJobs(value?: number): number {
  const n = Math.floor(Number(value));
  const base = Number.isFinite(n) && n > 0 ? n : COLLECT_JOBS_PER_RUN;
  return Math.max(1, Math.min(COLLECT_JOBS_HARD_CAP, base));
}
