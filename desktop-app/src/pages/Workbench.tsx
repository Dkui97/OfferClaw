/**
 * 【主模块：工作台】导航 key = 'workbench'（App.tsx 常驻宿主单独挂载，切换页面仍后台运行）
 * 布局：左（侧栏 Sidebar）｜中（投递任务控制台）｜右（内置浏览器 <BrowserView>）
 * 中栏子模块：
 * - 岗位进度卡（wb-progress-card：搜索中/待确认/待投递/投递中/已完成/失败 统计 + 搜索采集/隐身采集/加入任务 + 可视化采集进度 + 当前投递任务详情）
 * - 岗位筛选区（wb-filter-section：Segmented 过滤器 + 显示已忽略/跳过）
 * - 岗位卡片列表（wb-jobs：待确认岗位卡，批准/跳过/修正优先级等操作）
 * 右栏子模块：内置浏览器（BrowserView 多平台标签 webview，含 BOSS 等平台登录态与岗位详情页）
 */
import { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback, memo } from 'react';
import { Button, Card, Empty, Progress, Tag, Typography, message, Segmented, Tooltip, Space, Select, Alert, Modal, Popconfirm } from 'antd';
import {
  CheckOutlined, ReloadOutlined, EyeOutlined, SearchOutlined,
  StopOutlined, UndoOutlined, ThunderboltOutlined,
  PauseOutlined, CaretRightOutlined, InfoCircleOutlined, DeleteOutlined,
  ProfileOutlined, GlobalOutlined, CompressOutlined, ExpandOutlined,
  MenuFoldOutlined, MenuUnfoldOutlined, LeftOutlined, RightOutlined,
} from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { useRuntimeLogsStore, type LogLevel } from '@/store/useRuntimeLogsStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { LAYOUT_LIMITS, useAppStore } from '@/store/useAppStore';
import { useScheduleStore } from '@/store/useScheduleStore';
import { notifyRiskAlert, notifyValidationPaused, showSystemDialog } from '@/lib/notify';
import { buildRiskAlert, type RiskAlert } from '@/lib/bossclaw/riskAlert';
import {
  effectiveCollectGapMs, effectiveCollectMaxJobs,
} from '@/lib/bossclaw/collectPolicy';
import { sameCollectTarget, sameCollectPath } from '@/lib/bossclaw/collectTarget';
import { publishRisk, subscribeRisk } from '@/lib/bossclaw/riskBus';
import BrowserView, { WebviewApi } from '@/components/BrowserView';
import PanelResizer from '@/components/PanelResizer';
import RiskAlertModal from '@/components/RiskAlertModal';
import GreetingEditor from '@/components/GreetingEditor';
import PlatformChip from '@/components/PlatformChip';
import CompanyBizPanel from '@/components/CompanyBizPanel';
import CompanyDueDiligencePanel from '@/components/CompanyDueDiligencePanel';
import ProgressStageSelect from '@/components/ProgressStageSelect';
import { ChevronDown } from '@/components/ChevronDown';
import { LogConsole } from '@/components/LogConsole';
import { rerankPending, promoteApprovedToQueue } from '@/lib/bossclaw/priority';
import { analyzeJob, resolveQueueMinScore } from '@/lib/bossclaw/matching';
import { withJobEmployment, detectJobEmployment } from '@/lib/bossclaw/jobMatch';
import { isModelConfigured } from '@/lib/bossclaw/providerPresets';
import { fitLevelLabel } from '@/lib/bossclaw/fitLevel';
import { isLocationExcluded } from '@/lib/bossclaw/locationFilter';
import { isCompanyExcluded } from '@/lib/bossclaw/companyFilter';
import { MATCH_SCORE_COLOR } from '@/lib/bossclaw/statsAggregate';
import { isJdKeywordExcluded } from '@/lib/bossclaw/jdKeywordFilter';
import { checkJobExpiry, isExpiryFilterEnabled, PLATFORM_EXPIRY_DEFAULT } from '@/lib/bossclaw/jobExpiry';
import { makePendingItem, jobUrlKey, sameJobSoft } from '@/store/useDataStore';
import { checkBossLogin } from '@/lib/bossLogin';
import { stageToPhase, taskStageMetaFor } from '@/lib/bossclaw/taskState';
import { jobCardStatus, scoreChip, JOB_ACTION_TIPS } from '@/lib/bossclaw/statusMeta';
import { formatMetaLine, cleanTitle, decodeSalaryDigits } from '@/lib/bossclaw/jobDisplay';
// 企业工商摘要（P1-5 A 层）：卡片上只显示一行状态/注册资本，详细字段在展开区的 CompanyBizPanel
import { bizProfileTag } from '@/lib/bossclaw/companyProfile';
// 企业背调摘要（B/C 层）：只有中/高风险才在卡片上出提示标签，且明示「非权威、不拦截」
import { dueDiligenceTag } from '@/lib/bossclaw/companyDueDiligence';
import { meetsHrActivityFilter, HR_ACTIVITY_FILTER_LABEL } from '@/lib/bossclaw/hrActivity';
import { detectInterviewMode } from '@/lib/bossclaw/interviewMode';
import { detectWorkSchedule } from '@/lib/bossclaw/workSchedule';
import { buildSearchQueue, type SearchQueueItem } from '@/lib/bossclaw/searchUrl';
import { buildPlatformSearchQueue, bossCriteriaFromQueueItem, describePlatformCriteria, type PlatformSearchQueueItem } from '@/lib/bossclaw/platformUrls';
import { collectFaultScope, platformEnabled, platformLabel, sortedEnabledPlatforms, PLATFORM_IDS, type JobPlatform } from '@/lib/bossclaw/platforms';
import {
  effectiveDailyCapFor, dailySentCountFor, isLockedOut,
  cooldownRemaining, classifyRiskCode, humanDelayMs, SAFETY_LIMITS, resolveCooldownMs, nextCooldownUntil,
} from '@/lib/bossclaw/safety';
import { sharedPacer, markDelivered, resetDeliveredSinceRest } from '@/lib/bossclaw/deliveryThrottle';
// 活跃时段 / 批次休息（**唯一权威**，详见模块头注释）：
// 操作时间戳是**服务端可见的账号级长期统计**，指纹补丁掩盖不了「24 小时无睡眠」「连续上百次不中断」
import { isWithinActiveWindow, nextActiveStartMs, formatActiveWindow, batchRestDelayMs } from '@/lib/bossclaw/activityWindow';
import { resolveCityCode, loadBossCityCodes } from '@/lib/bossclaw/searchUrl';
import { camoufoxSearch, camoufoxSend, camoufoxStatus, isCamoufoxStopCode, isCamoufoxEnvCode, type CamoufoxJob } from '@/lib/bossclaw/camoufox';
import { claimDelivery, isDeliveryClaimed, releaseDelivery } from '@/lib/bossclaw/deliveryLock';
import type { AppConfig, DirectionPlan, JobMeta, PendingItem, TaskRun, TaskStage } from '@/lib/bossclaw/types';
import { selectedDirectionItems } from '@/lib/bossclaw/directions';
import { useAutoChatStore } from '@/store/useAutoChatStore';
import { createAnalysisQueue, type AnalysisQueueStats } from '@/lib/bossclaw/analysisQueue';

const { Text } = Typography;

// 全量采集开头的队列构成日志：方向 × 关键词 × 城市 × 求职类型 → 去重后组合数（方便一眼核对“为什么是这个数量”）
function formatCollectQueueSummary(
  platform: JobPlatform,
  directionPlan: DirectionPlan | null,
  config: AppConfig,
  queueLength: number,
): string {
  const locations = config.targetLocations?.filter(Boolean).length ? config.targetLocations.filter(Boolean) : ['全国'];
  const employmentTypes = config.employmentTypes?.filter(Boolean).length ? config.employmentTypes.filter(Boolean) : ['不限'];
  if (config.collectWithoutKeyword) {
    return (
      `队列构成（${platformLabel(platform)}）· 无关键字采集模式（忽略投递方向关键词）：` +
      `城市 ${locations.length} 个 [${locations.join('、')}] × 求职类型 ${employmentTypes.length} 个 [${employmentTypes.join('、')}]` +
      ` → 生成 ${queueLength} 个搜索组合`
    );
  }
  const directions = selectedDirectionItems(directionPlan);
  const keywordTotal = directions.reduce((n, d) => n + d.keywords.length, 0);
  const dirText = directions.length
    ? directions
        .map((d) => `${d.name}（${d.keywords.length} 词：${d.keywords.join(' / ')}）`)
        .join('；')
    : '无启用方向';
  return (
    `队列构成（${platformLabel(platform)}）：` +
    `方向 ${directions.length} 个 [${dirText}]` +
    ` × 城市 ${locations.length} 个 [${locations.join('、')}]` +
    ` × 求职类型 ${employmentTypes.length} 个 [${employmentTypes.join('、')}]` +
    ` · 关键词合计 ${keywordTotal} 个（同 URL 自动去重）` +
    ` → 生成 ${queueLength} 个搜索组合`
  );
}

// 统一收口仍停在 running/queued 的采集任务，避免出现「任务显示进行中、工作台却没有暂停/停止按钮」的僵尸任务。
// 触发场景：用户停止、命中风控中断、采集异常抛出、应用重启 / 渲染层刷新（内存采集状态丢失）。
function settleAllCollectRuns(
  label: string,
  status: 'skipped' | 'failed' = 'skipped',
  error = '',
): void {
  const store = useDataStore.getState();
  for (const r of store.taskRuns) {
    if (!isCollectRunId(r.id)) continue;
    if (r.status !== 'running' && r.status !== 'queued') continue;
    store.updateTaskRun(r.id, {
      status,
      ...(status === 'failed' ? { stage: 'failed' as TaskStage } : {}),
      stageLabel: label,
      ...(error ? { error } : {}),
      updatedAt: Date.now(),
    });
  }
}

// 采集遇到错误 / 需要人工登录或验证时：弹原生系统对话框提醒（同一类问题 30 秒内只弹一次，避免刷屏）
const collectAlertAt: Record<string, number> = {};
function alertCollectIssue(
  key: string,
  title: string,
  message: string,
  detail?: string,
  type: 'warning' | 'error' = 'warning',
): void {
  const now = Date.now();
  if (now - (collectAlertAt[key] || 0) < 30000) return;
  collectAlertAt[key] = now;
  showSystemDialog(title, message, detail, { type });
}

// 与任务状态机对应的可跟踪阶段（webview DOM 兜底投递会回传这些阶段）
const TRACKED_STAGES: TaskStage[] = [
  'queued', 'open_job', 'open_chat', 'verify_chat_target',
  'fill_message', 'send_message', 'verify_message', 'send_resume', 'verify_result',
];

// 「沟通」阶段包含的跟踪阶段：进入这些阶段后若超过阈值无进展，则跳过当前岗位转投下一个
const COMM_PHASE_STAGES: TaskStage[] = ['open_job', 'open_chat', 'verify_chat_target'];

const STATUS_TAG: Record<string, { color: string; label: string }> = {
  pending: { color: 'default', label: '待确认' },
  approved_queue: { color: 'cyan', label: '投递中' },
  approved: { color: 'blue', label: '待投递' },
  failed: { color: 'red', label: '失败' },
  sent: { color: 'green', label: '已投递' },
  skipped: { color: 'default', label: '已跳过' },
  ignored: { color: 'default', label: '已忽略' },
};

const isJobListUrl = (url: string): boolean => {
  try {
    const p = new URL(url).pathname;
    return /^\/web\/geek\/jobs?\/?$/i.test(p) && !/\/job_detail\//i.test(p);
  } catch {
    return false;
  }
};

// 详情页判定：URL 命中岗位详情格式（job_detail 等）一律视为单个岗位，放行「加入任务」，
// 即便 webview 返回的 listCardCount>1（详情页「相关推荐」区块的卡片会被误统计）也不拦截。
const isJobDetailUrl = (url: string): boolean => /job_detail|jobdetail|\/job\/\d+/i.test(String(url || ''));

// 归一化岗位链接：详情页 URL 去掉 query（如 ?securityId=...）与 hash，统一为 …/job_detail/xxx.html 形式，
// 供「加入任务」守卫与入库使用（避免带 securityId 的完整链接干扰判定与投递）。
const normalizeJobUrl = (url: string): string => {
  const s = String(url || '');
  return isJobDetailUrl(s) ? s.split(/[?#]/)[0] : s;
};

// ===== 采集 → 任务进度 联动 =====
// 采集按「搜索组合（方向 × 关键词 × 城市 × 求职类型）」逐条执行，每条对应「任务进度」页一张任务卡片。
// 任务 id 由「平台 + 组合内容」稳定派生：同一组合重复采集只更新同一条任务，不会无限堆卡片；
// 前缀 cr_ 用于把「采集任务」与「基于投递方向新建的任务」区分开（两者共用 taskRuns 数据源）。
const COLLECT_RUN_PREFIX = 'cr_';
const collectRunId = (platform: JobPlatform, item: { keyword?: string; location?: string; employmentType?: string }): string =>
  `${COLLECT_RUN_PREFIX}${platform}_${[item.keyword, item.location, item.employmentType]
    .map((v) => String(v || '').trim().toLowerCase())
    .join('_')}`;
const isCollectRunId = (id: string): boolean => String(id || '').startsWith(COLLECT_RUN_PREFIX);

/** 一次全量采集的批次 ID（形如 cb_<platform>_<启动时间戳>，任务进度页据此聚合展示） */
const newCollectBatchId = (platform: JobPlatform): string => `cb_${platform}_${Date.now()}`;

// 采集单组合实时进度写入：任务页子项进度条随页内事件（列表就绪 / 逐卡滚动 / 点击 / 完成）实时推进。
// 节流 500ms 且只前进不后退，避免高频回传把 200+ 任务卡持久化写爆。
const collectProgressMarks = new Map<string, { at: number; pct: number }>();
function writeCollectRunProgress(runId: string, pct: number, stageLabel?: string, force = false): void {
  if (!runId) return;
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const now = Date.now();
  const mark = collectProgressMarks.get(runId);
  if (!force && mark && (now - mark.at < 500 || clamped <= mark.pct)) return;
  collectProgressMarks.set(runId, { at: now, pct: clamped });
  useDataStore.getState().updateTaskRun(runId, {
    progress: clamped,
    ...(stageLabel ? { stageLabel } : {}),
  });
}

/** 全量采集开头先把本次队列的全部搜索组合按「排队中」登记到同一批次，任务页可立即显示 0/N 总进度。 */
function registerCollectBatch(
  platform: JobPlatform,
  queue: Array<{
    directionId?: string;
    directionName?: string;
    directionPriority?: number;
    directionScore?: number;
    keyword?: string;
    location?: string;
    employmentType?: string;
  }>,
  batchId: string,
): void {
  const store = useDataStore.getState();
  const now = Date.now();
  const existingById = new Map(store.taskRuns.map((r) => [r.id, r]));
  const runs: TaskRun[] = queue.map((item) => {
    const id = collectRunId(platform, item);
    const existing = existingById.get(id);
    return {
      ...(existing || {}),
      id,
      createdAt: existing?.createdAt || now,
      directionId: item.directionId,
      directionName: item.directionName || '采集',
      directionPriority: item.directionPriority ?? 0,
      directionScore: item.directionScore ?? 0,
      keyword: item.keyword,
      location: item.location,
      employmentType: item.employmentType,
      status: 'queued',
      stage: 'queued',
      progress: 0,
      stageLabel: '排队中（等待执行）',
      processed: 0,
      discovered: 0,
      analyzed: 0,
      failed: 0,
      attempts: existing?.attempts || 0,
      error: '',
      collectBatchId: batchId,
      updatedAt: now,
    } as unknown as TaskRun;
  });
  store.upsertTaskRunsMany(runs);
}

/**
 * 定向采集过滤（「任务进度」页点「开始/继续」重跑单个搜索组合时使用）：
 * runIds 为空/缺省 = 原样返回（整批采集）；否则只保留 runId 命中项。
 */
const filterQueueByRunIds = <T extends { keyword?: string; location?: string; employmentType?: string }>(
  platform: JobPlatform,
  queue: T[],
  runIds?: string[]
): T[] => {
  if (!runIds?.length) return queue;
  const wanted = new Set(runIds);
  return queue.filter((item) => wanted.has(collectRunId(platform, item)));
};

/** 从定向 runId 反推目标平台（runId 形如 cr_<platform>_…，平台名不含下划线，parts[1] 即平台）。 */
const platformsFromRunIds = (runIds: string[]): JobPlatform[] => {
  const found = new Set<JobPlatform>();
  for (const id of runIds) {
    const p = String(id).split('_')[1] as JobPlatform;
    if (PLATFORM_IDS.includes(p)) found.add(p);
  }
  return [...found];
};

// ===== 无关键字采集（随机岗位推荐）展示与提醒口径 =====
// 该模式由「设置 → 搜索采集范围控制 → 无关键字采集」开启：采集 URL 只去掉 query（关键词），
// 城市 / 求职类型 / 经验 / 学历 / 薪资 / 公司规模仍按用户设置保留，岗位由平台按账号内的求职意向推荐。
const RANDOM_KEYWORD_LABEL = '随机推荐';
/** 日志 / 提示中统一的关键词口径：空关键词不显示为空引号，而显示「随机推荐」 */
const keywordLabel = (keyword?: string): string => String(keyword || '').trim() || RANDOM_KEYWORD_LABEL;
/** 无关键字采集前置提醒（该模式下每次启动采集都会记一条日志，并在岗位进度卡内常驻显示） */
const NO_KEYWORD_SETUP_REMINDER =
  '无关键字采集：岗位由平台按你账号内的求职意向推荐，请先在 BOSS 直聘（网页 / App）内完善在线简历与求职意向，否则可能采到不相关岗位或空结果';
/** BOSS 在线简历 / 求职意向页（提醒条上的直达入口） */
const BOSS_RESUME_URL = 'https://www.zhipin.com/web/geek/resume';

const LogStream = memo(function LogStream() {
  const logs = useRuntimeLogsStore((s) => s.logs);
  const formattedLogs = useMemo(() => {
    // 审查 #96：key 必须用**稳定 id**（store 在写入时生成）。原实现用 `${l.time}-${i}`，
    // 而 i 是 slice(-80) 窗口内的下标 —— 每来一条新日志整个窗口位移、所有 key 变化，
    // 使已 memo 的 LogItem 全量重挂载（大列表下可见的滚动卡顿 + 丢失 DOM 复用）。
    // 历史持久化数据可能缺 id（旧版本写入），此时才回落 `时间-窗口下标`。
    return logs.slice(-80).map((l, i) => ({
      id: l.id || `${l.time}-${i}`,
      time: typeof l.time === 'number' ? new Date(l.time).toLocaleTimeString() : String(l.time),
      level: l.level || 'info',
      msg: l.msg,
    }));
  }, [logs]);

  return (
    <LogConsole
      logs={formattedLogs}
      title="消息与日志"
      maxHeight={220}
      className="wb-log-console"
    />
  );
});

// ===== 福利标签正则常量（P5-03）=====
// computeWelfareTag 渲染期逐卡执行，原 51 条正则字面量内联在函数体内（每卡多次编译）；
// 提到模块级一次编译，行为完全不变。
const WF_WORK_GOOD: Array<readonly [string, RegExp]> = [
  ['双休', /双休|周末双休|做五休二|朝九晚五|周末休息|8小时工作制|五天制/],
];
const WF_WORK_MID: Array<readonly [string, RegExp]> = [
  ['大小周', /大小周|双单休/],
  ['轮休', /轮休/],
];
const WF_WORK_BAD: Array<readonly [string, RegExp]> = [
  ['单休', /单休|做六休一|六天制/],
];
const WF_INSURE: Array<readonly [string, RegExp]> = [
  ['六险二金', /六险二金|九险二金/],
  ['六险一金', /六险一金/],
  ['五险一金', /五险一金/],
  ['三险一金', /三险一金/],
  ['住房公积金', /住房公积金/],
  ['公积金', /公积金/],
  ['补充医疗', /补充医疗|补充商业保险/],
  ['补充养老', /补充养老|企业年金/],
  ['五险', /[五5]险/],
];
const WF_FULL_INS = /六险二金|六险一金|五险一金|三险一金/;
const WF_FUND = /住房公积金|公积金/;
const WF_BENEFIT: Array<readonly [string, RegExp]> = [
  ['多薪', /(?:13|14|15|16)薪|年底双薪|十三薪/],
  ['年终奖', /年终奖/],
];
const WF_TRAP: Array<readonly [string, RegExp]> = [
  ['弹性工作', /弹性工作|弹性工时|弹性上下班|不定时工作制|不固定工时/],
  ['高提成', /高提成|上不封顶/],
  ['底薪加提成', /底薪\s*[加和]?\s*提成|底薪提成/],
  ['有责底薪', /有责底薪/],
  ['无责底薪', /无责底薪/],
  ['期权', /期权|股权激励/],
  ['分红', /项目分红|事业合伙人|分红/],
  ['收费/押金', /押金|培训费|岗前培训|服装费|保证金|实训|先交|先付费/],
  ['试岗', /无薪试岗|试岗/],
  ['管培生', /管培生/],
  ['储备干部', /储备干部/],
  ['保录/直签', /保录|直签/],
  ['抗压/吃苦', /抗压能力强|能吃苦耐劳/],
  ['无偿加班', /无偿加班|加班文化|强制加班|经常加班|加班较多|加班严重|加班多/],
  ['狼性/末位淘汰', /狼性文化|末位淘汰|末尾淘汰/],
  ['试用期不缴社保', /试用期不缴|试用期无社保|不缴社保|转正才缴/],
  ['长期试用期', /试用期\s*(?:[6-9]\d*|1[0-9]|一年|1年|半年)\s*个?月?/],
  ['长期出差/驻场', /长期出差|频繁出差|出差频繁|驻场/],
  ['无薪实习', /无薪实习|无工资实习|不给实习工资/],
  ['就业歧视', /限男性|限女性|限35岁|已婚已育优先|未婚未育优先/],
];

// 从简历中心招呼语中挑一条与岗位最匹配的
function pickGreetingForJob(job: JobMeta | undefined | null, greetings: string[]): { greeting: string; index: number; score: number } {
  if (!Array.isArray(greetings) || !greetings.length) return { greeting: '', index: -1, score: 0 };
  const title = String(job?.title || '').toLowerCase();
  const skills = Array.isArray(job?.skills) ? job.skills.join(' ').toLowerCase() : '';
  const haystack = `${title} ${skills}`;
  let bestIndex = 0;
  let bestScore = -1;
  for (let i = 0; i < greetings.length; i += 1) {
    const g = String(greetings[i] || '').trim();
    if (!g) continue;
    const keywords = g.match(/[\u4e00-\u9fa5]{2,6}/g) || [];
    let score = 0;
    for (const kw of keywords) if (haystack.includes(kw)) score += 1;
    if (score > bestScore) { bestScore = score; bestIndex = i; }
  }
  return { greeting: String(greetings[bestIndex] || '').trim(), index: bestIndex, score: bestScore };
}

export default function Workbench() {
  const profile = useDataStore((s) => s.profile);
  const pending = useDataStore((s) => s.pending);
  const addPendingItem = useDataStore((s) => s.addPendingItem);
  const updatePending = useDataStore((s) => s.updatePending);
  const setPending = useDataStore((s) => s.setPending);
  const removePending = useDataStore((s) => s.removePending);
  const removePendingMany = useDataStore((s) => s.removePendingMany);
  const addLog = useRuntimeLogsStore((s) => s.addLog);
  const recomputeStats = useDataStore((s) => s.recomputeStats);
  // 采集任务联动：与「任务进度」页共用 taskRuns（采集时写入，任务进度页实时出现卡片）
  const taskRuns = useDataStore((s) => s.taskRuns);
  const upsertTaskRun = useDataStore((s) => s.upsertTaskRun);
  const updateTaskRun = useDataStore((s) => s.updateTaskRun);
  const config = useSettingsStore((s) => s.config);
  const autoAssist = useAppStore((s) => s.autoAssist);
  const setAutoAssist = useAppStore((s) => s.setAutoAssist);
  const browserLoginRequest = useAppStore((s) => s.browserLoginRequest);
  const clearBrowserLogin = useAppStore((s) => s.clearBrowserLogin);
  const setRoute = useAppStore((s) => s.setRoute);
  // ===== 三栏自由布局（2026-12-21）：中栏（任务清单）/ 右栏（详情·浏览器）可拖拽缩放、折叠、最大化 =====
  // 只改前端展示：不卸载 Workbench / BrowserView，不重置 webview 的 src/ref；
  // 右栏折叠时用「绝对定位 + visibility:hidden + 冻结宽度」保持 <webview> 尺寸不变，
  // 避免页面重排影响正在执行的投递/采集任务（与 .workbench-host 后台态同机制）。
  const tasksWidth = useAppStore((s) => s.tasksWidth);
  const panelMaximized = useAppStore((s) => s.panelMaximized);
  const setPanelMaximized = useAppStore((s) => s.setPanelMaximized);
  const togglePanelMaximized = useAppStore((s) => s.togglePanelMaximized);
  const tasksCollapsed = useAppStore((s) => s.tasksCollapsed);
  const setTasksCollapsed = useAppStore((s) => s.setTasksCollapsed);
  const detailCollapsed = useAppStore((s) => s.detailCollapsed);
  const setDetailCollapsed = useAppStore((s) => s.setDetailCollapsed);
  const workbenchRef = useRef<HTMLDivElement>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const tasksDragRef = useRef<{ startX: number; startW: number; lastW: number } | null>(null);
  // 右栏折叠前宽度（用于冻结 webview 尺寸，避免页面重排）
  const rightWidthRef = useRef(0);

  // 中栏宽度变量 --wb-tasks-w：拖拽期间直接改 DOM 变量，松手才提交 store（避免每帧重渲染整页）
  useLayoutEffect(() => {
    workbenchRef.current?.style.setProperty('--wb-tasks-w', `${tasksWidth}px`);
  }, [tasksWidth]);

  // 持续记录右栏当前宽度（折叠瞬间读取，作为冻结宽度）
  useEffect(() => {
    const el = rightPaneRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (useAppStore.getState().detailCollapsed) return;
      const w = el.getBoundingClientRect().width;
      if (w > 0) rightWidthRef.current = w;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 折叠右栏时把冻结宽度写到 --wb-detail-freeze-w（layout effect 在绘制前执行，无闪烁）
  useLayoutEffect(() => {
    const wb = workbenchRef.current;
    if (!wb) return;
    if (detailCollapsed) {
      const fallback = Math.max(LAYOUT_LIMITS.tasksMin, Math.round(wb.clientWidth * 0.6));
      const w = Math.round(rightWidthRef.current) || fallback;
      wb.style.setProperty('--wb-detail-freeze-w', `${w}px`);
    } else {
      wb.style.removeProperty('--wb-detail-freeze-w');
    }
  }, [detailCollapsed]);

  const handleTasksResizeStart = useCallback((clientX: number) => {
    const wb = workbenchRef.current;
    const st = useAppStore.getState();
    const wasCollapsed = st.tasksCollapsed;
    const wasDetailCollapsed = st.detailCollapsed;
    // 折叠态 / 最大化态下拖分隔条 = 先恢复常规布局再接上鼠标
    if (wasCollapsed) st.setTasksCollapsed(false);
    if (wasDetailCollapsed) st.setDetailCollapsed(false);
    if (st.panelMaximized === 'tasks') st.setPanelMaximized(null);
    const center = wb?.querySelector<HTMLElement>('.workbench-center');
    const startW = wasCollapsed || wasDetailCollapsed
      ? st.tasksWidth
      : (center?.getBoundingClientRect().width ?? st.tasksWidth);
    tasksDragRef.current = { startX: clientX, startW, lastW: Math.round(startW) };
  }, []);

  const handleTasksResize = useCallback((clientX: number) => {
    const wb = workbenchRef.current;
    const d = tasksDragRef.current;
    if (!wb || !d) return;
    // 右栏至少留 320px（窗口过窄时以 tasksMin 兜底，绝不把中栏压成 0）
    const maxByRoom = wb.clientWidth - LAYOUT_LIMITS.tasksMin;
    const max = Math.max(LAYOUT_LIMITS.tasksMin, Math.min(LAYOUT_LIMITS.tasksMax, maxByRoom));
    const raw = d.startW + (clientX - d.startX);
    const w = Math.round(Math.min(Math.max(raw, LAYOUT_LIMITS.tasksMin), max));
    d.lastW = w;
    wb.style.setProperty('--wb-tasks-w', `${w}px`);
  }, []);

  const handleTasksResizeEnd = useCallback(() => {
    const d = tasksDragRef.current;
    tasksDragRef.current = null;
    if (d) useAppStore.getState().setTasksWidth(d.lastW);
  }, []);

  const handleTasksResizeReset = useCallback(() => {
    useAppStore.getState().setTasksWidth(LAYOUT_LIMITS.tasksDefault);
  }, []);
  const directionPlan = useDataStore((s) => s.directionPlan);
  // 定时任务「采集」请求（调度器置位，常驻本组件消费后清除；携带目标平台）
  const collectRequest = useScheduleStore((s) => s.collectRequest);
  const [running, setRunning] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [applyStage, setApplyStage] = useState<TaskStage | null>(null);
  const [filter, setFilter] = useState('all');
  const [showIgnored, setShowIgnored] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [jobsExpanded, setJobsExpanded] = useState(false);
  /** 正在「重新生成招呼语」的岗位 id（卡片内按钮 loading，避免并发点） */
  const [regeneratingId, setRegeneratingId] = useState('');
  const webviewApi = useRef<WebviewApi | null>(null);
  // P02：岗位解析请求的去重占位。extractLock 拒绝并发点击；seq token 让超时兜底不会串到新请求。
  const pendingExtract = useRef<{ resolve: (job: JobMeta) => void; seq: number } | null>(null);
  const extractSeq = useRef(0);
  const extractTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const extractLock = useRef(false);
  const searchTriggered = useRef(false);
  const runNextRef = useRef<() => void>(() => {});
  const activeTabRef = useRef<string | null>(null);
  const commStuckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // BOSS DOM 投递结果等待槽：runNext 打开岗位下发 start-apply 后挂起，等 handleApplyStage 回写终态
  // （verify_result→success / risk / failed / external→skip），避免 fire-and-forget 造成 runNext 反复重入与日志重复。
  const domWaitRef = useRef<((mode: 'success' | 'risk' | 'failed' | 'skip' | 'timeout' | 'continue_chat' | 'aborted', payload: any, tabId?: string) => void) | null>(null);
  /** 手动暂停信号：置真后，仍在等「岗位间隔 / 页面就绪」的通道必须在沟通动作下发前退出。
   *  每次 runNext 选中新岗位时复位（见 runNext）；不复位会让暂停后的下一次启动也被拦下。 */
  const deliveryAbortRef = useRef(false);
  /** 是否有投递通道正在执行（页面已打开、等终态回传）。
   *  暂停时**不能**清 activeId：handleApplyStage 以 activeId 为事件路由键，清空会丢弃页内回传，
   *  该岗位只能等兜底超时 → 被误判「投递失败」（用户实测现象）。收口由通道自身负责。 */
  const deliveryInFlightRef = useRef(false);
  // 最近一次记录的投递阶段（用于进度日志去重：同一阶段反复回传时只记一条，避免刷屏）
  // 'navigating' 只用于进度日志去重（不是 TaskStage，不驱动状态机）
  const lastApplyStageRef = useRef<TaskStage | 'navigating' | ''>('');
  // P01：runNext 互斥守卫。只允许一个投递循环在途；执行中再有触发则排队，结束后续跑。
  // 解决多入口（running effect / handleDelivered / 失败分支 / 采集）并发进入 runNext，
  // 造成 activeId/applyStage 相互覆盖、看门狗绑错、waitForSlot 并发等待者超发动作预算的问题。
  const runNextLock = useRef(false);
  const runNextQueued = useRef(false);

  // ===== 可视化采集状态（对齐 job-claw-main：逐卡片平滑滚动 + 高亮 + 点击展开详情）=====
  const [visualCollecting, setVisualCollecting] = useState(false);
  const [visualPaused, setVisualPaused] = useState(false);
  const [visualItem, setVisualItem] = useState<{ index: number; total: number; title: string; company: string; status: string; phase: string }>({
    index: 0, total: 0, title: '', company: '', status: '', phase: '',
  });
  const visualActiveRef = useRef(false);
  const visualTabRef = useRef('');
  // ===== 风控弹框（唯一界面入口）=====
  // 命中风控时日志滚动区基本不会被看到（窗口可能在托盘 / 用户在看别的页），而风控升级是分钟级的，
  // 所以必须有一个挡在前面的弹框 + 系统通知（见 riskAlert.ts / components/RiskAlertModal）。
  const [riskAlert, setRiskAlert] = useState<RiskAlert | null>(null);
  /** 触发风控的标签页：弹框主按钮据此把用户切到「被拦的那一页」去验滑块 */
  const riskTabRef = useRef('');
  const collectDoneResolve = useRef<(() => void) | null>(null);
  /** 当前正在采集的搜索组合 runId（页内 collect-progress 回传时据此实时刷新该组合进度条） */
  const activeCollectRunRef = useRef('');
  // P09：collect-progress 高频回传 → rAF 节流 setVisualItem，避免逐条进度整页重渲染
  const visualItemBufRef = useRef<{ index: number; total: number; title: string; company: string; status: string; phase: string }>({ index: 0, total: 0, title: '', company: '', status: '', phase: '' });
  const visualsRafRef = useRef<number | null>(null);
  // 每批采集是否已打过「列表就绪」日志（webview 对每个搜索组合/重试都会发 list-ready，只取首个，避免刷屏）
  const collectListReadyLoggedRef = useRef(false);
  // 本次会话已处理过的岗位 URL（无论入库还是被跳过），避免同一卡片被采集循环重复 analyze/打重复日志
  const ingestedSeenRef = useRef<Set<string>>(new Set());
  // 可视化采集：该平台未登录 / 登录态已失效（由页内 loginWallDetected() 回传 login-required）。
  // 属「平台级」故障 —— 只收口本平台本批剩余搜索组合，其余平台照常采集（与 collectFaultScope 口径一致）。
  const visualLoginBlockedRef = useRef('');
  // 采集岗位福利后台补全（对齐「加入任务」同源 card.json welfareList），异步执行不阻塞采集循环
  const enrichWelfareRef = useRef<(id: string, job: JobMeta) => void>(() => {});
  // 采集 AI 分析有界并发队列：可视化采集对每张卡片 fire-and-forget 调 ingestJob，而单次
  // analyzeJob（LLM 评分）常需 10-45s，远慢于采集滚动节奏（默认 1.5s/卡），且 LLM 缓存只对
  // 「完全相同 key」去重、不同岗位不可合并 → 不控并发会无界堆积 LLM 请求（易触发上游限流）。
  // 这里把突发放进受控队列（默认并发 3，config.analysisConcurrency 可调，1-8），
  // 并订阅计数供 UI 展示「分析中 / 排队中」；手动「加入任务」路径有 P02 单解析锁，不经过此队列。
  const analysisQueueRef = useRef<ReturnType<typeof createAnalysisQueue> | null>(null);
  const [analysisStats, setAnalysisStats] = useState<AnalysisQueueStats>({ running: 0, queued: 0 });
  useEffect(() => {
    const cfg = useSettingsStore.getState().config;
    const q = createAnalysisQueue(Number(cfg.analysisConcurrency) || 3);
    analysisQueueRef.current = q;
    const off = q.onChange(setAnalysisStats);
    return () => {
      off();
      q.dispose();
      analysisQueueRef.current = null;
    };
  }, []);
  // 跳过日志合并：连续同因跳过只打一条，切换原因时再补「同类跳过 ×N」，避免刷屏
  const lastSkipLogRef = useRef<{ msg: string; count: number } | null>(null);
  // 包 useCallback：它被 addSkipLogOnce 与 ingestJob 两个 useCallback 引用，
  // 普通函数每渲染换引用会让这两者的依赖恒变（等于没缓存）。
  const flushLastSkipLog = useCallback(() => {
    const cur = lastSkipLogRef.current;
    if (!cur) return;
    if (cur.count > 1) addLog('info', `${cur.msg}（同因跳过 ×${cur.count}）`);
    lastSkipLogRef.current = null;
  }, [addLog]);
  const addSkipLogOnce = useCallback((level: LogLevel, msg: string) => {
    const cur = lastSkipLogRef.current;
    if (cur && cur.msg === msg) { cur.count += 1; return; }
    flushLastSkipLog();
    lastSkipLogRef.current = { msg, count: 1 };
    addLog(level, msg);
  }, [addLog, flushLastSkipLog]);

  // ===== Camoufox 隐身采集（可选增强）=====
  const [cfxCollecting, setCfxCollecting] = useState(false);
  const cfxActiveRef = useRef(false);

  // ===== 多平台适配：当前搜索/采集平台（多选；至少保留一个；仅显示已启用平台，按平台优先级排序）=====
  const enabledPlatforms = useMemo<JobPlatform[]>(() => sortedEnabledPlatforms(config), [config]);
  const [searchPlatforms, setSearchPlatforms] = useState<JobPlatform[]>(() => {
    const enabled = sortedEnabledPlatforms(config);
    return enabled.length ? [enabled[0]] : ['boss'];
  });
  // 用户全部取消/所选平台全部被禁用时，自动回填第一个已启用平台，保证至少有一个
  const handleSearchPlatformsChange = useCallback((vals: JobPlatform[]) => {
    if (!vals.length) {
      const first = sortedEnabledPlatforms(config)[0];
      if (first) {
        message.info(`至少选择一个平台，已自动回填到「${platformLabel(first)}」`);
        setSearchPlatforms([first]);
      } else {
        setSearchPlatforms([]);
      }
      return;
    }
    setSearchPlatforms(vals);
  }, [config]);
  useEffect(() => {
    // 设置页关闭了某些平台 → 从已选项里剔除失效项
    const filtered = searchPlatforms.filter((p) => platformEnabled(config, p));
    if (filtered.length !== searchPlatforms.length) {
      if (filtered.length === 0) {
        const first = sortedEnabledPlatforms(config)[0];
        setSearchPlatforms(first ? [first] : []);
      } else {
        setSearchPlatforms(filtered);
      }
    }
  }, [config, searchPlatforms]);

  // ===== 防封号：限速器 + 投递节奏 =====
  // 限速器（pacer）与「连续投递计数」**不在本组件持有一份**：二者都是账号级保护，必须与
  // 「自动沟通」引擎共享同一实例，否则并行运行时速率上限翻倍、批次休息间隔翻倍（见审查 #73）。
  const lastDeliveryAt = useRef(0);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  useEffect(() => { recomputeStats(); }, [pending, recomputeStats]);

  // P09：卸载时取消未执行的 rAF，避免卸载后 setState
  useEffect(() => () => {
    if (visualsRafRef.current != null) cancelAnimationFrame(visualsRafRef.current);
  }, []);

  // 启动/刷新时清理「僵尸采集任务」：应用重启、渲染层刷新或上次采集中断后，持久化的 cr_ 任务可能仍停在
  // running/queued，而内存里的采集状态已丢失（界面不显示暂停/停止按钮，任务进度页又拒绝删除）。
  // 工作台在 App 启动即常驻挂载，此时不可能有采集在跑 → 统一收口为失败，允许用户重新采集或删除。
  useEffect(() => {
    settleAllCollectRuns(
      '已中断（上次采集未完成）',
      'failed',
      '上次采集未正常结束（应用重启 / 刷新 / 采集中断），可点「开始」重新采集，或删除该任务',
    );
  }, []);

  const ensureBossLogin = async (): Promise<boolean> => {
    // CloakBrowser 使用独立浏览器 profile，persist:bossclaw 里的 cookie 探测对它无效；
    // 是否登录以页面自身 page-status.loginWall 为准（waitTabReady 命中 reason='login' 即收口）。
    // 否则会出现「Cloak 页面已登录、却因 Electron 会话没 cookie 被拦下」的假未登录。
    if (useSettingsStore.getState().config.engineMode === 'cloak') return true;
    let v = useAppStore.getState().bossLoggedIn;
    if (v !== true) {
      // 权威复核：缓存态可能因「DOM 误报 / 启动时序」停留在 false，现场重读 wt2 cookie 再定
      try { v = await checkBossLogin(); useAppStore.getState().setBossLoggedIn(v); } catch { v = false; }
    }
    if (v) return true;
    message.warning(v === false ? '请先在右侧浏览器登录 BOSS 直聘，未登录不能启动' : '正在检测 BOSS 登录状态，请稍候再试');
    return false;
  };

  // ===== 投递前登录门禁（多平台适配）=====
  // 只检查「队列里真实要投递」的平台登录态（cookie 权威探测，App.tsx 每 10s 心跳刷新 platformLogins），
  // 不再拿 BOSS 登录态去拦截智联/猎聘/51job 的投递（此前投递智联也会提示「请先在右侧浏览器登录 BOSS 直聘」）。
  // 仅提示不阻断：实际投递以各平台页面自身的登录墙探测为准（deliverNonBoss / waitTabReady 的 reason='login'）。
  const warnPendingPlatformLogins = useCallback(() => {
    const data = useDataStore.getState();
    const platforms = new Set<JobPlatform>();
    for (const p of data.pending) {
      if (p.status === 'approved' || p.status === 'approved_queue') {
        platforms.add(String(p.job?.platform || 'boss') as JobPlatform);
      }
    }
    if (!platforms.size) return;
    const logins = useAppStore.getState().platformLogins;
    // 按平台优先级顺序提示（PLATFORM_IDS 即优先级序），先拦最靠前的未登录平台
    for (const pf of PLATFORM_IDS) {
      if (!platforms.has(pf)) continue;
      const st = logins[pf];
      if (st === false) {
        message.warning(`请先在右侧浏览器登录 ${platformLabel(pf)}，未登录不能启动`);
      } else if (st == null) {
        message.warning(`正在检测 ${platformLabel(pf)} 登录状态，请稍候再试`);
      }
    }
  }, []);

  // ===== 监听全局 autoAssist，自动启停 =====
  useEffect(() => {
    if (autoAssist) {
      const cfg = useSettingsStore.getState().config;
      if (isLockedOut(cfg)) {
        message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg) / 60000)} 分钟），暂不能启动投递`);
      }
      warnPendingPlatformLogins();
      if (!profile) message.warning('请先在简历中心生成职业画像');
      if (!directionPlan?.confirmed) message.warning('请先到「投递方向」确认方向');
      if (!running) {
        searchTriggered.current = false;
        setRunning(true);
        addLog('info', '投递已启动');
      }
    } else {
      if (running) {
        visualActiveRef.current = false;
        setVisualCollecting(false);
        setVisualPaused(false);
        cfxActiveRef.current = false;
        setCfxCollecting(false);
        setRunning(false);
        // 暂停一律置位中止信号：正在等节流/页面就绪的通道会在沟通动作下发前退出
        deliveryAbortRef.current = true;
        // 在途投递不清 activeId：页面可能仍在回传终态（清空会让回传被丢弃、误判失败）
        if (!deliveryInFlightRef.current) {
          setActiveId(null);
          setApplyStage(null);
        }
        addLog('warn', '已停止投递');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAssist, profile, directionPlan]);

  const handleJobExtracted = useCallback((job: JobMeta) => {
    const cur = pendingExtract.current;
    if (cur) {
      if (extractTimer.current) { clearTimeout(extractTimer.current); extractTimer.current = null; }
      pendingExtract.current = null;
      cur.resolve(job);
    }
  }, []);

  // 页面级登录态实时回传（配合 App.tsx 的 wt2 cookie 权威检测，登录后立即感知）。
  // 注意：页内 DOM 选择器检测在列表页/加载中/安全验证等场景会误报 false，而权威检测是主进程读 wt2 cookie（每 10s 心跳）。
  // 因此这里**只允许升级到「已登录」**，绝不因页内误报把权威已确认的 true 降回 false（降回由 App/现场复核负责）。
  const handleLoginState = useCallback((data: any) => {
    if (data && data.loggedIn === true) {
      if (useAppStore.getState().bossLoggedIn !== true) useAppStore.getState().setBossLoggedIn(true);
    }
  }, []);

  const onJoinTask = async (info: { url: string; title: string }) => {
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return; }
    const cleanUrl = normalizeJobUrl(info.url);
    if (isJobListUrl(cleanUrl)) {
      message.warning('当前是岗位列表页（含多个岗位）。请点击具体岗位进入详情页后，再点「加入任务」加入单个岗位');
      return;
    }
    // 同链接查重：记录已入队的同岗位（供解析后原地刷新或跳过重复，不直接早退，
    // 以便「已入队但信息错误」的旧卡能用本次权威解析数据自愈）
    const dupId = cleanUrl ? useDataStore.getState().pending.find((p) => jobUrlKey(p.job) === cleanUrl.toLowerCase())?.id : undefined;
    // P02：拒绝并发点击（一次只允许一个岗位解析在途），并清理上一次兜底定时器
    if (extractLock.current) {
      message.warning('正在解析上一个岗位，请稍候再点「加入任务」');
      return;
    }
    if (extractTimer.current) { clearTimeout(extractTimer.current); extractTimer.current = null; }
    extractLock.current = true;
    const seq = ++extractSeq.current;
    addLog('info', `请求解析岗位：${cleanUrl}`);
    let job: JobMeta;
    try {
      job = await new Promise<JobMeta>((resolve) => {
        pendingExtract.current = { resolve, seq };
        // 必须发给「当前激活标签」（与 info.url 所在标签一致）：send() 默认只发主/采集标签，
        // 若用户在多标签里于 detail 标签打开岗位，主标签会停留在其它页面，导致抓到错误岗位（如把本页抓成别的岗位）。
        const api = webviewApi.current;
        const tabId = api?.getActiveTabId?.() || api?.getMainTabId?.() || '';
        if (api?.sendInTab && tabId) api.sendInTab(tabId, 'extract-job');
        else api?.send('extract-job');
        extractTimer.current = setTimeout(() => {
          if (pendingExtract.current && pendingExtract.current.seq === seq) {
            pendingExtract.current.resolve({ url: cleanUrl, title: info.title || '手动添加岗位', description: '' });
            pendingExtract.current = null;
            extractTimer.current = null;
          }
        }, 10000);
      });
    } finally {
      // 兜底：解析已结束（无论成功/超时），清掉可能残留的占位与定时器，并释放并发锁
      if (extractTimer.current) { clearTimeout(extractTimer.current); extractTimer.current = null; }
      if (pendingExtract.current && pendingExtract.current.seq === seq) pendingExtract.current = null;
      extractLock.current = false;
    }

    if (!isJobDetailUrl(cleanUrl) && ((job as any).isListPage || (job as any).listCardCount > 1)) {
      message.warning('当前是岗位列表页（含多个岗位）。请点击具体岗位进入详情页后，再点「加入任务」加入单个岗位');
      return;
    }
    // 归一后再入库：job.url 也可能带 securityId 等 query，统一精简为 …/job_detail/xxx.html
    job = { ...job, url: normalizeJobUrl(job.url || cleanUrl) };
    const runId = `task_${Date.now().toString(36)}`;
    // 同链接查重：已入队的同岗位对象（供「快路径跳过 + 自愈/刷新」共用，避免重复查找）。
    // 链接不同但命中软匹配（弱身份哈希兜底 vs 真实链接的同一岗位）时也按已存在处理，
    // 让弱身份旧卡能借本次权威解析自愈补齐（与 store sameJobSoft 口径一致）。
    const pendingNow = useDataStore.getState().pending;
    const dup = dupId
      ? pendingNow.find((p) => p.id === dupId && jobUrlKey(p.job) === cleanUrl.toLowerCase())
      : pendingNow.find((p) => sameJobSoft(job, p.job));

    const cfg = useSettingsStore.getState().config;
    const hrFilter = cfg.hrActivityFilter || 'any';
    if (hrFilter !== 'any' && !meetsHrActivityFilter(job.hrActive, hrFilter)) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: `HR 活跃度「${String(job.hrActive || '未识别').trim()}」不满足设定阈值「${HR_ACTIVITY_FILTER_LABEL[hrFilter]}」，已跳过` });
      addLog('info', `已跳过：${job.title || job.url}（HR 活跃度不满足阈值）`);
      recomputeStats();
      return;
    }
    if (cfg.excludeHeadhunters && job.isHeadhunter) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: '该岗位为猎头发布，已按「排除猎头」跳过' });
      addLog('info', `已跳过：${job.title || job.url}（猎头岗位）`);
      recomputeStats();
      return;
    }
    if (isLocationExcluded(job.location, cfg)) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: `岗位所在地「${String(job.location || '未知').trim()}」命中「城市反选」排除规则，已跳过` });
      addLog('info', `已跳过：${job.title || job.url}（城市反选排除）`);
      recomputeStats();
      return;
    }
    const bl = isCompanyExcluded(job, cfg);
    if (bl.excluded) {
      addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: bl.reason });
      addLog('info', `已跳过：${job.title || job.url}（${bl.reason}）`);
      recomputeStats();
      return;
    }
    // JD 截止日期已过（确定性过滤）：与 ingestJob 同口径（jobExpiry.ts 唯一权威），
    // 让「加入任务」这条不经 ingestJob 的入口也被拦截，避免过期岗位绕过设置进队列。
    if (isExpiryFilterEnabled(cfg, job.platform, PLATFORM_EXPIRY_DEFAULT[String(job.platform || '')] ?? false)) {
      const exp = checkJobExpiry(job);
      if (exp.expired) {
        addPendingItem({ id: runId, runId, job, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: exp.reason });
        addLog('info', `已跳过：${job.title || job.url}（${exp.reason}）`);
        recomputeStats();
        return;
      }
    }
    const imFilterM = cfg.interviewModeFilter || 'any';
    if (imFilterM !== 'any') {
      const modeM = detectInterviewMode(job);
      if (modeM !== 'unknown' && modeM !== imFilterM) {
        const requiredM = modeM === 'offline' ? '线下' : '线上';
        const wantedM = imFilterM === 'online' ? '线上' : '线下';
        addPendingItem({ id: runId, runId, job: { ...job, interviewMode: modeM }, status: 'skipped', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '', error: `岗位要求${requiredM}面试，与设定的「仅${wantedM}」冲突，已跳过` });
        addLog('info', `已跳过：${job.title || job.url}（要求${requiredM}面试）`);
        recomputeStats();
        return;
      }
    }

    // 快路径：该岗位已入队，且旧卡完整、本次解析也完整且字段一致 → 立即提示已存在，
    // 跳过冗余的 AI 分析（避免重复消耗 LLM 调用与等待，也让「已存在」提醒即时可见）。
    if (dup) {
      const oldF = dup.job || {};
      if (
        oldF.title && oldF.company && oldF.location && oldF.salary
        && job.title && job.company && job.location && job.salary
        && oldF.title === job.title && oldF.company === job.company && oldF.salary === job.salary && oldF.location === job.location
      ) {
        message.info('该岗位已在队列中');
        addLog('info', '该岗位已在队列中，信息一致，跳过重复加入');
        recomputeStats();
        return;
      }
    }

    // 新岗位解析无任何有效元信息（公司/地点/薪资全缺，即「待补全」态）：不入队、明确提示。
    // 避免直接生成无法投递的「信息补全」卡（解析失败多为页面未加载完成/未登录/被风控拦截，页面正常后重试即可）。
    if (!dup && !job.company && !job.location && !job.salary) {
      const diag = (job as any).parseDiag || (job as any).error || '';
      message.warning('岗位信息解析不全（页面可能未加载完成或需先登录）。请确认已打开岗位详情页、页面加载完成后重新点「加入任务」');
      addLog('warn', `解析信息不全，未加入队列：${job.title || job.url}${diag ? `（${String(diag).slice(0, 220)}）` : ''}`);
      recomputeStats();
      return;
    }

    // 用工类型（兼职/实习/全职）本地确定性识别后随岗位入库：卡片展示 + AI 输入共用同一口径
    const jobMeta = withJobEmployment(job);
    try {
      addLog('info', `AI 正在分析岗位：${job.title || job.url}`);
      const customGreetingPrompt = useDataStore.getState().greetingPrompt;
      const analysis = await analyzeJob(jobMeta, profile, useDataStore.getState().resumeText, config, config.model, customGreetingPrompt || undefined);
      const item = makePendingItem(jobMeta, analysis, analysis.greeting, runId);
      // 同链接查重+自愈：若该岗位已入队，绝不叠卡，且一律提醒「已在队列」。
      // 信息处置三原则：
      //  1) 本次解析不全（提取失败/10s 超时兜底/风控码）且旧卡完整 → 保留旧卡完整信息，绝不降级成「补全」；
      //  2) 旧卡「信息不全」（公司/地点/薪资任一缺失，即待补全态）且本次解析完整 → 用本次权威解析原地自愈补齐；
      //  3) 新旧都完整但字段不一致 → 以本次详情页权威解析刷新（避免旧卡信息不对却永不自愈）。
      if (dup) {
        const old = dup.job || {};
        const oldIncomplete = !old.title || !old.company || !old.location || !old.salary;
        const newIncomplete = !job.title || !job.company || !job.location || !job.salary;
        const fieldsSame = old.title === job.title && old.company === job.company && old.salary === job.salary && old.location === job.location;
        if (newIncomplete && !oldIncomplete) {
          // 新解析不全 + 旧卡完整：保留旧卡，仅提醒已存在（禁止把完整信息降级为补全）
          message.info('该岗位已在队列中');
          addLog('info', `该岗位已在队列中，保留原完整信息（本次解析信息不全，不覆盖）：${old.title || old.company || '岗位'}`);
          recomputeStats();
          return;
        }
        if (newIncomplete) {
          // 新旧都信息不全：不覆盖，仅提醒已存在（补全仍需重新「加入任务」等解析成功）
          message.info('该岗位已在队列中');
          addLog('info', '该岗位已在队列中（新旧解析均信息不全），跳过重复加入');
          recomputeStats();
          return;
        }
        if (oldIncomplete) {
          // 旧卡不全 + 本次解析完整：原地自愈补齐
          setPending(useDataStore.getState().pending.map((p) => (p.id === dup.id ? { ...p, job: jobMeta, analysis, deliveryGreeting: String(analysis.greeting || p.deliveryGreeting || '').trim() } : p)));
          message.success('该岗位已在队列中，已补齐公司/地点/薪资信息');
          addLog('info', `已补齐同链接旧卡信息：${job.title || ''}（原：${old.title || old.company || '未知'}）`);
          recomputeStats();
          return;
        }
        if (!fieldsSame) {
          // 新旧都完整但字段不一致：以本次详情页权威解析刷新
          setPending(useDataStore.getState().pending.map((p) => (p.id === dup.id ? { ...p, job: jobMeta, analysis, deliveryGreeting: String(analysis.greeting || p.deliveryGreeting || '').trim() } : p)));
          message.info('该岗位已在队列中，已刷新为最新信息');
          addLog('info', `已刷新同链接旧卡为网页权威信息：${job.title || ''}（原：${old.title || old.company || '未知'}）`);
          recomputeStats();
          return;
        }
        message.info('该岗位已在队列中');
        addLog('info', '该岗位已在队列中，信息一致，跳过重复加入');
        recomputeStats();
        return;
      }
      addPendingItem(item);
      const scoreSrc = analysis.scoreSource === 'local' ? '本地' : 'AI';
      addLog(analysis.decision === 'reject' ? 'warn' : 'success', `分析完成：${job.title || ''} ${scoreSrc}评分 ${analysis.score}（${analysis.decision === 'recommend' ? '推荐' : analysis.decision === 'cautious' ? '谨慎' : '不推荐'}）`);
    } catch (err: any) {
      // 分析失败但解析仍无有效元信息 → 不入队（与上面的「解析信息不全」拦截口径一致）
      if (!job.company && !job.location && !job.salary) {
        message.warning('岗位信息解析不全（页面可能未加载完成或需先登录）。请确认已打开岗位详情页后重新点「加入任务」');
        addLog('warn', `解析信息不全，未加入队列：${job.title || job.url}（${String((err as Error)?.message || err).slice(0, 160)}）`);
      } else {
        addPendingItem({ id: runId, runId, job: jobMeta, status: 'pending', createdAt: Date.now(), retryCount: 0, deliveryGreeting: '' });
        addLog('error', `岗位分析失败，已加入待处理：${err?.message || err}`);
      }
    }
    recomputeStats();
  };

  const startDelivery = () => { if (!running) setAutoAssist(true); };

  // 批准即入队（approved_queue = 「投递中」）：点「批准」直接进投递队列，不再经过
  // 「待投递」中间态、也不必再点一次「一键投递」。招呼语非空校验保持不变（无招呼语仍拒绝批准）。
  // 引擎启动策略：仅当投递引擎已在运行时新岗位自动排队；引擎停着时不擅自启动
  // （避免「随手批准一下」就把投递打开）。首次启动仍由用户点「开始投递」。
  const onApprove = (id: string, greeting?: string) => {
    const latestPending = useDataStore.getState().pending;
    const target = latestPending.find((p) => p.id === id);
    let finalGreeting = String(greeting ?? target?.deliveryGreeting ?? target?.analysis?.greeting ?? '').trim();
    if (!finalGreeting) {
      const fallback = pickGreetingForJob(target?.job, useDataStore.getState().greetings || []);
      if (fallback.greeting) {
        finalGreeting = fallback.greeting;
        if (target) updatePending(target.id, { deliveryGreeting: finalGreeting });
        addLog('info', `已从简历中心招呼语自动选用（匹配度 ${fallback.score}）`);
      }
    }
    if (!finalGreeting) { message.warning('请先填写求职招呼语，再确认沟通'); return; }
    const next = rerankPending(pending.map((p) => (p.id === id ? { ...p, deliveryGreeting: finalGreeting, status: 'approved_queue' as const, approvedAt: p.approvedAt || Date.now() } : p)), useSettingsStore.getState().config);
    setPending(next);
    addLog('info', '已批准并加入「投递中」队列，将按匹配分与平台优先级投递');
    // 只在引擎已运行时续跑；同时刻可能有多个岗位被批准，runNext 内部有重入锁（runNextLock/runNextQueued）
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  const onApproveAll = () => {
    const waiting = pending.filter((p) => p.status === 'pending');
    if (!waiting.length) { message.info('没有待确认的岗位'); return; }
    // M-39：高危批量动作前置二次确认（展示将处理的数量），避免误点一次性入队
    Modal.confirm({
      title: '批量确认全部「待确认」岗位？',
      content: `将把 ${waiting.length} 个岗位一次性加入「投递中」队列；其中缺少求职招呼语的岗位不会入队（仍留在「待确认」）。`,
      okText: '确认入队',
      cancelText: '取消',
      onOk: () => approveAllNow(waiting),
    });
  };

  const approveAllNow = (waiting: PendingItem[]) => {
    // 批量确认走同一口径：直接入队。逐个校验招呼语——无招呼语者**不入队**（保持待确认），
    // 与单个「批准」的「无招呼语则拒绝批准」一致，不做静默兜底。
    const noGreeting: string[] = [];
    const approvedIds = new Set(
      waiting
        .filter((p) => {
          const g = String(p.deliveryGreeting || p.analysis?.greeting || '').trim();
          if (!g) { noGreeting.push(p.job?.title || p.id); return false; }
          return true;
        })
        .map((p) => p.id)
    );
    if (!approvedIds.size) {
      message.warning('待确认岗位均无求职招呼语，请先补充后再批量确认');
      addLog('warn', `批量确认未执行：${noGreeting.length} 个岗位缺少招呼语`);
      return;
    }
    const next = rerankPending(
      pending.map((p) => (approvedIds.has(p.id) ? { ...p, status: 'approved_queue' as const, approvedAt: Date.now() } : p)),
      useSettingsStore.getState().config,
    );
    setPending(next);
    addLog('success', `已批量确认 ${approvedIds.size} 个岗位，进入「投递中」队列`);
    if (noGreeting.length) {
      message.warning(`${noGreeting.length} 个岗位因缺少招呼语未入队，仍留在「待确认」`);
      addLog('warn', `以下岗位缺少招呼语，未入队：${noGreeting.slice(0, 5).join('、')}${noGreeting.length > 5 ? ` 等 ${noGreeting.length} 个` : ''}`);
    }
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  const onRejectAll = () => {
    const waiting = pending.filter((p) => p.status === 'pending');
    if (!waiting.length) { message.info('没有待确认的岗位'); return; }
    // M-39：批量忽略不可逆（岗位离开待确认），前置二次确认并展示数量
    Modal.confirm({
      title: '忽略全部「待确认」岗位？',
      content: `将把 ${waiting.length} 个岗位标记为「已忽略」。`,
      okText: '确认忽略',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        setPending(pending.map((p) => (p.status === 'pending' ? { ...p, status: 'ignored' as const } : p)));
        addLog('info', `已忽略 ${waiting.length} 个岗位`);
        recomputeStats();
      },
    });
  };

  const onRetry = (id: string) => {
    const item = pending.find((p) => p.id === id);
    if (item?.riskBlocked) { message.warning('该岗位曾触发平台风控拦截（验证/封禁），禁止重试，请人工核对'); return; }
    updatePending(id, { status: 'pending', retryCount: (item?.retryCount || 0) + 1, error: '', riskBlocked: false, needsReview: false });
    addLog('info', '已重置该岗位，可重新分析/投递');
  };

  /**
   * 重新生成该岗位招呼语（= 重新跑一次岗位分析，取其中的 greeting）。
   * 提示词来源沿用 analyzeJob 的既有优先级：技能「打招呼语（工作台定制）」启用 → 用技能正文；
   * 技能关闭 → 用简历中心「提示词正文」输入框保存的内容；都没有 → 内置默认。
   * 必须带 noCache：简历/画像/岗位/提示词没变时缓存 key 不变，否则永远取回上一次的旧结果。
   * 卡片显示「本地规则分析」= 入队时 AI 不可用（未配置 / 401 / 网络失败）走了本地模板，
   * 这类招呼语与提示词无关，AI 恢复后点这里即可换成 AI 生成。
   */
  const onRegenerateGreeting = async (id: string) => {
    const item = useDataStore.getState().pending.find((p) => p.id === id);
    if (!item?.job) { message.warning('缺少岗位信息，无法重新生成招呼语'); return; }
    const cfg = useSettingsStore.getState().config;
    if (!isModelConfigured(cfg.model)) {
      message.warning('当前是本地规则兜底招呼语（AI 不可用）。请先在设置里配置 AI / 登录 WorkBuddy 后再重新生成');
      return;
    }
    const data = useDataStore.getState();
    if (!data.profile) { message.warning('请先在简历中心生成并保存职业画像'); return; }
    setRegeneratingId(id);
    try {
      const analysis = await analyzeJob(
        item.job,
        data.profile,
        data.resumeText,
        cfg,
        cfg.model,
        data.greetingPrompt || undefined,
        { noCache: true },
      );
      if (analysis.scoreSource === 'local') {
        addLog('warn', `重新生成招呼语失败：${cleanTitle(item.job.title) || ''}（${analysis.reason || 'AI 未返回结果'}）`);
        message.warning(`AI 未成功返回，已保留原招呼语：${analysis.reason || '未知原因'}`);
        return;
      }
      // 连同分析一起更新（分数/理由也可能变），招呼语覆盖为最新生成结果
      updatePending(id, { analysis, deliveryGreeting: analysis.greeting });
      addLog('info', `已重新生成招呼语：${cleanTitle(item.job.title) || ''}`);
      message.success('已重新生成招呼语');
    } catch (err: any) {
      addLog('error', `重新生成招呼语失败：${err?.message || err}`);
      message.error(`重新生成失败：${err?.message || err}`);
    } finally {
      setRegeneratingId('');
    }
  };

  const onIgnore = (id: string) => updatePending(id, { status: 'ignored' });
  const onSkip = (id: string) => updatePending(id, { status: 'skipped' });

  const onRevert = (id: string) => {
    // 「撤回」只对队列中的岗位开放（approved_queue / approved）。终态（sent）已在下方拦截；
    // 其它状态（failed/skipped/ignored）不渲染该按钮，此处再兜一层防御性判断。
    const cur = useDataStore.getState().pending.find((p) => p.id === id);
    if (!cur) return;
    if (cur.status === 'sent') { message.warning('已投递的岗位无法撤回'); return; }
    if (cur.status !== 'approved_queue' && cur.status !== 'approved') {
      message.warning('仅「投递中 / 待投递」的岗位可以撤回');
      return;
    }
    // 撤回后引擎当前 activeId 可能正指向该岗位——一并释放 activeId/applyStage 并关闭本次
    // 投递标签，避免引擎继续对一个已退回「待确认」的岗位投递（状态与动作脱节）。
    const next = rerankPending(pending.map((p) => (p.id === id ? { ...p, status: 'pending' as const } : p)), useSettingsStore.getState().config);
    setPending(next);
    if (id === activeId) {
      setActiveId(null);
      setApplyStage(null);
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
    }
    addLog('info', '已撤回岗位，退回「待确认」');
    recomputeStats();
    if (useAppStore.getState().autoAssist) requestRunNext();
  };

  // ===== 终态岗位删除（终态清理）=====
  // sent / failed / skipped / ignored 都是终态：重试/忽略/跳过对它们无意义，此前只有 sent 有出口，
  // 其余状态只能靠「显示已忽略/跳过」查看、无法清理，长期累积。
  // 删除仅移除本地岗位记录：不影响已发出的消息，也不影响平台上的真实投递；
  // 相关计数随 pending 一起重算（数据源只有 pending 一处）。
  const DELETABLE_STATUSES = ['sent', 'failed', 'skipped', 'ignored'];
  const onDeleteTerminal = (id: string) => {
    const item = useDataStore.getState().pending.find((p) => p.id === id);
    if (!item) return;
    if (!DELETABLE_STATUSES.includes(item.status)) { message.warning('仅终态岗位（已投递 / 失败 / 已忽略 / 已跳过）支持删除'); return; }
    removePending(id);
    // 防御：极端情况下引擎仍指向该卡（如刚投递完成即被删除），一并释放，避免残留 activeId 指向已删数据
    if (id === activeId) {
      setActiveId(null);
      setApplyStage(null);
    }
    addLog('warn', `已删除岗位记录（${STATUS_TAG[item.status]?.label || item.status}）：${cleanTitle(item.job?.title, item.job?.salary)}`);
    message.success('已删除该岗位记录');
    recomputeStats();
  };

  const onClearDelivered = () => {
    const sentItems = useDataStore.getState().pending.filter((p) => p.status === 'sent');
    if (!sentItems.length) { message.info('暂无已投递岗位'); return; }
    // 批量删除不可恢复，前置二次确认（与「批量忽略」同一口径）
    Modal.confirm({
      title: `清理全部「已投递」岗位（${sentItems.length} 个）？`,
      content: '仅删除本地岗位记录，不影响已发出的招呼语与平台上的实际投递；删除后「已投递」计数同步减少，且不可恢复。',
      okText: '确认清理',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removePendingMany(sentItems.map((p) => p.id));
        if (activeId && sentItems.some((p) => p.id === activeId)) {
          setActiveId(null);
          setApplyStage(null);
        }
        addLog('warn', `已清理 ${sentItems.length} 个已投递岗位记录`);
        message.success(`已清理 ${sentItems.length} 个已投递岗位`);
        recomputeStats();
      },
    });
  };

  // 兼容入口：现在「批准」已直接入队，正常情况下不会有 approved 残留。
  // 保留它用于两种情况：1) 老版本数据里遗留的 approved 岗位（升级后一次性清掉）；
  // 2) 未来若重新引入「先攒一批再统一投放」的两步用法。
  // 「一键投递」与「开始投递」口径统一（09-16）：
  // 批准即入队后，队列里的岗位本身就是 approved_queue，本按钮的职责是「把队列里的岗位立刻开投」。
  // 历史 bug：启用条件只看 approved —— 已确认入队的岗位全在「投递中」下，按钮恒为灰，
  // 用户以为坏了，只能去右侧浏览器工具栏找「开始投递」（另一个按钮、另一套条件）。
  // 现在两者语义对齐：本按钮 = 入队 + 启动引擎（引擎已在跑则无操作可做，故禁用）。
  const onOneClickDeliver = () => {
    const { next, count } = promoteApprovedToQueue(pending, useSettingsStore.getState().config);
    const queued = pending.filter((p) => p.status === 'approved_queue').length;
    if (!count && !queued) { message.info('队列里没有待投递的岗位'); return; }
    // M-39：一键投递会真实开启投递引擎（不可逆的外部副作用），前置二次确认并展示将处理的数量
    Modal.confirm({
      title: '开始「一键投递」？',
      content: count
        ? `将把 ${count} 个「待投递」岗位并入「投递中」队列，并开启投递引擎开始投递${queued ? `（队列中另有 ${queued} 个已入队岗位）` : ''}。`
        : `队列中已有 ${queued} 个「投递中」岗位，将开启投递引擎开始投递。`,
      okText: '开始投递',
      cancelText: '取消',
      onOk: () => {
        if (count) setPending(next);
        if (!running) setAutoAssist(true);
        addLog('success', count
          ? `已将 ${count} 个「待投递」岗位并入「投递中」队列，开始投递`
          : `队列中已有 ${queued} 个岗位，开始投递`);
      },
    });
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onRetryAllFailed = () => {
    // ===== 1) 采集：只重试「最新一个采集批次」里失败的搜索组合（不改动成功/进行中/已跳过的组合） =====
    const collectRetryRuns: TaskRun[] = [];
    let collectSkipReason = '';
    if (visualActiveRef.current || cfxActiveRef.current) {
      collectSkipReason = '当前有采集正在执行，采集失败组合请等本批结束后再处理';
    } else {
      const allCollect = useDataStore.getState().taskRuns.filter((t) => isCollectRunId(t.id));
      const groups = new Map<string, { key: string; ts: number; runs: TaskRun[] }>();
      for (const r of allCollect) {
        const key = r.collectBatchId || 'legacy';
        const g = groups.get(key);
        if (g) g.runs.push(r);
        else groups.set(key, { key, ts: key === 'legacy' ? 0 : (Number(key.split('_')[2]) || 0), runs: [r] });
      }
      let latest: { key: string; ts: number; runs: TaskRun[] } | null = null;
      for (const g of groups.values()) {
        if (!latest) { latest = g; continue; }
        // 优先按批次时间戳比较；历史未分批（legacy ts=0）用它自身最近的更新时间兜底
        const gTs = g.ts || Math.max(0, ...g.runs.map((r) => r.updatedAt || 0));
        const lTs = latest.ts || Math.max(0, ...latest.runs.map((r) => r.updatedAt || 0));
        if (gTs > lTs) latest = g;
      }
      if (latest) collectRetryRuns.push(...latest.runs.filter((r) => r.status === 'failed'));
    }

    // ===== 2) 投递：重试失败岗位（原有逻辑） =====
    // needsReview（发送结果证据不足）不参与批量重试：可能其实已经发出，重试会造成重复消息。
    // 重试上限 3 次：此前 retryCount 只增不比较，失败任务会被无限次「全部重试」反复打向平台。
    const MAX_AUTO_RETRY = 3;
    const eligible = (p: typeof pending[number]) =>
      p.status === 'failed' && !p.riskBlocked && !p.needsReview && (p.retryCount || 0) < MAX_AUTO_RETRY;
    const retryable = pending.filter(eligible);
    const exhausted = pending.filter(
      (p) => p.status === 'failed' && !p.riskBlocked && !p.needsReview && (p.retryCount || 0) >= MAX_AUTO_RETRY,
    ).length;

    if (!retryable.length && !collectRetryRuns.length) {
      if (collectSkipReason) message.info(collectSkipReason);
      else message.info(exhausted
        ? `失败任务已达自动重试上限（${MAX_AUTO_RETRY} 次），请人工核对后再处理`
        : '没有可重试的失败任务（需人工核对的岗位请单独确认后再重试）');
      return;
    }

    if (collectRetryRuns.length) {
      const now = Date.now();
      const patched = collectRetryRuns.map((r) => ({
        ...r,
        status: 'queued' as const,
        stage: 'queued' as const,
        stageLabel: '已加入采集队列',
        error: '',
        attempts: (r.attempts || 0) + 1,
        updatedAt: now,
      })) as unknown as TaskRun[];
      useDataStore.getState().upsertTaskRunsMany(patched);
      const platforms = Array.from(new Set(collectRetryRuns.map((r) => String(r.id).split('_')[1]))).filter(Boolean) as JobPlatform[];
      useScheduleStore.getState().setCollectRequest({ platforms, runIds: collectRetryRuns.map((r) => r.id) });
      addLog('info', `已重新采集最新采集批次的 ${collectRetryRuns.length} 个失败组合`);
    }

    if (retryable.length) {
      setPending(pending.map((p) => (eligible(p) ? { ...p, status: 'approved_queue' as const, retryCount: (p.retryCount || 0) + 1, error: '', riskBlocked: false, needsReview: false, approvedAt: Date.now() } : p)));
      addLog('info', `已重新投递 ${retryable.length} 个失败任务${exhausted ? `（${exhausted} 个已达重试上限，未重试）` : ''}`);
      recomputeStats();
      startDelivery();
    }
  };

  // 包 useCallback：pauseAssist 被 handleRisk / handleDelivered 等多个 useCallback 引用，
  // 普通函数每渲染换引用会让那些回调的依赖恒变（React 每次都重建，缓存失效）。
  // 内部只用到 setState / store action / ref，没有随渲染变化的值，[] + addLog 即可。
  const pauseAssist = useCallback((reason: string) => {
    visualActiveRef.current = false;
    setVisualCollecting(false);
    setVisualPaused(false);
    setAutoAssist(false);
    // 页内采集循环有**自己的**停止开关（webview.cjs::collectCtl.stopped）：只把宿主 ref 置假的话，
    // 页面里仍会继续滚动 / 点击 / 打详情接口。命中风控时正对着验证页继续动作是最坏的结果
    // （用户还没做完滑块，循环已经把页面顶走并继续发请求）。
    const collectTab = visualTabRef.current;
    if (collectTab) webviewApi.current?.sendInTab(collectTab, 'collect-control', { action: 'stop' });
    // 隐身引擎（Camoufox）是一个独立进程，没有随 setAutoAssist 停下来的通道：显式置假，
    // 否则它会在账号已被拦的情况下继续搜/发，直接把「验证」推成「封禁」。
    cfxActiveRef.current = false;
    // 在途投递（页面已打开、等 apply-stage 终态）绝不能在这里清 activeId/applyStage：
    // 清空后 handleApplyStage 会丢弃页内回传 → 只能等兜底超时 → 岗位被误判失败。
    // 这种情形由通道函数自己收口（见 deliveryInFlightRef / domResult.mode==='aborted'）。
    if (!deliveryInFlightRef.current) {
      setActiveId(null);
      setApplyStage(null);
    }
    addLog('warn', reason);
  }, [addLog, setAutoAssist]);

  // ===== 投递节流：拆成「预检」+「间隔等待」两段 =====
  // 拆分动机（09-17 实测）：岗位间隔节流（betweenJobsSeconds，默认 20s）原本发生在**打开标签页之前**，
  // 而 BOSS 岗位详情页实际只需 ~0.7s 加载（diag：ATTACH → DOM-READY）。结果是每次投递前有 13~27s
  // 完全空转、界面毫无反应，用户感知为「打开新岗位很慢」。
  // 现在把间隔等待与「打开页面 + 等页面就绪」并行：页面立刻开始加载并显示，
  // **投递动作（点击立即沟通 / 发送招呼语）之间的时间间隔完全不变**，风控特征不变 —— 只是用原本空转的
  // 等待时间把加载盖掉。预检（冷却/每日上限）仍必须在打开页面之前，避免白开一个页面。

  /** 预检：冷却期 / 每日上限 / 限速器预算校准。纯检查，不做长等待。返回 false 表示已暂停（内部已 pauseAssist）。 */
  const precheckDelivery = (): boolean => {
    const cfg = useSettingsStore.getState().config;
    if (isLockedOut(cfg)) {
      pauseAssist(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg) / 60000)} 分钟），已暂停投递，请勿重复启动以免升级封禁`);
      return false;
    }
    // 活跃时段检查（模拟真人作息）。放在统一预检里 → 三条投递通道（BOSS DOM / 非 BOSS DOM / Camoufox）
    // 全部受它约束，无需各写一遍。
    // 为什么不「等」：非活跃时段可能要等数小时，阻塞界面不可接受 —— 只能中止本轮并明确告知何时恢复。
    if (!isWithinActiveWindow(cfg.activeHours)) {
      const nextAt = nextActiveStartMs(cfg.activeHours);
      pauseAssist(
        `当前不在活跃时段（今日投递窗口 ${formatActiveWindow(cfg.activeHours)}）。` +
        `按真人作息在非活跃时段停止投递，可显著降低「账号活动时间异常」的风控风险；` +
        `预计 ${new Date(nextAt).toLocaleString('zh-CN')} 自动恢复（可在设置中调整或关闭该限制）`,
      );
      return false;
    }
    // 工作台「一键投递」只处理 BOSS 岗位 → 上限按 BOSS 平台独立适配
    // （effectiveDailyCapFor：min(该平台每日目标, 平台侧上限, MAX_SAFE_DAILY=150)）
    const cap = effectiveDailyCapFor(cfg, 'boss');
    const sentToday = dailySentCountFor(useDataStore.getState().pending, 'boss');
    if (sentToday >= cap) {
      pauseAssist(`今日 BOSS 已投递 ${sentToday} 条，达到该平台上限 ${cap} 条，投递已暂停（避免账号受限）`);
      return false;
    }
    // 预算同步到共享 pacer（其内部夹到 SAFETY_LIMITS.MAX_ACTIONS_PER_MINUTE 硬上限；见审查 #22/#73）
    sharedPacer(cfg.maxActionsPerMinute);
    return true;
  };

  /**
   * 等待「限速器预算 + 岗位间隔」。
   * ⚠️ **三条投递路径都必须调用本函数**（BOSS DOM / 非 BOSS DOM / Camoufox）——它是唯一的
   * 岗位间隔落点，漏掉任何一条就等于该路径失去节流保护。BOSS DOM 路径把它与页面加载并行
   * （见 runNext 的 Promise.all），其余两条路径按串行等待。
   * ⚠️ 安全语义不变：等的仍是两次投递动作之间的间隔，`lastDeliveryAt` 仍在**即将执行投递动作时**刷新，
   * 因此点击/发送的时序与串行版本一致。**禁止**把它改成「不等」或缩短间隔。
   */
  const awaitDeliveryGap = async (): Promise<void> => {
    const cfg = useSettingsStore.getState().config;
    // 可中断等待：暂停后 1s 内返回，避免「已暂停却仍白等批次休息/岗位间隔」
    const sleepAbortable = async (ms: number): Promise<void> => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (deliveryAbortRef.current) return;
        await sleep(Math.min(1000, Math.max(1, end - Date.now())));
      }
    };
    // ===== 批次休息（真人不会连续上百次投递而不中断）=====
    // 与「岗位间隔」是两个量级：岗位间隔是秒级抖动，批次休息是分钟级中断，后者才是打断
    // 「连续高强度作业」曲线的关键 —— 只做秒级抖动的账号，其 24h 活动曲线上仍是一条直线。
    const sinceRest = markDelivered();
    const restMs = batchRestDelayMs(cfg.batchRest, sinceRest);
    if (restMs > 0) {
      const restMin = Math.round(restMs / 60000);
      addLog('info', `已连续投递 ${sinceRest} 个岗位，按防封号策略休息约 ${restMin} 分钟（模拟真人作业中断，降低风控风险）`);
      await sleepAbortable(restMs);
      if (deliveryAbortRef.current) return; // 暂停：不刷新 lastDeliveryAt（本岗位动作并未下发）
      resetDeliveredSinceRest();
      addLog('info', '批次休息结束，继续投递');
    }
    await sharedPacer(cfg.maxActionsPerMinute).waitForSlot();
    if (deliveryAbortRef.current) return;
    const baseSec = Math.max(Number(cfg.betweenJobsSeconds) || SAFETY_LIMITS.MIN_BETWEEN_JOBS_MS / 1000, SAFETY_LIMITS.MIN_BETWEEN_JOBS_MS / 1000);
    const gapMs = humanDelayMs(baseSec * 1000, 0.35);
    const elapsed = Date.now() - lastDeliveryAt.current;
    const wait = Math.max(0, gapMs - elapsed);
    if (wait > 0) {
      // 必须显式告知「在等什么、等多久」：岗位页现在是立刻打开的，若不说明，界面看起来就是「停住了」，
      // 用户容易以为卡死而手动重复点投递 —— 那才是真正会触发风控的高频操作。
      const waitSec = Math.ceil(wait / 1000);
      addLog('info', `为降低风控风险，本岗位将等待 ${waitSec} 秒后投递（岗位间隔约 ${Math.round(gapMs / 1000)}s，距上次投递已过 ${Math.round(elapsed / 1000)}s）。页面已在后台加载完成，期间请勿手动重复投递`);
      await sleepAbortable(wait);
      if (deliveryAbortRef.current) {
        addLog('warn', '已暂停投递：本次等待中断，本岗位动作未下发');
        return;
      }
      addLog('info', `等待结束（${waitSec}s），继续投递本岗位`);
    }
    lastDeliveryAt.current = Date.now();
  };

  // ===== 岗位入库（去重 -> 活跃度/猎头/城市过滤 -> AI 分析 -> 入队）=====
  const ingestJob = useCallback(async (job: any): Promise<boolean> => {
    const url = String(job?.url || '').trim();
    const jobId = String(job?.jobId || url.match(/job_detail\/([^/.?#]+)/)?.[1] || '').trim();
    const cfg = useSettingsStore.getState().config;
    const data = useDataStore.getState();
    const profile = data.profile;
    if (!profile) return false;
    // 同岗位判定键：归一化 URL（去 query/hash、小写）与 jobId（平台稳定标识）任一命中即视为同一岗位。
    // 与 store addPendingItem 的去重口径统一，避免同一岗位因 url 带参数/大小写差异而重复入队或重复分析。
    const normUrl = jobUrlKey({ url });
    if (
      data.pending.some(
        (p) =>
          (normUrl && jobUrlKey(p.job) === normUrl) ||
          (jobId && String(p.job?.jobId || '').trim().toLowerCase() === jobId.toLowerCase()) ||
          // 弱身份软匹配兜底：同一岗位一次采到真实链接、一次落到哈希兜底身份时，精确键不同，
          // 必须按「平台+标题+薪资+公司不冲突」再比一次，否则跨形态重复入队（见 store sameJobSoft）。
          sameJobSoft(job, p.job)
      )
    )
      return false;
    // 本次会话去重：同一岗位无论入库还是被过滤跳过，都不重复 analyze/打日志（采集滚动常重复扫到同一卡片）
    const seenKey = normUrl || jobId.toLowerCase();
    if (seenKey && ingestedSeenRef.current.has(seenKey)) return false;
    if (seenKey) ingestedSeenRef.current.add(seenKey);
    const hrFilter = cfg.hrActivityFilter || 'any';
    if (hrFilter !== 'any' && !meetsHrActivityFilter(job?.hrActive, hrFilter)) return false;
    if (cfg.excludeHeadhunters && job?.isHeadhunter) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（猎头岗位）`);
      return false;
    }
    if (isLocationExcluded(job?.location, cfg)) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（所在地命中城市反选排除规则）`);
      return false;
    }
    const bl = isCompanyExcluded(job, cfg);
    if (bl.excluded) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${bl.reason}）`);
      return false;
    }
    const jd = isJdKeywordExcluded(job, cfg);
    if (jd.excluded) {
      addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${jd.reason}）`);
      return false;
    }
    // 兼职岗位豁免（用户口径）：求职城市 / 学历 / 面试方式 / JD 截止日期这些偏好类门槛对兼职不适用
    // （兼职跨城、远程、短期滚动招人），本地硬约束层同样豁免，见 jobMatch.collectHardBlocksFromCtx。
    const isParttimeJob = detectJobEmployment(job).type === 'parttime';
    // JD 截止日期已过（确定性过滤）：猎聘 JD 末尾常带「截止日期：YYYY年MM月DD日」，
    // 过期岗位无投递价值。此处前置拦截，省掉后续 AI 分析（jobMatch 里还有同一条硬约束兜底，
    // 保证「加入任务」等不经 ingestJob 的入口同样被拦）。判定口径唯一权威见 jobExpiry.ts。
    if (!isParttimeJob && isExpiryFilterEnabled(cfg, job?.platform, PLATFORM_EXPIRY_DEFAULT[String(job?.platform || '')] ?? false)) {
      const exp = checkJobExpiry(job);
      if (exp.expired) {
        addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（${exp.reason}）`);
        return false;
      }
    }
    const imFilterC = cfg.interviewModeFilter || 'any';
    if (!isParttimeJob && imFilterC !== 'any') {
      const modeC = detectInterviewMode(job);
      if (modeC !== 'unknown' && modeC !== imFilterC) {
        addSkipLogOnce('info', `跳过「${job?.title || '岗位'}」（面试方式与设定冲突）`);
        return false;
      }
    }
    // 用工类型（兼职/实习/全职）：JD「工作周期：长期兼职」「结算方式：日结」等在这里落库，
    // 卡片可显示兼职标、AI 输入也带结构化字段（否则兼职岗位会被画像默认的「全职」判成求职类型冲突）
    const meta: JobMeta = withJobEmployment({ ...job, url, jobId, interviewMode: detectInterviewMode(job) });
    try {
      const customGreetingPrompt = useDataStore.getState().greetingPrompt;
      const analysis = await analyzeJob(meta, profile, data.resumeText, cfg, cfg.model, customGreetingPrompt || undefined);
      // 入库门槛：reject（硬伤 / 明确冲突）一律跳过；其余档位统一按「最低入队分」放行，
      // 门槛由设置页「硬性智能过滤 → 最低入队分」配置（config.minQueueScore，默认 60，0 = 不限）；
      // 不再写死 60 分底线——推荐岗位分（minScore）只决定「是否推荐」，入队资格由最低入队分决定。
      const queueMin = resolveQueueMinScore(cfg);
      if (analysis.decision === 'reject' || analysis.score < queueMin) {
        // 诊断增强：跳过时带出评分来源与拦截明细（reason / hardBlocks），
        // 让「很多正常岗位都是 35 分」这类误拒可立即定位到具体规则 / AI 判断，而非只有一个孤立数字。
        const hb = Array.isArray(analysis.hardBlocks) ? analysis.hardBlocks.filter(Boolean) : [];
        const why = hb.length
          ? `硬拦截：${hb.slice(0, 2).join('；')}`
          : String(analysis.reason || '').replace(/\s+/g, ' ').slice(0, 160);
        const diag = why ? `·原因：${why}` : '';
        addSkipLogOnce(
          'info',
          `跳过「${meta.title}」（${analysis.scoreSource === 'local' ? '本地' : 'AI'} ${analysis.score} 分，${analysis.decision === 'reject' ? '不推荐' : '未达入队门槛'}${diag}）`
        );
        return false;
      }
      flushLastSkipLog();
      const runId = `task_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
      const newItem = makePendingItem(meta, analysis, analysis.greeting, runId);
      addPendingItem(newItem);
      // 采集福利对齐「加入任务」：DOM 标签/正文常拿不到五险一金（只在 meta/_jobInfo/API 中），
      // 后台用 card.json（与「加入任务」同源）补全 welfare，工作台绿标即可显示，不阻塞采集循环。
      enrichWelfareRef.current(newItem.id, meta);
      addLog('success', `已加入「${meta.title}」（${analysis.scoreSource === 'local' ? '本地' : 'AI'} ${analysis.score} 分）`);
      return true;
    } catch (err: any) {
      flushLastSkipLog();
      addLog('error', `分析失败「${meta.title}」：${err?.message || err}`);
      return false;
    }
  }, [addPendingItem, addLog, addSkipLogOnce, flushLastSkipLog]);

  // 提取纯 encryptJobId（对齐旧 webview.cjs 口径）
  const extractEncryptJobId = useCallback((job: JobMeta): string => {
    let jid = String(job.jobId || '').trim();
    const kv = jid.match(/(?:encryptJobId|jobId|securityId|lid)=([^&?#]+)/i);
    if (kv) jid = kv[1];
    jid = jid.replace(/\.html$/i, '').trim();
    if (jid && !/^https?:/i.test(jid)) return jid;
    const m = String(job.url || '').match(/job_detail\/([^/?#.]+)/i);
    return m ? m[1].replace(/\.html$/i, '') : '';
  }, []);

  // 采集岗位福利后台补全：仅当福利缺社保信号（五险/六险/三险/公积金）时，异步调 card.json（与「加入任务」同源）
  // 合并 welfareList（五险一金/年终奖等），让工作台绿标可显示；API 风控/网络失败静默降级为已提取内容。
  const enrichCollectedWelfare = useCallback(async (id: string, job: JobMeta) => {
    try {
      // 平台门禁：该补全走 BOSS 官方 card.json（boss-api 通道），非 BOSS 标签页**未注册该通道**
      // （webview.cjs 里 boss-api 仅在 PLATFORM==='boss' 时注册）→ 调用会空等到超时且拿不到数据。
      // 多平台采集放开后每个非 BOSS 岗位都会走到这里，必须在此短路。
      if ((job.platform || 'boss') !== 'boss') return;
      // 已有社保信号（五险/六险/三险/公积金）则无需补全（webview 采集兜底可能已合并）
      const cur0 = useDataStore.getState().pending.find((p) => p.id === id);
      if (!cur0) return;
      if ((cur0.job?.welfare || []).some((w) => /五险|六险|三险|公积金/.test(String(w)))) return;
      const jid = extractEncryptJobId(job);
      if (!jid) return;
      // 优先「当前激活标签」：采集福利补全紧跟采集循环，此刻激活标签即为采集该岗位的标签，
      // card.json 在该标签上下文中返回该岗位真实福利；兜底主标签（仅未激活任何标签时使用）。
      const tabId = webviewApi.current?.getActiveTabId?.() || webviewApi.current?.getFirstTabId?.();
      if (!tabId) return;
      const res = await webviewApi.current?.bossApi('jobCard', { encryptJobId: jid }, tabId);
      if (res && res.code === 0 && res.data?.zpData) {
        const wl = Array.isArray(res.data.zpData.welfareList) ? res.data.zpData.welfareList.map(String) : [];
        if (!wl.length) return;
        const target = useDataStore.getState().pending.find((p) => p.id === id);
        if (!target) return;
        const merged = [...new Set([...(target.job?.welfare || []), ...wl])].slice(0, 16);
        updatePending(id, { job: { ...target.job, welfare: merged } });
      }
    } catch { /* 风控/网络失败静默，保持采集已提取内容 */ }
  }, [extractEncryptJobId, updatePending]);
  enrichWelfareRef.current = enrichCollectedWelfare;

  // ===== 统一风控处理（API 投递码 / DOM 兜底 risk 事件共用）=====
  const handleRisk = useCallback((code: number | null | undefined, rawMessage: string, opts?: { deferPending?: boolean }) => {
    const signal = classifyRiskCode(code);
    const msg = String(rawMessage || signal?.message || '检测到平台风控信号');
    const severity = signal?.severity || 'challenge';
    // 唯一权威解析：按「设置页的风控冷却（autoCooldownMinutes）」× 风险级别比例，
    // 并受该级别绝对下限约束（详见 safety.ts::resolveCooldownMs）。
    const cooldownMs = resolveCooldownMs(useSettingsStore.getState().config, signal);
    // deferPending：非当前投递标签/采集标签撞风控时只做账号保护，不误标正在投递的岗位
    if (activeId && !opts?.deferPending) {
      updatePending(activeId, { status: 'failed', error: msg, retryable: signal?.retryable === true, riskBlocked: severity === 'banned' });
    }
    // 提示统一走风控总线：自动沟通 / 跟聊监听命中同样的事件也走这里，
    // 由订阅方（下面的 useEffect）产出弹框 + 系统通知，文案来自 riskAlert.ts 同一份 steps。
    publishRisk({ code: code ?? null, message: msg, cooldownMs, tabId: riskTabRef.current, source: 'workbench' });
    // 采集通道遇险即停：验证页还开着时继续滚动 / 点击会把人机验证推成封禁
    if (visualActiveRef.current) {
      visualActiveRef.current = false;
      const collectTab = visualTabRef.current;
      if (collectTab) webviewApi.current?.sendInTab(collectTab, 'collect-control', { action: 'stop' });
      // 立即唤醒等待 collect-done 的采集循环并收口进行中的采集任务（页面被风控重定向时 collect-done 可能永远不回）
      collectDoneResolve.current?.();
      settleAllCollectRuns('已中断（命中风控 / 需人工验证）', 'failed', '采集中断：触发平台风控或安全验证，请人工完成验证后重新开始采集');
    }
    addLog(severity === 'banned' || severity === 'challenge' ? 'error' : 'warn', `风控拦截（${severity}）：${msg}`);
    setApplyStage(null);
    recomputeStats();
    // ⚠️ 所有非「登录失效」的风控码都必须写冷却（32/1006 之外还有 35/36/37/38）。
    // 旧实现只在 banned / rate_limited 分支写 pausedUntil：工作台停了，但自动沟通 / 跟聊 /
    // 控制桥仍会立即继续发送，等于账号保护只覆盖了一个引擎。
    if (severity !== 'login') {
      useSettingsStore.getState().setConfig({ pausedUntil: nextCooldownUntil(useSettingsStore.getState().config, signal) });
    }
    if (severity === 'banned') {
      pauseAssist(`${msg}。已强制暂停并进入冷却 ${Math.ceil(cooldownMs / 60000)} 分钟，请人工处理，切勿重复重试以免升级封禁。`);
    } else if (severity === 'rate_limited') {
      pauseAssist(`${msg}。已暂停并进入退避冷却 ${Math.ceil(cooldownMs / 60000)} 分钟，之后可重新投递。`);
    } else if (severity === 'login') {
      pauseAssist(`${msg}。已暂停投递，请重新登录后再继续。`);
    } else {
      pauseAssist(`${msg}。已暂停并冷却 ${Math.ceil(cooldownMs / 60000)} 分钟：若右侧浏览器出现安全验证，请人工完成后再点"重新投递"。`);
    }
  }, [activeId, updatePending, addLog, recomputeStats, pauseAssist]);

  // ===== 风控提示的总出口（唯一）=====
  // 任何通道 publishRisk 后：① 弹框给出「现在该做什么」，② Windows 通知把人叫回来（窗口可能在托盘里）。
  // 文案由 riskAlert.ts 统一产出，避免「通知说去验滑块、弹框却说重试」这种会直接把人推向封禁的错配。
  useEffect(() => {
    return subscribeRisk((event) => {
      const alert = buildRiskAlert({ code: event.code, message: event.message, cooldownMs: event.cooldownMs });
      if (event.tabId) riskTabRef.current = event.tabId;
      setRiskAlert(alert);
      // 点通知 = 回到应用并切到被拦的那一页（见下方 onNotifyAction 订阅）
      notifyRiskAlert(alert, { kind: 'risk-verify' });
    });
  }, []);

  // 内置浏览器导航到 403.html?code=32 / verify-slider / security-check 时由 BrowserView 回传。
  // 只做账号级保护（冷却 + 通知），不标当前投递岗位 —— 这些 URL 也可能来自采集标签或用户手动浏览。
  const handleRiskRedirect = useCallback((data: { url: string; code: number | null; message: string; tabId?: string }) => {
    // 记住被拦的标签页：35（滑块）必须在**那一页**完成，换页/重开都不算数
    if (data.tabId) riskTabRef.current = data.tabId;
    handleRisk(data.code, data.message, { deferPending: true });
  }, [handleRisk]);

  /**
   * 风控弹框主按钮 / 通知点击：把用户送到被拦的那一页。
   * 存在的意义：滑块验证的窗口期很短，让用户自己在多标签里找，往往还没找到就升级成封禁。
   */
  const focusRiskTab = useCallback(() => {
    const tabId = riskTabRef.current;
    if (!tabId) return;
    if (webviewApi.current?.hasTab?.(tabId)) webviewApi.current?.activateTab?.(tabId);
  }, []);

  const handleRiskPrimary = useCallback(() => {
    focusRiskTab();
    setRiskAlert(null);
  }, [focusRiskTab]);

  // ===== 风控演练（仅开发态）=====
  // 用途：验收「Windows 通知 + 弹框 + 冷却 + 全局暂停」整条链路，且**不向任何平台发请求**。
  // 为什么必须靠注入：真机故意触发 32/36 会把封禁从 1 天推到 3 天（这正是当前的实际情况），
  // 所以这几个码只能在本地演练，不能在真实账号上「试一下」。
  // 触发方式：Ctrl+Alt+Shift+1..7 → 31 / 32 / 35 / 36 / 37 / 38 / 1006
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const codeByKey: Record<string, number> = { '1': 31, '2': 32, '3': 35, '4': 36, '5': 37, '6': 38, '7': 1006 };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (!ev.ctrlKey || !ev.altKey || !ev.shiftKey) return;
      const code = codeByKey[ev.key];
      if (!code) return;
      ev.preventDefault();
      const pausedBefore = useSettingsStore.getState().config.pausedUntil;
      addLog('warn', `【风控演练】注入风控码 ${code}（不发起任何平台请求；8 秒后自动解除冷却）`);
      handleRisk(code, `【演练】风控码 ${code}`, { deferPending: true });
      // 演练前本来没有冷却 → 演练后自动复位，避免把自己锁在 120 分钟里
      if (pausedBefore === 0) {
        setTimeout(() => {
          useSettingsStore.getState().setConfig({ pausedUntil: 0 });
          addLog('info', '【风控演练】冷却已自动复位，可继续正常操作');
        }, 8000);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRisk, addLog]);

  // 系统通知被点击（主进程经 jc:notify-action 转发）：只处理风控这一类动作，
  // 其余 kind 由 App.tsx 的订阅负责，互不干扰。
  useEffect(() => {
    const off = window.electron?.onNotifyAction?.((action) => {
      if (!action || action.kind !== 'risk-verify') return;
      useAppStore.getState().setRoute('workbench');
      focusRiskTab();
    });
    return () => { off?.(); };
  }, [focusRiskTab]);

  // ===== 投递成功处理（API / DOM 兜底共用）=====
  const handleDelivered = useCallback((candidateId: string, tabId?: string) => {
    updatePending(candidateId, { status: 'sent', error: '', sentAt: Date.now() });
    const c = useDataStore.getState().pending.find((p) => p.id === candidateId);
    addLog('success', `投递成功：${c?.job?.title || ''}（${c?.job?.company || ''}）`);
    setApplyStage(null);
    recomputeStats();
    // 标签页收尾必须在「首次验收暂停」分支之前完成：本条投递已终态成功，用于本次投递的标签页
    // 已无用途，留着只会占用标签配额并让 activeTabRef 悬挂指向已关闭/待回收的页。
    // 注意 tabId 与 activeTabRef 可能不是同一个页（API 路径用 res.tabId；DOM 路径 domTab 已写入
    // activeTabRef 且与 domResult.tabId 相同），故两者都关、并防御性判重避免重复关同一个。
    if (tabId) webviewApi.current?.closeTab(tabId);
    const owned = activeTabRef.current;
    if (owned && owned !== tabId) webviewApi.current?.closeTab(owned);
    activeTabRef.current = null;
    const cfg = useSettingsStore.getState().config;
    if (cfg.requireSingleJobValidation && !cfg.singleJobValidationCompletedAt) {
      useSettingsStore.getState().setConfig({ singleJobValidationCompletedAt: Date.now() });
      // 安全不变量：首次投递成功后必须暂停验收（核对沟通对象/文字气泡/附件）。
      // pauseAssist 会 setAutoAssist(false) + setActiveId(null) + setApplyStage(null)，
      // 引擎自身不再续跑；但用户点「开始投递」重新启动时，useEffect([running]) 的
      // requestRunNext() 必须能继续——它依赖 activeTabRef 已被清空（否则会误关新标签页）。
      // 历史 bug：此处曾直接 return，跳过上面的标签收尾，导致 activeId/activeTabRef 悬挂、
      // 引擎停在已 sent 的岗位上无法推进（表现为「投递一个就要重新确认」）。
      pauseAssist('首次投递成功，已暂停投递：请核对右侧沟通对象、文字气泡与附件，确认无误后再启动');
      // 首次验收是唯一「必须人来拍板」的节点：窗口可能已收进托盘，用系统通知把人叫回来
      notifyValidationPaused(c?.job?.title);
      return;
    }
    if (useAppStore.getState().autoAssist) requestRunNext();
    // requestRunNext 是函数声明（`function requestRunNext()`），只读写 ref 与 getState，语义上等价稳定引用；
    // 写成依赖会让本回调每次渲染都重建（函数声明每渲染都是新引用），等于没缓存。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatePending, addLog, recomputeStats, pauseAssist]);

  // ===== 可视化采集（对齐 job-claw-main：逐卡片滚动 + 高亮 + 点击展开详情）=====
  // 采集进度回传（collect-progress）：更新实时状态面板；phase=done 时入库
  const handleCollectProgress = useCallback((data: any) => {
    // P09：写入缓冲，rAF 节流一次 setVisualItem（合并同一动画帧内的多条进度）
    visualItemBufRef.current = {
      index: Number(data?.index ?? 0),
      total: Number(data?.total ?? 0),
      title: String(data?.title || ''),
      company: String(data?.company || ''),
      status: String(data?.status || ''),
      phase: String(data?.phase || ''),
    };
    if (visualsRafRef.current == null) {
      visualsRafRef.current = requestAnimationFrame(() => {
        visualsRafRef.current = null;
        setVisualItem({ ...visualItemBufRef.current });
      });
    }
    // ===== 单组合实时进度：把页内采集阶段/逐卡处理进度同步到当前搜索组合的任务卡 =====
    // 之前只有组合开始/结束才写一次 progress（值是批次百分比 qi/N），任务页子项进度条几乎不动；
    // 现在按阶段推进：准备 4% → 列表就绪 18% → 逐岗采集 20%~88% → 列表收尾 90% → JD 补齐 95% → 结束 100%。
    const activeRunId = activeCollectRunRef.current;
    if (activeRunId) {
      const phase = String(data?.phase || '');
      const totalCards = Math.max(0, Number(data?.total ?? 0));
      const processedCount = Math.max(0, Number(data?.processedCount ?? 0));
      if (phase === 'start') {
        writeCollectRunProgress(activeRunId, 4, '准备采集…', true);
      } else if (phase === 'dom-diag') {
        writeCollectRunProgress(activeRunId, 6);
      } else if (phase === 'waiting-list') {
        writeCollectRunProgress(activeRunId, 10, '等待岗位列表渲染…');
      } else if (phase === 'list-ready') {
        writeCollectRunProgress(activeRunId, 18, `列表就绪（${totalCards} 卡），开始逐岗采集`, true);
      } else if (phase === 'card-found' || phase === 'scroll' || phase === 'click' || phase === 'done') {
        const pos = phase === 'done'
          ? Math.max(1, processedCount)
          : Math.max(1, Number(data?.index ?? processedCount) || 1);
        // 平滑递增曲线：岗位数越多越接近 88%，不依赖会随滚动变化的列表总卡数
        const pct = 20 + 68 * (pos / (pos + 12));
        const totalText = totalCards > 0 ? ` / 列表 ${totalCards} 卡` : '';
        const label = phase === 'done'
          ? `已采 ${processedCount} 个岗位${totalText}`
          : phase === 'scroll'
            ? `滚动定位第 ${pos} 张${totalText}`
            : phase === 'click'
              ? `打开详情第 ${pos} 张${totalText}`
              : `采集中（第 ${pos} 张${totalText}）`;
        writeCollectRunProgress(activeRunId, pct, label);
      } else if (phase === 'list-bottom') {
        writeCollectRunProgress(activeRunId, 90, '列表加载完毕，收尾中…', true);
      } else if (phase === 'jd-enrich-summary' || phase === 'jd-enrich-warn') {
        writeCollectRunProgress(activeRunId, 95, '详情信息补齐完成', true);
      }
    }
    // ===== 采集动作预算（账号级共享）=====
    // 采一个岗位 = 滚动 + 高亮 + 点击展开 + 1~2 次详情请求，必须计入与投递**同一份**预算
    // （见 deliveryThrottle.ts 头注释：任何引擎都不得自建 pacer，否则账号级上限直接翻倍）。
    // 预算耗尽 → 本批立即收口：继续跑只会把「限速(1006)」推成「验证(35) → 异常(36) → 封禁(32)」。
    if (data?.phase === 'done') {
      const pacer = sharedPacer(useSettingsStore.getState().config.maxActionsPerMinute);
      if (pacer.canAct()) {
        pacer.record();
      } else {
        visualActiveRef.current = false;
        const tab = visualTabRef.current;
        if (tab) webviewApi.current?.sendInTab(tab, 'collect-control', { action: 'stop' });
        addLog('warn', `采集动作预算已用尽（${pacer.budget} 次/分钟，与投递共享）：本批采集已收口。请 10 分钟后再继续，或到「设置 → 防封号」调低「每分钟动作」`);
        message.warning('采集动作预算已用尽，本批已收口（防止触发平台限速 / 封禁）');
      }
    }
    if (data?.phase === 'done' && data?.job) {
      // 采集逐卡产出不等分析：投进有界并发队列，杜绝无界并发 LLM 调用。
      // ingestJob 内部已 try/catch 兜底不会 reject，此处 catch 仅防队列自身异常产生 unhandledrejection。
      const q = analysisQueueRef.current;
      if (q) void q.enqueue(() => ingestJob(data.job)).catch(() => {});
      else void ingestJob(data.job);
    }
    // 关键诊断落日志（低频，不刷屏）：列表就绪 / 页面已加载完但选择器没命中 / 全选择器 0 命中
    if (data?.phase === 'list-ready') {
      // 每批只打一次：webview 对每个搜索组合 / 重试都会发 list-ready，同秒多条只记录第一条
      if (!collectListReadyLoggedRef.current) {
        collectListReadyLoggedRef.current = true;
        addLog('info', `列表就绪：${data?.total ?? 0} 个岗位卡片`);
      }
    } else if (data?.phase === 'list-selector-warn') {
      addLog('warn', `页面已加载完但未命中岗位卡片（列表选择器可能失效）：${String(data?.status || '').slice(0, 300)}`);
    } else if (data?.phase === 'no-cards-diag') {
      addLog('warn', `当前页未找到岗位卡片，DOM 诊断：${String(data?.status || '').slice(0, 300)}`);
    } else if (data?.phase === 'login-required') {
      // 平台未登录：记入 ref，采集主循环立即收口（不再对同一平台空跑剩余搜索组合）
      const status = String(data?.status || '平台未登录或登录态已失效');
      visualLoginBlockedRef.current = status;
      addLog('warn', `可视化采集收口：${status.slice(0, 200)}`);
      alertCollectIssue(
        'login',
        '采集已中断：需要登录 / 验证',
        '请到右侧内置浏览器完成登录或安全验证，然后重新开始采集。',
        status,
      );
    } else if (data?.phase === 'collect-error') {
      const status = String(data?.status || '采集页查询异常');
      addLog('warn', `采集出错：${status.slice(0, 200)}`);
      alertCollectIssue(
        'collect-error',
        '采集过程中出错',
        '请查看右侧浏览器与日志；若页面出现安全验证，请人工完成后重新开始采集。',
        status,
        'error',
      );
    } else if (data?.phase === 'platform-mismatch') {
      // 仅诊断：preload 以页面 hostname 为权威，不一致说明标签选错了（不会静默采错平台）
      addLog('warn', `采集平台自检：${String(data?.status || '').slice(0, 200)}`);
    } else if (data?.phase === 'jd-enrich-warn') {
      // 详情 JD 补齐提前停止（连续失败 / 达上限）：岗位仍按列表卡片文本入库，但需让用户知道
      // 「这批岗位缺 JD 是接口侧问题」，否则会误认为是采集选择器坏了。
      addLog('warn', String(data?.status || '详情 JD 补齐已停止'));
    } else if (data?.phase === 'jd-enrich-summary') {
      addLog('info', String(data?.status || '详情 JD 补齐完成'));
    }
  }, [ingestJob, addLog]);

  // 采集完成回传（collect-done）：累计处理数并唤醒本轮导航循环，进入下一个搜索组合
  const handleCollectDone = useCallback(() => {
    // 不采用 webview 回传的 processed（卡片 key 去重不稳定，会虚高如"5181"）；
    // 「已处理」以 batch 内实际入库/入眼的唯一岗位数（ingestedSeenRef.size）为准，见 runVisualCollect。
    const finish = collectDoneResolve.current;
    if (finish) { collectDoneResolve.current = null; finish(); }
  }, []);

  // 单标签内启动可视化采集，返回由 collect-done 回传 resolve 的 Promise（带超时兜底）
  const visualCollectInTab = useCallback((tabId: string, opts: any): Promise<void> => {
    return new Promise((resolve) => {
      let done = false;
      let timer: any;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (collectDoneResolve.current === finish) collectDoneResolve.current = null;
        resolve();
      };
      collectDoneResolve.current = finish;
      webviewApi.current?.sendInTab(tabId, 'visual-collect', opts);
      const settleMs = Math.max(400, Number(opts.settleMs) || 1200);
      const listWaitMs = Math.max(5000, Number(opts.listTimeoutMs) || 30000);
      // 客户端兜底超时必须晚于页内「列表首屏等待 + 逐卡片采集」的自然结束点：
      // 旧公式只按 settleMs 线性估算，列表页更长时会在页内仍在采集时切走标签（跨组合串台）；
      // 现在把列表首屏等待与逐卡片节奏一并计入，并放宽到 15min 上限（仅作最后兜底）。
      const timeoutMs = Math.min(900000, listWaitMs + 120000 + 240 * settleMs);
      // 兜底超时无条件 resolve：停止/风控后 visualActiveRef 已为 false，若页面因导航/销毁不回 collect-done，
      // 旧逻辑会永远 hang 在这里，导致采集任务卡片停留在「进行中」且后续无法收口。
      timer = setTimeout(finish, timeoutMs);
    });
  }, []);

  // 运行时控制：暂停 / 继续 / 停止 / 调速
  const controlCollect = useCallback((action: 'pause' | 'resume' | 'stop' | 'speed', settleMs?: number) => {
    const tabId = visualTabRef.current;
    if (tabId && webviewApi.current?.hasTab(tabId)) {
      webviewApi.current?.sendInTab(tabId, 'collect-control', action === 'speed' ? { action, settleMs } : { action });
    }
    if (action === 'pause') setVisualPaused(true);
    else if (action === 'resume') setVisualPaused(false);
    else if (action === 'stop') {
      visualActiveRef.current = false;
      setVisualCollecting(false);
      setVisualPaused(false);
      // 立即唤醒等待 collect-done 的采集循环，并收口进行中的采集任务（不依赖页面回包）
      collectDoneResolve.current?.();
      settleAllCollectRuns('已停止（未完成）');
    }
  }, []);

  // 可视化采集的可中断等待（每 300ms 检查一次，停止后尽快退出）
  const visualWait = async (ms: number) => {
    const step = 300;
    let waited = 0;
    while (waited < ms && visualActiveRef.current) {
      await sleep(step);
      waited += step;
    }
  };

  // 采集任务卡片写入（与「任务进度」页共用 taskRuns）：同 id 覆盖更新，createdAt 保留首次时间
  const markCollectRun = useCallback((runId: string, base: Partial<TaskRun>, patch: Partial<TaskRun>) => {
    const existing = useDataStore.getState().taskRuns.find((r) => r.id === runId);
    upsertTaskRun({
      id: runId,
      createdAt: existing?.createdAt || Date.now(),
      status: 'running',
      stage: 'queued',
      stageLabel: '等待开始',
      progress: 0,
      processed: 0,
      discovered: 0,
      analyzed: 0,
      failed: 0,
      attempts: existing?.attempts || 0,
      error: '',
      ...base,
      ...patch,
      updatedAt: Date.now(),
    } as unknown as TaskRun);
  }, [upsertTaskRun]);

  // 本轮采集结束后，把仍未收尾的采集任务标记为「已跳过」（用户停止时避免卡片停在“采集中”）
  const settleCollectRuns = useCallback((runIds: string[], label: string) => {
    for (const rid of runIds) {
      const cur = useDataStore.getState().taskRuns.find((r) => r.id === rid);
      if (cur && (cur.status === 'running' || cur.status === 'queued')) {
        updateTaskRun(rid, { status: 'skipped', stageLabel: label, updatedAt: Date.now() });
      }
    }
  }, [updateTaskRun]);

  /**
   * 可视化采集（内置浏览器 webview 链路，**已多平台化**）：
   *   BOSS    ：逐卡片滚动 + 高亮 + 点击展开内联详情 + 提取完整信息（原链路不变）
   *   其余平台：列表级采集（滚动 + 高亮，**不点击卡片**）—— 猎聘/智联/前程无忧的搜索页没有
   *             可直接复用的内联详情面板，点卡片会导航走；因此只采卡片字段，详情 JD 按平台
   *             能力补齐（智联：webview.cjs::enrichZhaopinJobDetail 调平台职位详情接口；
   *             猎聘/前程无忧：暂无，只有列表字段。见 webview.cjs::visualCollectListOnly 头注释）。
   * runIds 非空 = 「任务进度」页定向重新采集（仍按平台各自队列过滤）。
   */
  const runVisualCollect = async (platform: JobPlatform = 'boss', runIds?: string[]): Promise<CollectOutcome> => {
    if (visualActiveRef.current) return 'skip';
    ingestedSeenRef.current = new Set(); // 新一采集批重置去重，允许重新扫描
    collectListReadyLoggedRef.current = false; // 新一批重新记录首个「列表就绪」
    visualLoginBlockedRef.current = '';
    // BOSS 登录态：内置 WebView 用 persist:bossclaw 的 wt2 cookie；CloakBrowser 使用独立 profile，
    // 其登录态由页内 page-status / loginWallDetected() 判定（见 ensureBossLogin 的 cloak 短路）；
    // Camoufox 走 runCamoufoxCollect 的引擎自检，不进入本函数。
    // 其余平台的登录态在各自标签页内，由页内 loginWallDetected() 判定后回传 login-required
    // —— 不能拿 BOSS cookie 口径去判断猎聘/智联/前程无忧（会误判成未登录而拒绝采集）。
    if (platform === 'boss' && !(await ensureBossLogin())) return 'skip';
    const cfg0 = useSettingsStore.getState().config;
    if (isLockedOut(cfg0)) {
      message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg0) / 60000)} 分钟），暂不能采集`);
      return 'skip';
    }
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return 'skip'; }
    // 无关键字采集不依赖「投递方向」（方向仅提供关键词），故该模式下不强制先确认方向
    if (!cfg0.collectWithoutKeyword && !directionPlan?.confirmed) { message.warning('请先到「投递方向」确认方向'); return 'skip'; }
    if (cfg0.collectWithoutKeyword) addLog('warn', NO_KEYWORD_SETUP_REMINDER);
    // 搜索队列按平台分源，两条通道口径统一：
    //   BOSS   → searchUrl.ts（官方筛选码 + 城市码表）
    //   其余平台 → platformUrls.ts（城市/薪资/关键词进 URL；猎聘与智联把「基础求职条件」+ HR 活跃度
    //              一并拼进 URL，前程无忧仍只带城市/薪资/关键词）—— 与隐身采集同一构建器
    if (platform === 'boss') await loadBossCityCodes();
    const queue = platform === 'boss'
      ? filterQueueByRunIds('boss', buildSearchQueue(directionPlan, config), runIds)
      : filterQueueByRunIds(platform, buildPlatformSearchQueue(platform, directionPlan, config), runIds);
    if (!queue.length) {
      if (runIds?.length) {
        // 定向重跑：该组合已不在当前搜索条件中（方向/关键词/城市/求职类型被改过）→ 收口卡片并说明原因
        for (const rid of runIds) {
          updateTaskRun(rid, {
            status: 'failed',
            stage: 'failed',
            stageLabel: '该组合已不在当前搜索条件中',
            error: '搜索方向 / 关键词 / 城市 / 求职类型已变更，请到「工作台 → 搜索采集」重新采集',
            updatedAt: Date.now(),
          });
        }
        addLog('warn', '定向重新采集失败：该搜索组合已不在当前搜索条件中');
        message.warning('该搜索组合已不在当前搜索条件中（方向/城市/求职类型可能已变更）');
      } else {
        message.warning('没有可搜索的方向/条件，请先确认投递方向并设置城市/求职类型');
      }
      return 'skip';
    }

    // 全量采集开头先说明队列构成（方向 × 关键词 × 城市 × 求职类型 → 组合数）；定向重采只跑指定组合
    if (runIds?.length) {
      addLog('info', `定向重新采集（${platformLabel(platform)}）：仅执行指定的 ${queue.length} 个搜索组合（不走全量队列）`);
    } else {
      addLog('info', formatCollectQueueSummary(platform, directionPlan, config, queue.length));
      // 先按本次队列把全部组合登记到同一个采集批次（queued），任务进度页聚合显示 0/N 总进度
      registerCollectBatch(platform, queue, newCollectBatchId(platform));
    }

    // BOSS 城市码校验（非 BOSS 平台的城市码由 platformUrls.ts 各自解析并直接进 URL，此处不适用）
    if (platform === 'boss') {
      const unresolvedCities = [...new Set(queue.map((q) => q.location).filter(Boolean))] as string[];
      const badCities = unresolvedCities.filter((loc) => !resolveCityCode(loc));
      if (badCities.length) {
        addLog('warn', `以下目标城市无法识别，将按 BOSS 当前定位城市搜索（请在「设置-求职条件」核对城市名）：${badCities.join('、')}`);
      }
    }

    visualActiveRef.current = true;
    setVisualCollecting(true);
    setVisualPaused(false);
    setVisualItem({ index: 0, total: 0, title: '', company: '', status: '准备中', phase: '' });

    // 采集标签选择（滚动/点击全程可见，不随用户切换标签而漂移）：
    //   BOSS   → 沿用「第一个主标签」（存量行为，不动）；
    //   其余平台 → 优先复用已有同平台标签，否则为该平台新建一个 main 标签。
    //   不能在 BOSS 标签页里导航到猎聘/智联：既污染 BOSS 标签，又把用户视线带走。
    let collectTabId = '';
    if (platform === 'boss') {
      collectTabId = webviewApi.current?.getFirstTabId?.() || webviewApi.current?.getActiveTabId?.() || '';
    } else {
      collectTabId = webviewApi.current?.findTabByPlatform?.(platform) || '';
      if (!collectTabId) {
        collectTabId = webviewApi.current?.openInNewTab?.(queue[0].url, `${platformLabel(platform)} · 采集`, 'main') || '';
        // 等新标签的 webview 挂载；后续 loadURLInTab + waitTabReady 仍会兜底
        if (collectTabId) await sleep(900);
      }
    }
    visualTabRef.current = collectTabId || '';
    if (!collectTabId) {
      visualActiveRef.current = false;
      setVisualCollecting(false);
      message.warning('没有可用标签页，无法启动可视化采集');
      return 'skip';
    }

    // 采集节奏 = max(设置页「采集速度」, 60000/每分钟动作预算)（见 collectPolicy.ts）。
    // 单卡 = 一次滚动 + 一次点击展开 + 1~2 次详情请求，默认配置下收敛到 6 次/分钟；
    // 旧口径直接取 collectSpeedMs（默认 1500ms ≈ 40 岗位/分钟），是账号被限速的主要来源。
    const collectSpeedMs = effectiveCollectGapMs({
      collectSpeedMs: config.collectSpeedMs,
      maxActionsPerMinute: config.maxActionsPerMinute,
    });
    // 搜索页加载等待上限：可配置（设置 → 搜索采集范围控制），默认 30s。
    const pageTimeoutMs = Math.max(5000, Number(config.collectPageTimeoutMs) || 30000);
    // ===== 页面就绪判定（以「页面自身事实」为权威）=====
    // 旧口径只看宿主的加载遮罩状态机（导航事件 + 定时器）：事件序列一异常（重定向 / 子框架 /
    // 定时器被新导航顶掉）就会一直判定「加载中」，而页面其实早已可用（日志刷「加载中」但页面正常）。
    // 现改为：向页内发 page-status 探测，读 document.readyState / 岗位卡片命中数 / 正文长度；
    //   ① 探测能回（说明 preload 已就绪，IPC 不丢）且页面已可用 → 就绪；
    //   ② 遮罩状态只作参考，宽限 2s 后即使遮罩未收敛也按页面事实放行（并记一条诊断日志）。
    const probePage = async (tabId: string): Promise<any | null> => {
      try {
        const st = await webviewApi.current?.pageStatus?.(tabId);
        return st && !st.error ? st : null;
      } catch {
        return null;
      }
    };
    const pageUsable = (st: any): boolean =>
      Boolean(st && (
        Number(st.cards) > 0 ||
        String(st.readyState) === 'complete' ||
        String(st.readyState) === 'interactive' ||
        Number(st.bodyLen) > 1500
      ));
    const describePage = (st: any): string => st
      ? `readyState=${st.readyState}，卡片 ${st.cards}，正文 ${st.bodyLen} 字`
      : '页面探测无响应';

    // ===== 页面就绪等待：返回「是否就绪」+「未就绪的原因」=====
    // 未登录（命中登录墙）与加载超时是两种完全不同的故障：前者应立即收口本平台并提示用户去登录，
    // 只有后者才该重载重试。旧实现只回 boolean，两者都被归成「搜索页加载超时」，
    // 用户拿到的建议是「把等待上限调大」——而真正的原因是没登录，越调越白等。
    type PageReadyResult = {
      ready: boolean;
      reason: 'ok' | 'login' | 'timeout' | 'stopped';
      /** 最近一次**有响应**的页面事实；全程无响应时为 null ⇒ preload 未注入 / 页面未加载 */
      st: any | null;
      probes: number;
      okProbes: number;
    };
    // 登录墙判定：命中登录特征 **且** 一张岗位卡都没有。
    // 双条件是必须的守卫——正常搜索页的顶部登录按钮 / 弹窗残留也会让 loginWall 为 true，
    // 但那种页面一定有岗位卡片，不能据此把平台判成未登录而中断采集。
    const loginWallHit = (st: any): boolean =>
      Boolean(st && st.loginWall && !(Number(st.cards) > 0));
    const describeProbe = (r: PageReadyResult): string => {
      const base = `页面探测 ${r.okProbes}/${r.probes} 次有响应`;
      if (!r.st) return `${base}，末次仍无响应（preload 未注入或页面未加载）`;
      return `${base}，末次 ${describePage(r.st)}${r.st.url ? `，URL=${String(r.st.url).slice(0, 120)}` : ''}${loginWallHit(r.st) ? '，命中登录特征' : ''}`;
    };

    const waitTabReady = async (tabId: string, timeoutMs: number, keyword: string, expectedUrl: string): Promise<PageReadyResult> => {
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      let lastNotice = 0;
      let staleLogged = false;
      let st: any | null = null;
      let probes = 0;
      let okProbes = 0;
      while (Date.now() < deadline) {
        if (!visualActiveRef.current) return { ready: false, reason: 'stopped', st, probes, okProbes };
        const preloadFlag = Boolean(webviewApi.current?.isPreloadReady?.(tabId));
        const overlay = Boolean(webviewApi.current?.isLoading?.(tabId));
        probes += 1;
        const probed = await probePage(tabId);
        if (probed) okProbes += 1;
        st = probed || st;
        // 登录墙即时收口：页面自身已明确是登录页 → 不再等满两轮超时（省掉 60s 白等，并给出真实原因）
        if (probed && loginWallHit(probed)) {
          addLog('warn', `「${keyword}」页面命中登录墙（${describePage(probed)}）→ 判定为未登录，本平台立即收口`);
          return { ready: false, reason: 'login', st: probed, probes, okProbes };
        }
        // ===== 目标页校验（关键）=====
        // 上一组合的页面**同样**满足 readyState=complete / 卡片>0 / 正文够长，若只按这三个条件放行，
        // 新导航刚发起就会被判「已就绪」，下一轮 loadURLInTab 又把还在加载的页顶掉 →
        // 日志里成片的 ERR_ABORTED + 点到空卡片 + 解析不全。因此必须比对目标页身份。
        const onTarget = Boolean(st?.url) && sameCollectTarget(String(st?.url), expectedUrl);
        // 探测有响应 ⇒ preload 已就绪（比宿主的标记更可靠）
        const preloadOk = preloadFlag || Boolean(st);
        if (probed && !onTarget && pageUsable(probed) && !staleLogged) {
          staleLogged = true;
          addLog(
            'info',
            sameCollectPath(String(probed.url || ''), expectedUrl)
              ? `「${keyword}」当前页面仍是上一组合（${String(probed.url || '').slice(0, 100)}），继续等待目标页`
              : `「${keyword}」当前页面不是目标页（${String(probed.url || '').slice(0, 100)}），继续等待`,
          );
        }
        if (preloadOk && pageUsable(st) && onTarget) {
          if (!overlay) {
            addLog('info', `「${keyword}」页面就绪（${describePage(st)}，耗时 ${Math.round((Date.now() - startedAt) / 1000)}s）`);
            return { ready: true, reason: 'ok', st, probes, okProbes };
          }
          // 页面已可用但遮罩状态未收敛：宽限 2s 后以页面事实为准放行
          if (Date.now() - startedAt > 2000) {
            addLog('info', `「${keyword}」页面就绪（${describePage(st)}）——加载遮罩状态未收敛，已按页面状态放行，不影响采集`);
            return { ready: true, reason: 'ok', st, probes, okProbes };
          }
        }
        if (Date.now() - lastNotice > 5000) {
          lastNotice = Date.now();
          const waited = Math.round((Date.now() - startedAt) / 1000);
          addLog('info', `「${keyword}」等待页面加载…（已 ${waited}s / 上限 ${Math.round(timeoutMs / 1000)}s；preload ${preloadOk ? '就绪' : '等待中'}，加载遮罩 ${overlay ? '显示中' : '已隐藏'}，${describePage(st)}）`);
        }
        await sleep(300);
      }
      return { ready: false, reason: 'timeout', st, probes, okProbes };
    };

    addLog('info', `开始可视化采集（${platformLabel(platform)}）：共 ${queue.length} 个搜索组合，${platform === 'boss' ? '逐岗位平滑滚动 + 高亮 + 点击展开详情' : '列表级滚动 + 高亮（不点开详情，详情 JD 按平台详情接口补齐）'}${cfg0.collectWithoutKeyword ? '（无关键字模式：链接不带 query，仅保留城市 / 求职类型等筛选）' : ''}`);
    // 本批采集任务的 runId（用于结束时把未收尾的卡片统一收口）
    const batchRunIds: string[] = [];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const item = queue[qi];
      if (!visualActiveRef.current) break;
      // 该平台未登录：后续搜索组合必然同样失败 → 立即收口（登录墙判定在页内完成，不靠猜）
      if (visualLoginBlockedRef.current) break;
      addLog('info', `可视化采集「${item.keyword}」· ${item.location || '全国'} · ${item.employmentType || '不限'}（${qi + 1}/${queue.length}）`);
      let tabId = collectTabId;
      if (!webviewApi.current?.hasTab(tabId)) {
        const t = webviewApi.current?.getFirstTabId?.() || webviewApi.current?.getActiveTabId?.();
        if (!t) break;
        tabId = t;
        visualTabRef.current = tabId;
      }

      // 采集任务卡片（写入 taskRuns → 「任务进度」页实时出现/更新对应卡片）
      const runId = collectRunId(platform, item);
      batchRunIds.push(runId);
      const baseRun: Partial<TaskRun> = {
        directionId: item.directionId,
        directionName: item.directionName || '采集',
        directionPriority: item.directionPriority ?? 0,
        directionScore: item.directionScore ?? 0,
        keyword: item.keyword,
        location: item.location,
        employmentType: item.employmentType,
      };
      // 切换当前采集组合：重置实时进度标记，进度条从 2% 起跑（页内事件回传继续推进）
      activeCollectRunRef.current = runId;
      collectProgressMarks.delete(runId);
      markCollectRun(runId, baseRun, {
        status: 'running',
        stage: 'queued',
        stageLabel: `搜索页加载中（${qi + 1}/${queue.length}）`,
        progress: 2,
      });

      // 先跳转到搜索页链接，等 preload 就绪 + 加载遮罩消失（页面真正可注入）
      webviewApi.current?.loadURLInTab(tabId, item.url);
      const kwLabel = keywordLabel(item.keyword);
      let waitRes = await waitTabReady(tabId, pageTimeoutMs, kwLabel, item.url);
      // 未登录 / 登录态失效属「平台级」故障：**不重试**（重试只会再白等一整轮），
      // 记录原因后由主循环收口本平台剩余搜索组合（与 collectFaultScope 的平台级口径一致）。
      if (!waitRes.ready && waitRes.reason === 'login') {
        const blocked = `${kwLabel} 未登录或登录态已失效（页面命中登录墙）`;
        visualLoginBlockedRef.current = blocked;
        markCollectRun(runId, baseRun, {
          status: 'failed',
          stage: 'failed',
          stageLabel: '未登录，无法采集',
          error: '未登录或登录态已失效：请先在内置浏览器登录该平台后再采集',
          progress: 100,
        });
        activeCollectRunRef.current = '';
        collectProgressMarks.delete(runId);
        alertCollectIssue(
          'login',
          '采集已中断：需要登录 / 验证',
          '请到右侧内置浏览器完成登录或安全验证，然后重新开始采集。',
          blocked,
        );
        continue;
      }
      if (!waitRes.ready && waitRes.reason === 'timeout' && visualActiveRef.current) {
        // 首次等待超时：重载一次再等一轮（BOSS 偶发首屏挂起 / 重定向吞掉导航事件导致标记不翻转）
        addLog('warn', `「${kwLabel}」页面首次加载超时（${Math.round(pageTimeoutMs / 1000)}s；${describeProbe(waitRes)}），自动重载重试一次…`);
        webviewApi.current?.loadURLInTab(tabId, item.url);
        waitRes = await waitTabReady(tabId, pageTimeoutMs, kwLabel, item.url);
      }
      if (!waitRes.ready) {
        if (!visualActiveRef.current) break;
        // 超时诊断随日志一起给出：区分「页面根本没加载出来」与「preload 未注入」（后者探测 0 次响应）
        const probeDiag = describeProbe(waitRes);
        // 归因顺序对齐真实故障分布：本地实测中「页面加载慢」远少于「手动打开就打不开（网络/代理/平台慢）」
        // 与「登录态失效被重定向」。旧文案只教「调大等待上限」，会把用户引向无效方向（越调越白等）——
        // 只有确认页面本身慢时，调大上限才有意义，故降为末选并注明前提。
        addLog(
          'warn',
          `「${kwLabel}」搜索页加载超时（已重载重试 1 次；单次等待上限 ${Math.round(pageTimeoutMs / 1000)}s），跳过该组合。诊断：${probeDiag}。` +
            `请先排查：① 在右侧浏览器手动打开该搜索页，能否看到岗位列表（打不开 → 多为网络 / 代理 / 平台响应慢）；` +
            `② BOSS 登录是否仍有效（必要时重新登录）；③ 页面是否被验证 / 中转页挡住。` +
            `确认只是页面本身加载慢，再到「设置 → 搜索采集范围控制 → 搜索页加载等待上限」调大——前三种情况调大上限无效。`
        );
        markCollectRun(runId, baseRun, {
          status: 'failed',
          stage: 'failed',
          stageLabel: '搜索页加载超时',
          error: `搜索页加载超时（${Math.round(pageTimeoutMs / 1000)}s × 2 次）；${probeDiag}`,
          progress: 100,
        });
        activeCollectRunRef.current = '';
        collectProgressMarks.delete(runId);
        alertCollectIssue(
          'page-timeout',
          '采集页面加载失败',
          '有搜索组合连续两次加载超时，已跳过。若页面出现验证 / 登录，请先在右侧浏览器人工处理后再重新采集。',
          probeDiag,
        );
        continue;
      }
      await visualWait(2500);
      if (!visualActiveRef.current) break;

      const before = ingestedSeenRef.current.size;
      // 页面已就绪：进度推进到 12%，随后由页内 list-ready / 逐卡事件持续更新
      writeCollectRunProgress(runId, 12, `页面就绪，准备采集（${qi + 1}/${queue.length}）`, true);
      // 列表首屏等待上限同步跟随「搜索页加载等待上限」，避免页面已就绪但列表仍在渲染时被提前判空
      // 接入设置约束：listAutoScroll（是否自动下拉加载更多，false=只采首屏可见卡）、
      //   listScrollRounds（每批下拉轮数上限，0=滚到物理底部/连续空轮停止）、
      //   maxJobsPerRun（单次采集兜底上限，0 或缺失沿用 webview 内置 1000 防失控）。
      await visualCollectInTab(tabId, {
        settleMs: collectSpeedMs,
        listTimeoutMs: pageTimeoutMs,
        autoScroll: config.listAutoScroll !== false,
        scrollRounds: Number(config.listScrollRounds) > 0 ? Number(config.listScrollRounds) : 0,
        // 单批岗位上限：老配置里的 1000 也会被夹到硬上限（见 collectPolicy.ts）
        maxJobs: effectiveCollectMaxJobs(config.maxJobsPerRun),
        // 平台自检用：preload 以页面 hostname 为权威，不一致时回传 platform-mismatch 诊断
        platform,
      });
      const got = Math.max(0, ingestedSeenRef.current.size - before);
      if (!visualActiveRef.current) { activeCollectRunRef.current = ''; break; }
      writeCollectRunProgress(runId, 98, '本组合采集完成，整理结果…', true);
      markCollectRun(runId, baseRun, {
        status: 'success',
        stage: 'success',
        stageLabel: got > 0 ? `已完成，采集 ${got} 个岗位` : '已完成（无新增岗位）',
        processed: got,
        discovered: got,
        progress: 100,
      });
      activeCollectRunRef.current = '';
      collectProgressMarks.delete(runId);
      await visualWait(800);
    }
    activeCollectRunRef.current = '';
    const wasStopped = !visualActiveRef.current;
    // 用户停止：本批仍在「采集中」的采集任务收口为「已跳过」，避免任务进度页停留在进行中
    if (wasStopped) settleCollectRuns(batchRunIds, '已停止（未完成）');
    const processed = ingestedSeenRef.current.size;
    const loginBlocked = visualLoginBlockedRef.current;
    visualActiveRef.current = false;
    visualTabRef.current = '';
    setVisualCollecting(false);
    setVisualPaused(false);
    setVisualItem((v) => ({ ...v, status: '', phase: '' }));
    recomputeStats();
    addLog(
      wasStopped ? 'warn' : 'success',
      loginBlocked
        ? `可视化采集（${platformLabel(platform)}）未执行：${loginBlocked}`
        : `可视化采集${wasStopped ? '已停止' : '完成'}：共处理 ${processed} 个岗位（已按条件过滤入库）`
    );
    if (useAppStore.getState().autoAssist) requestRunNext();
    // 未登录属「平台级」故障：只跳过本平台，剩余平台继续（与 collectFaultScope 的平台级口径一致）
    return loginBlocked ? 'skip' : 'done';
  };

  // ===== Camoufox 隐身采集（可选增强，保留）——多平台：按 platform 参数走对应平台模块 =====
  /**
   * 采集单平台的续行信号（对齐 BossHunter `collection/orchestrator.py` 的平台级故障隔离）：
   *   'done'  正常跑完（含「无岗位」）→ 继续下一平台；
   *   'skip'  平台级不可用（未启用/未登录/冷却期/无可用组合）→ 跳过本平台，后续平台继续；
   *   'abort' 需要人工确认的阻断（风控 35/36、平台受限 32、环境异常 37/38）→ 整批队列中止。
   * 判定唯一入口 = platforms.ts 的 collectFaultScope()，勿在此硬编码码值。
   */
  type CollectOutcome = 'done' | 'skip' | 'abort';

  const runCamoufoxCollect = async (platform: JobPlatform = 'boss', runIds?: string[]): Promise<CollectOutcome> => {
    if (cfxActiveRef.current) return 'skip';
    ingestedSeenRef.current = new Set(); // 新一采集批重置去重，允许重新扫描
    const cfg0 = useSettingsStore.getState().config;
    const cfx0 = cfg0.camoufox || { enabled: false, os: 'windows', pages: 1, prefer: false };
    if (!cfx0.enabled) { message.warning('请在「设置 → Camoufox 隐身引擎」启用后再使用'); return 'skip'; }
    if (isLockedOut(cfg0)) {
      message.warning(`账号处于冷却期（剩余约 ${Math.ceil(cooldownRemaining(cfg0) / 60000)} 分钟），暂不能隐身采集`);
      return 'skip';
    }
    if (!profile) { message.warning('请先在简历中心生成职业画像'); return 'skip'; }
    // 无关键字采集不依赖「投递方向」（方向仅提供关键词），故该模式下不强制先确认方向
    if (!cfg0.collectWithoutKeyword && !directionPlan?.confirmed) { message.warning('请先到「投递方向」确认方向'); return 'skip'; }
    if (cfg0.collectWithoutKeyword) addLog('warn', NO_KEYWORD_SETUP_REMINDER);
    const st = await camoufoxStatus(platform);
    if (!st.ready) { message.warning('Camoufox 引擎未就绪：' + (st.message || '请到设置页检测并安装 camoufox')); return 'skip'; }
    if (!st.engine?.loggedIn) {
      message.warning(`平台「${platformLabel(platform)}」未登录 Camoufox，请先到「设置 → 招聘平台」扫码登录后再采集`);
      // 登录墙属「当前平台」本地故障：其它平台登录态各自独立，不受影响（BossHunter orchestrator 口径）
      return 'skip';
    }
    if (platform === 'boss') await loadBossCityCodes();
    const queue = platform === 'boss'
      ? filterQueueByRunIds('boss', buildSearchQueue(directionPlan, config), runIds)
      : filterQueueByRunIds(platform, buildPlatformSearchQueue(platform, directionPlan, config), runIds);
    if (!queue.length) {
      if (runIds?.length) {
        for (const rid of runIds) {
          updateTaskRun(rid, {
            status: 'failed',
            stage: 'failed',
            stageLabel: '该组合已不在当前搜索条件中',
            error: '搜索方向 / 关键词 / 城市 / 求职类型已变更，请到「工作台 → 搜索采集」重新采集',
            updatedAt: Date.now(),
          });
        }
        addLog('warn', `定向重新采集失败（${platformLabel(platform)}）：该搜索组合已不在当前搜索条件中`);
        message.warning('该搜索组合已不在当前搜索条件中（方向/城市/求职类型可能已变更）');
      } else {
        message.warning('没有可搜索的方向/条件，请先确认投递方向并设置城市/求职类型');
      }
      return 'skip';
    }
    const pfLabel = platformLabel(platform);

    // 隐身采集开头同样说明队列构成；定向重采只跑指定组合
    if (runIds?.length) {
      addLog('info', `定向重新采集（${pfLabel}）：仅执行指定的 ${queue.length} 个搜索组合（不走全量队列）`);
    } else {
      addLog('info', formatCollectQueueSummary(platform, directionPlan, config, queue.length));
      // 同样按批次预登记全部组合，任务进度页与可视化采集口径一致
      registerCollectBatch(platform, queue, newCollectBatchId(platform));
    }

    cfxActiveRef.current = true;
    setCfxCollecting(true);
    let collectedCount = 0;
    let lastCode: number | null = null;
    // 队列级阻断标记：一旦命中风控/环境异常，本平台收尾后整批队列必须中止（不再跑后续平台）
    let queueAborted = false;
    // 定向重新采集（runIds 非空）语义 = 用户明确要求重跑该组合 → 忽略断点续采强制重采
    const forceRecheck = Boolean(runIds?.length);
    addLog('info', `开始 Camoufox 隐身采集（${pfLabel}）：共 ${queue.length} 个搜索组合（指纹伪装：${cfx0.os}，页数：${cfx0.pages}）${cfg0.collectWithoutKeyword ? '（无关键字模式：链接不带关键词，仅保留城市等筛选）' : ''}`);
    const cfxRunIds: string[] = [];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const item = queue[qi];
      if (!cfxActiveRef.current) break;
      const cityCode = platform === 'boss' ? (resolveCityCode(item.location) || '100010000') : String(item.location || '全国');
      // 基础求职条件：
      //  - 非 BOSS：队列项自带 criteria（platformUrls.ts 构造，城市/薪资/关键词已在 URL 里，
      //    其余筛选随 criteria 下发，由 Python 侧 platform filters 翻译成本平台参数）。
      //  - BOSS：内置浏览器通道把这些筛选拼进 URL（searchUrl.ts），隐身通道此前**完全丢弃**
      //    （issue #7 第五节）→ 这里用队列项里同一批字段拼出 criteria，让两通道筛出同一批岗位。
      //    薪资不参与：内置浏览器通道的 BOSS 队列也不带 salary（薪资是期望值，硬筛会误杀），保持一致。
      const itemCriteria = platform === 'boss'
        ? bossCriteriaFromQueueItem(item as SearchQueueItem)
        : (item as PlatformSearchQueueItem).criteria;
      const criteriaNote = describePlatformCriteria(itemCriteria);
      addLog('info', `隐身搜索（${pfLabel}）「${item.keyword}」· ${item.location || '全国'} · ${item.employmentType || '不限'}（${qi + 1}/${queue.length}）${criteriaNote ? ` · 基础求职条件：${criteriaNote}` : ''}`);
      // 采集任务卡片（与「任务进度」页共用 taskRuns）
      const runId = collectRunId(platform, item);
      cfxRunIds.push(runId);
      const baseRun: Partial<TaskRun> = {
        directionId: item.directionId,
        directionName: item.directionName || '采集',
        directionPriority: item.directionPriority ?? 0,
        directionScore: item.directionScore ?? 0,
        keyword: item.keyword,
        location: item.location,
        employmentType: item.employmentType,
      };
      // 切换当前采集组合：重置实时进度标记，进度条从 5% 起跑
      activeCollectRunRef.current = runId;
      collectProgressMarks.delete(runId);
      markCollectRun(runId, baseRun, {
        status: 'running',
        stage: 'queued',
        stageLabel: `隐身采集中（${qi + 1}/${queue.length}）`,
        progress: 5,
      });
      lastCode = null; // 每组重置：故障范围判定与 catch 兜底只看本组结果，避免沿用上一组残留码
      try {
        // M-11：透传断点续采 TTL 配置（仅 platforms 非敏感子集；严禁整份 config，含 API Key）
        const result = await camoufoxSearch(item.keyword, cityCode, cfx0.pages || 1, cfx0.os, platform, itemCriteria, forceRecheck, { platforms: config.platforms });
        if (result.skipped) {
          // 断点续采命中：既非失败、也非「无岗位」，单独记账便于用户理解「为什么没采」
          addLog('info', `「${keywordLabel(item.keyword)}」跳过本次采集：${result.message || '近期已采过（断点续采）'}`);
          markCollectRun(runId, baseRun, {
            status: 'success',
            stage: 'success',
            stageLabel: '断点续采跳过（近期已采过）',
            progress: 100,
          });
        } else if (result.ok && result.jobs?.length) {
          writeCollectRunProgress(runId, 80, `搜索完成（${result.jobs.length} 个岗位），开始入库…`, true);
          let added = 0;
          for (let ji = 0; ji < result.jobs.length; ji += 1) {
            const j = result.jobs[ji];
            if (!cfxActiveRef.current) break;
            const ingested = await ingestJob(camoufoxJobToMeta(j, platform));
            if (ingested) added += 1;
            writeCollectRunProgress(runId, 80 + 18 * ((ji + 1) / result.jobs.length), `入库中（${ji + 1}/${result.jobs.length}）`);
            await sleep(600 + Math.random() * 900);
          }
          collectedCount += added;
          addLog('success', `「${keywordLabel(item.keyword)}」隐身搜索到 ${result.jobs.length} 个岗位，入库 ${added} 个`);
          markCollectRun(runId, baseRun, {
            status: 'success',
            stage: 'success',
            stageLabel: `已完成，入库 ${added} 个岗位`,
            processed: added,
            discovered: added,
            progress: 100,
          });
        } else {
          lastCode = result.code ?? null;
          const errMsg = result.message || result.error || '无岗位';
          // 故障影响范围：队列级（风控/受限/环境异常）→ 本平台收尾后整批中止；
          // 平台级（未登录/单次动作失败）→ 只收尾本平台，后续平台继续。
          if (collectFaultScope(lastCode) === 'queue') queueAborted = true;
          // 风控一律走 handleRisk（唯一入口）：冷却 + 暂停 + 日志 + **Windows 通知 + 弹框**。
          // 旧实现只写日志与冷却 —— 窗口在托盘里时用户看不到，等发现时已是下一级封禁。
          if (isCamoufoxStopCode(lastCode)) {
            addLog('error', `隐身采集命中风控码 ${lastCode}（「${keywordLabel(item.keyword)}」）：${result.message || ''}`);
            markCollectRun(runId, baseRun, {
              status: 'failed', stage: 'failed', stageLabel: `风控码 ${lastCode}`, error: errMsg,
              progress: 100,
            });
            handleRisk(lastCode, `隐身采集命中风控码 ${lastCode}：${errMsg}`, { deferPending: true });
            break;
          }
          if (isCamoufoxEnvCode(lastCode)) {
            addLog('error', `隐身采集命中环境异常码 ${lastCode}（「${keywordLabel(item.keyword)}」）：${result.message || ''}。请先到「设置 → Camoufox 隐身引擎」扫码登录后再试。`);
            markCollectRun(runId, baseRun, {
              status: 'failed', stage: 'failed', stageLabel: `环境异常码 ${lastCode}`, error: errMsg,
              progress: 100,
            });
            handleRisk(lastCode, `隐身采集命中环境异常码 ${lastCode}：${errMsg}`, { deferPending: true });
            break;
          }
          addLog('warn', `隐身搜索「${keywordLabel(item.keyword)}」返回空：${errMsg}`);
          markCollectRun(runId, baseRun, {
            status: 'success', stage: 'success', stageLabel: `已完成（无岗位：${errMsg.slice(0, 20)}）`,
            progress: 100,
          });
        }
      } catch (e: any) {
        addLog('error', `隐身搜索「${keywordLabel(item.keyword)}」失败：${e?.message || e}`);
        markCollectRun(runId, baseRun, {
          status: 'failed', stage: 'failed', stageLabel: '隐身搜索失败', error: String(e?.message || e),
          progress: 100,
        });
        if (isCamoufoxStopCode(lastCode)) { queueAborted = true; break; }
      }
      activeCollectRunRef.current = '';
      collectProgressMarks.delete(runId);
      if (cfxActiveRef.current) await sleep(1500 + Math.random() * 1000);
    }
    // 用户停止 / 风控中断：未收尾的采集任务统一收口为「已跳过」
    settleCollectRuns(cfxRunIds, '已停止（未完成）');
    cfxActiveRef.current = false;
    setCfxCollecting(false);
    recomputeStats();
    addLog(collectedCount > 0 ? 'success' : 'info', `Camoufox 隐身采集结束（${pfLabel}）：共入库 ${collectedCount} 个岗位`);
    if (useAppStore.getState().autoAssist) requestRunNext();
    // 队列级阻断 → 上报 'abort'，由整批采集循环决定是否继续剩余平台
    return queueAborted ? 'abort' : 'done';
  };

  const camoufoxJobToMeta = (j: CamoufoxJob, platform: JobPlatform = 'boss'): JobMeta => ({
    platform,
    title: j.title,
    company: j.company,
    salary: decodeSalaryDigits(j.salary),
    location: j.location,
    description: j.description,
    url: j.url,
    jobId: j.jobId,
    skills: Array.isArray(j.skills) ? j.skills : [],
    labels: Array.isArray(j.labels) ? j.labels : [],
    welfare: Array.isArray(j.welfare) ? j.welfare : [],
    recruiterName: j.recruiterName || '',
    publishTime: j.publishTime || '',
  });

  /** 按指定平台执行一次采集（等待完成），返回本平台对整批队列的续行信号。
   *
   * 引擎选择（**全平台统一语义**）：
   *   camoufox.enabled → Camoufox 隐身引擎通道（词级断点续采；BOSS 逐岗取详情，
   *                      非 BOSS 平台骨架 `camoufox/platforms/base.py` 目前只有列表级）
   *   否则             → 内置浏览器 webview 可视化采集（BOSS 详情级 / 其余平台列表级，
   *                      智联的列表卡 JD 由 webview 侧按平台详情接口补齐）
   * 历史行为是「非 BOSS 只能走 Camoufox」（当时 webview 链路只有 BOSS 选择器）；2026-09-15
   * webview 多平台化后放开闸门 —— 未安装 Camoufox 内核也能采集非 BOSS 平台（列表级）。
   * runIds 非空时只重跑这些搜索组合（「任务进度」页「开始/继续」的定向采集，忽略断点续采）。 */
  const runCollectFor = async (platform: JobPlatform, runIds?: string[]): Promise<CollectOutcome> => {
    if (config.camoufox?.enabled) return runCamoufoxCollect(platform, runIds);
    return runVisualCollect(platform, runIds);
  };

  /** 手动「搜索采集」入口：按当前所选平台串行采集（不等待，引擎常驻执行） */
  const startCollect = () => {
    // 至少一个平台：UI 已兜底回填，此处再做一次防御性检查
    const targets = searchPlatforms.length
      ? searchPlatforms
      : (sortedEnabledPlatforms(config)[0] ? [sortedEnabledPlatforms(config)[0]] : []);
    if (!targets.length) { message.warning('请先在「设置 → 招聘平台」启用至少一个招聘平台'); return; }
    if (targets.length > 1) {
      addLog('info', `手动串行采集（${targets.map((p) => platformLabel(p)).join(' → ')}）`);
    }
    void (async () => {
      for (const pf of targets) {
        // 中途有手动采集介入则不再启动剩余平台（各引擎入口自带 busy 防御）
        if (visualActiveRef.current || cfxActiveRef.current) break;
        let outcome: CollectOutcome = 'done';
        try {
          outcome = await runCollectFor(pf);
        } catch (e) {
          addLog('error', `采集平台「${platformLabel(pf)}」执行失败：${String((e as Error)?.message || e)}`);
          settleAllCollectRuns('采集异常中止', 'failed', `采集执行失败：${String((e as Error)?.message || e)}`);
        }
        // 队列级阻断（风控/受限/环境异常）：不再继续剩余平台，交人工确认后再采（BossHunter orchestrator 口径）
        if (outcome === 'abort') {
          addLog('warn', `采集批次已中止：平台「${platformLabel(pf)}」触发需人工确认的阻断，剩余平台不再继续`);
          break;
        }
      }
    })();
  };

  const stopAllCollect = () => {
    controlCollect('stop');
    cfxActiveRef.current = false;
    setCfxCollecting(false);
    addLog('warn', '已停止采集');
  };

  // 定时任务「采集」触发：消费 collectRequest 调用本组件采集入口（跨页可触发，因本组件常驻挂载）。
  // 目标平台：任务圈定（req.platforms）→ 逐一采集；未圈定 → 当前全部已启用平台。
  // 采集请求消费：来源两类 —— ①定时任务（platforms，整批采集）；②「任务进度」页「开始/继续」（runIds，定向重跑单组合）。
  useEffect(() => {
    if (!collectRequest) return;
    const runIdsAll = collectRequest.runIds?.length ? collectRequest.runIds : undefined;
    // 防御：已有采集在进行中则不叠加，仅清除请求（下个周期到点会再次触发）
    if (visualActiveRef.current || cfxActiveRef.current) {
      if (runIdsAll) {
        // 定向请求被拒：收口卡片，避免长期停在「已加入采集队列」
        for (const rid of runIdsAll) {
          updateTaskRun(rid, { status: 'skipped', stageLabel: '采集执行中，请稍后重试', updatedAt: Date.now() });
        }
        message.warning('已有采集正在执行，请稍后再试');
      }
      useScheduleStore.getState().setCollectRequest(null);
      return;
    }
    useScheduleStore.getState().setCollectRequest(null);
    // 定向请求：目标平台由 runId 前缀反推（避免误跑到其它平台的完整队列）
    const targets = runIdsAll
      ? platformsFromRunIds(runIdsAll)
      : collectRequest.platforms?.length
        ? collectRequest.platforms
        : sortedEnabledPlatforms(config);
    if (!targets.length) return;
    addLog(
      'info',
      runIdsAll
        ? `按任务定向重新采集（平台：${targets.map((p) => platformLabel(p)).join('/')}，组合 ${runIdsAll.length} 个）`
        : `定时任务触发搜索采集（平台：${targets.map((p) => platformLabel(p)).join('/')}）`
    );
    void (async () => {
      for (const pf of targets) {
        // 中途有手动采集介入则不再启动剩余平台（各引擎入口自带 busy 防御）
        if (visualActiveRef.current || cfxActiveRef.current) break;
        // 只把属于该平台的 runId 传下去（空数组会被视为「整批」，故此处必须过滤）
        const ids = runIdsAll?.filter((id) => String(id).split('_')[1] === pf);
        let outcome: CollectOutcome = 'done';
        try {
          outcome = await runCollectFor(pf, ids);
        } catch (e) {
          addLog('error', `采集平台「${platformLabel(pf)}」执行失败：${String((e as Error)?.message || e)}`);
          settleAllCollectRuns('采集异常中止', 'failed', `采集执行失败：${String((e as Error)?.message || e)}`);
        }
        // 队列级阻断：定时采集同样整批中止，避免在风控/受限状态下继续打其它平台
        if (outcome === 'abort') {
          addLog('warn', `定时采集已中止：平台「${platformLabel(pf)}」触发需人工确认的阻断，剩余平台不再继续`);
          break;
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectRequest, config.camoufox?.enabled]);

  /** P01：经互斥守卫调度 runNext，所有入口统一走此函数避免并发重叠投递 */
  function requestRunNext() {
    if (runNextLock.current) { runNextQueued.current = true; return; }
    runNextLock.current = true;
    runNextQueued.current = false;
    void (async () => {
      try {
        await runNextRef.current();
      } finally {
        runNextLock.current = false;
        // 暂停态收口：本轮通道（含在途暂停）结束后统一清掉活动岗位，避免界面停留在「投递中」卡片
        if (!useAppStore.getState().autoAssist) {
          setActiveId(null);
          setApplyStage(null);
        }
        if (runNextQueued.current) {
          runNextQueued.current = false;
          requestRunNext();
        }
      }
    })();
  }

  // ---- 投递通道拆分（P4-02）：runNext 只保留「选岗位 + 预检 + 分派」。
  // 三条互异通道（非 BOSS DOM / Camoufox 隐身 / BOSS DOM）各自成函数，锁的 claim/release
  // 收进各自的 try/finally，把原先单函数 340 行 / 31 个 return 分散到函数边界（H8）。----

  /** 通道 A：非 BOSS 平台 DOM 投递（猎聘/智联/51Job；新建对应平台标签页） */
  const deliverNonBoss = async (candidate: PendingItem, url: string): Promise<void> => {
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    // 猎聘 chat 口径：必须把该岗位**最新**招呼语传入聊天发送流程（发送成功以「新增本人文字气泡」为准）。
    // 队列中同一岗位的招呼语可能已被后续编辑覆盖，故一律从 store 读 live 值，不用闭包里的旧 candidate。
    // 招呼语过短时先暂停自动沟通，避免用空文案走完「打开会话 → 点发送」却什么都发不出去。
    const liveCandidate = useDataStore.getState().pending.find((p) => p.id === candidate.id);
    const greeting = String(liveCandidate?.deliveryGreeting || liveCandidate?.analysis?.greeting || candidate.deliveryGreeting || candidate.analysis?.greeting || '').trim();
    if (pf === 'liepin' && greeting.length < 8) {
      pauseAssist('猎聘招呼语为空或过短，请先补充招呼语再投递');
      return;
    }
    if (!claimDelivery(candidate.id, pf)) {
      addLog('warn', `岗位正由后台「自动沟通」投递，工作台已跳过：${candidate.job?.title || '岗位'}`);
      // 不降级状态：该岗位是 approved_queue（「投递中」），只是本轮投递权被后台占用。
      // 历史 bug：此处曾写 status:'approved' 把它打回「待投递」，造成状态机倒流
      // （approved_queue → approved）——用户看到的就是「按钮从已批准状态撤回」。
      // 正确做法：保持队列态，本轮让给后台；后台跑完（sent/failed）后状态自有其归属，
      // 若仍未投递则后续 runNext 会重新参与竞争，无需在此改写状态。
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    setApplyStage('open_job');
    addLog('info', `通过「${platformLabel(pf)}」新标签页投递：${candidate.job?.title || '岗位'}`);
    // 猎聘必须把本岗位实际招呼语传入聊天发送流程（发送+确认在 platform-apply 内完成）；
    // 智联「继续沟通」的招呼语发送仍移交「自动沟通」引擎处理，不在工作台路径携带 greeting。
    let r: any;
    deliveryInFlightRef.current = true;
    try {
      // 非 BOSS 路径的 platformApply 内部自行「打开标签页 + 下发投递」，无法把加载与节流拆开并行，
      // 因此与串行版本保持一致：先等满岗位间隔再执行（安全语义优先于观感）。
      await awaitDeliveryGap();
      // 暂停发生在投递动作下发之前：直接收口，岗位保持「投递中」队列态（不算失败，也不开标签页）
      if (deliveryAbortRef.current) {
        addLog('warn', `已暂停：${candidate.job?.title || '岗位'}（投递动作未下发，岗位仍在投递队列中）`);
        return;
      }
      r = await webviewApi.current?.platformApply(url, pf, candidate.job, greeting);
    } catch (e) {
      r = { ok: false, stage: 'failed', error: String((e as Error)?.message || e) };
    } finally {
      deliveryInFlightRef.current = false;
      releaseDelivery(candidate.id, pf); // 锁绝不泄漏
    }
    const res = r || {};
    const nTitle = candidate.job?.title || '岗位';
    if (res.ok && res.stage === 'success') {
      handleDelivered(candidate.id, res.tabId);
      return;
    }
    if (res.external) {
      updatePending(candidate.id, { status: 'skipped', error: res.message || '外部网申岗位，跳过' });
      addLog('warn', `已跳过外部网申岗位：${nTitle}`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'stop') {
      updatePending(candidate.id, { status: 'skipped', error: res.message || '该平台今日投递已达上限' });
      addLog('warn', `跳过：${nTitle}（${res.message || '该平台今日投递已达上限'}）`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'skip') {
      // 「已投递/已沟通」不是失败：按跳过收口（与 external 同口径），避免重复打扰同一 HR 也避免误报失败
      updatePending(candidate.id, { status: 'skipped', error: res.message || '该岗位此前已投递/已沟通，跳过' });
      addLog('warn', `跳过：${nTitle}（${res.message || '该岗位此前已投递/已沟通'}）`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'continue_chat') {
      // 「继续沟通」入口：已建立会话（此前已投递/已沟通过）。招呼语发送移交「自动沟通」队列
      // （status=opened，AutoChat 接管），并从工作台投递队列移除（防重复打扰同一 HR）。
      updatePending(candidate.id, { status: 'opened', error: '' });
      addLog('warn', `${nTitle}：检测到「继续沟通」（已建立会话），已移入自动沟通队列`);
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (res.stage === 'login') {
      // 该平台未登录：后续岗位必然同样失败 → 立即收口并暂停引擎（与采集侧 login-required 同口径，不逐个白试）
      updatePending(candidate.id, { status: 'skipped', error: res.message || '平台未登录，已跳过该岗位' });
      if (res.tabId) webviewApi.current?.closeTab(res.tabId);
      setApplyStage(null); recomputeStats();
      pauseAssist(`${res.message || '平台未登录'}。已暂停投递引擎：请在对应平台标签页完成登录后重新启动投递。`);
      return;
    }
    if (res.stage === 'risk') {
      handleRisk(res.code, res.message || ''); // 保留标签供人工核对
      return;
    }
    const errMsg = res.error || res.message || '投递失败';
    updatePending(candidate.id, { status: 'failed', error: errMsg });
    addLog('error', `投递失败：${nTitle}（${errMsg}）`);
    if (res.needsReview) {
      // 猎聘 chat 口径：没能确认到「新增本人文字气泡」时证据不足 —— 保留会话标签供人工核对，
      // 既不自动重试也不继续下一条（避免重复给同一 HR 发消息）。
      setApplyStage(null); recomputeStats();
      pauseAssist(errMsg);
      return;
    }
    if (res.tabId) webviewApi.current?.closeTab(res.tabId);
    setApplyStage(null); recomputeStats();
    if (useAppStore.getState().autoAssist) {
      addLog('warn', '继续投递下一个岗位');
      requestRunNext();
    } else {
      addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
    }
  };

  /** 通道 B：Camoufox 隐身投递（可选，设置「优先走隐身通道」时；仅 BOSS） */
  const deliverCamoufox = async (candidate: PendingItem): Promise<void> => {
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    const cfx0 = useSettingsStore.getState().config.camoufox || { enabled: false, os: 'windows', pages: 1, prefer: false };
    if (!(cfx0.enabled && cfx0.prefer)) return;
    const liveCandidate = useDataStore.getState().pending.find((p) => p.id === candidate.id);
    const greeting = String(liveCandidate?.deliveryGreeting || liveCandidate?.analysis?.greeting || candidate.deliveryGreeting || candidate.analysis?.greeting || '').trim();
    if (!greeting) { pauseAssist('招呼语为空，无法通过 Camoufox 投递，请补充后再试'); return; }
    const jobId = extractEncryptJobId(candidate.job);
    if (!jobId) { pauseAssist('岗位缺少 jobId，无法通过 Camoufox 投递'); return; }
    try {
      deliveryInFlightRef.current = true;
      setApplyStage('open_job');
      addLog('info', `通过 Camoufox 隐身通道投递：${candidate.job?.title || '岗位'}`);
      const st = await camoufoxStatus();
      if (!st.ready) { pauseAssist('Camoufox 引擎未就绪：' + (st.message || '请到设置页检测')); return; }
      setApplyStage('send_message');
      // 共享占位锁：若该岗位正被后台「自动沟通」投递，则工作台跳过（交给认领方）
      if (!claimDelivery(candidate.id, pf)) {
        addLog('warn', `岗位正由后台「自动沟通」投递，工作台已跳过：${candidate.job?.title || '岗位'}`);
        setApplyStage(null);
        recomputeStats();
        if (useAppStore.getState().autoAssist) requestRunNext();
        return;
      }
      let cfxResult: any;
      try {
        // Camoufox 路径没有可并行的页面加载（发送在独立进程内完成），
        // 因此与串行版本一致：先等满岗位间隔再发送。
        await awaitDeliveryGap();
        if (deliveryAbortRef.current) {
          addLog('warn', `已暂停：${candidate.job?.title || '岗位'}（Camoufox 发送未下发，岗位仍在投递队列中）`);
          return;
        }
        cfxResult = await camoufoxSend(jobId, greeting, cfx0.os);
      } finally {
        releaseDelivery(candidate.id, pf);
      }
      const result = cfxResult;
      if (result.ok && result.sent) {
        handleDelivered(candidate.id);
        return;
      }
      const code = result.code ?? null;
      const msg = result.message || result.error || '投递失败';
      // 「已建立会话」= 该岗位已与 HR 沟通过（继续沟通入口）：不再按新投递判失败，
      // 移入「自动沟通」队列（status=opened，AutoChat 接管），不占用今日投递名额。
      if (/已建立会话|已沟通|继续沟通/.test(msg)) {
        updatePending(candidate.id, { status: 'opened', error: '已建立会话，移入自动沟通队列' });
        addLog('warn', `检测到「继续沟通」（已建立会话），已移入自动沟通队列：${candidate.job?.title || '岗位'}`);
        setApplyStage(null);
        recomputeStats();
        if (useAppStore.getState().autoAssist) requestRunNext();
        return;
      }
      if (isCamoufoxStopCode(code)) {
        // 岗位侧先落终态（本通道就此收手），账号侧统一交给 handleRisk：冷却 + 全局暂停 + 通知 + 弹框
        updatePending(candidate.id, { status: 'failed', error: msg, retryable: false, riskBlocked: true });
        handleRisk(code, `Camoufox 投递命中风控码 ${code}：${msg}`, { deferPending: true });
        return;
      }
      updatePending(candidate.id, { status: 'failed', error: msg });
      addLog('error', `Camoufox 投递失败：${candidate.job?.title || ''}（${msg}）`);
      setApplyStage(null);
      recomputeStats();
      pauseAssist('投递已暂停：Camoufox 投递失败，请人工核对后重试');
      return;
    } catch (e: any) {
      updatePending(candidate.id, { status: 'failed', error: String(e?.message || e) });
      addLog('error', `Camoufox 投递异常：${e?.message || e}`);
      setApplyStage(null);
      recomputeStats();
      pauseAssist('投递已暂停：Camoufox 投递异常，请人工核对后重试');
      return;
    } finally {
      deliveryInFlightRef.current = false;
    }
  };

  /** 通道 C：BOSS 内置浏览器真实 DOM 沟通投递（对齐 job-claw-main） */
  const deliverBossDom = async (candidate: PendingItem, url: string): Promise<void> => {
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    // 不先调 /friend/add.json 官方接口——该接口常因缺少必要参数返回 code 1；DOM 沟通投递自带
    // 文字气泡确认 / 外部网申跳过 / 风控即停，安全性与人工操作口径都更贴合。
    const liveCandidate = useDataStore.getState().pending.find((p) => p.id === candidate.id);
    let finalGreeting = String(liveCandidate?.deliveryGreeting || liveCandidate?.analysis?.greeting || candidate.deliveryGreeting || candidate.analysis?.greeting || '').trim();
    if (!finalGreeting) {
      const fallbackGreetings = useDataStore.getState().greetings || [];
      finalGreeting = String(fallbackGreetings[0] || '').trim();
      if (finalGreeting && liveCandidate) updatePending(liveCandidate.id, { deliveryGreeting: finalGreeting });
    }
    if (!finalGreeting) { pauseAssist('招呼语为空，无法投递，请补充后再试'); return; }

    // 共享占位锁：与后台「自动沟通」互斥，避免对同一岗位重复投递
    if (!claimDelivery(candidate.id, pf)) {
      addLog('warn', `岗位正由后台「自动沟通」投递，工作台已跳过：${candidate.job?.title || '岗位'}`);
      // 同前一处：不把它降级回 approved（approved_queue → approved 是状态机倒流，
      // 界面上表现为「已批准被撤回」）。保持队列态，本轮让给后台即可。
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }

    const domTab = webviewApi.current?.openInNewTab(url, candidate.job?.title || '岗位', 'detail');
    if (!domTab) {
      releaseDelivery(candidate.id, pf);
      updatePending(candidate.id, { status: 'failed', error: '无法打开新标签页做 DOM 投递', retryable: true });
      addLog('error', `投递失败：${candidate.job?.title || ''}（无法打开新标签页做 DOM 投递）`);
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      else addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
      return;
    }
    activeTabRef.current = domTab;
    // 注意：这里只开页并记日志，不进入「沟通阶段」/不启动 55s 超时计时 ——
    // 真正下发沟通动作（start-apply）要等岗位间隔节流（+限速器槽位）结束，见下方 armTimeout / setApplyStage。
    addLog('info', `已在新标签页打开岗位，开始真实沟通投递：${candidate.job?.title || '岗位'}`);

    // 单线性等待 DOM 投递终态：runNext 在此挂起，终态由 handleApplyStage 回写 domWaitRef，
    // 避免 fire-and-forget 造成 runNext 反复重入、打开多个标签页并重复刷日志。
    const domTitle = candidate.job?.title || '岗位';
    let domResult: { mode: 'success' | 'risk' | 'failed' | 'skip' | 'timeout' | 'continue_chat' | 'aborted'; payload: any; tabId?: string } = { mode: 'failed', payload: { error: 'DOM 沟通投递未返回终态' } };
    deliveryInFlightRef.current = true;
    try {
      domResult = await new Promise<typeof domResult>((resolve) => {
        let timerRef: ReturnType<typeof setTimeout> | null = null;
        let settled = false;
        const settle = (mode: any, payload: any, tabId?: string) => {
          if (settled) return;
          settled = true;
          if (timerRef) clearTimeout(timerRef);
          resolve({ mode, payload, tabId });
        };
        // 兜底超时：先于看门狗（commStuckTimeoutSec，默认 60s）收敛，避免与超时看门狗双重处理。
        // ⚠️ 计时必须从「真正下发沟通动作（sendOnce）」时才开始（见 armTimeout）：此前要先等
        // 岗位间隔节流（betweenJobsSeconds 默认 20s，±35% 抖动后 13~27s）与限速器槽位（最长约 1 分钟）；
        // 把它们算进 55s 预算里，聊天页稍慢（输入框渲染/会话加载）就会误报「DOM 沟通投递超时（55s）」。
        const stuckSec = Math.max(30, Number(useSettingsStore.getState().config.commStuckTimeoutSec) || 60);
        const armTimeout = () => {
          if (timerRef || settled) return;
          timerRef = setTimeout(() => settle('timeout', { error: `DOM 沟通投递超时（${stuckSec - 5}s），已跳过该岗位` }), (stuckSec - 5) * 1000);
        };
        domWaitRef.current = settle;
        // 页面加载（waitDomReady）与投递节奏（awaitDeliveryGap）并行，随后才下发 start-apply（domApply）。
        const payload = { job: candidate.job, greeting: finalGreeting };
        const sendOnce = () => webviewApi.current?.sendInTab?.(domTab, 'start-apply', payload);
        const isChatUrl = (u: string) => /app\.zhipin\.com/i.test(u) || /(\/web\/geek\/chat|\/chat(?:\/|\?|$))/i.test(u);
        void (async () => {
          // 页面就绪探测：与「岗位间隔节流」并行执行（见下方 Promise.all）。
          // 「可用」以 IPC 探针（pageStatus 往返成功）为权威：BOSS 岗位页常因长轮询/慢子资源让
          // isLoading 长期为 true（did-stop-loading 迟迟不到），若仅等 isPreloadReady && !isLoading
          // 会把「点击立即沟通」拖死满 25s（日志表现为打开岗位 → 打开沟通窗口间隔一条看门狗）。
          const waitDomReady = async (): Promise<void> => {
            const domDeadline = Date.now() + 25000;
            let lastProbeAt = 0;
            while (Date.now() < domDeadline) {
              // 暂停即退出探测：否则 Promise.all 还要白等满 25s 才轮到中止判定
              if (deliveryAbortRef.current) return;
              // 快速路径（原逻辑）：preload 就绪且不再 loading 直接视为可用
              if (webviewApi.current?.isPreloadReady?.(domTab) && !webviewApi.current?.isLoading?.(domTab)) return;
              // 兜底路径：preload 就绪标记 / loading 标志被卡住时，用 pageStatus 探针实测页面可用性。
              // 探针节拍 1500ms → 600ms（09-17）：实测「页面已 DOM-READY（~0.7s）」到「下发 start-apply」
              // 之间会白等 3~5s（探针要等满一个节拍才问一次），压缩节拍后这段时间基本消失。
              if (Date.now() - lastProbeAt >= 600) {
                lastProbeAt = Date.now();
                try {
                  const st = await webviewApi.current?.pageStatus?.(domTab);
                  if (st && !st.error) return;
                } catch {}
              }
              await sleep(250);
            }
          };
          // 并行：页面加载（通常 <1s） + 岗位间隔节流（13~27s）。
          // 串行版本是「先等节流 → 再开页面」，用户要盯着空转的十几秒；并行后页面几乎立刻打开，
          // 而 start-apply（点击立即沟通）仍要等节流结束才下发 —— 投递动作的时序完全不变。
          await Promise.all([awaitDeliveryGap(), waitDomReady()]);
          // 暂停发生在沟通动作下发之前：直接以 aborted 终态收口（岗位保持队列态，不判失败）
          if (deliveryAbortRef.current) {
            settle('aborted', { error: '用户已暂停投递，本岗位沟通动作未下发' });
            return;
          }
          if (!webviewApi.current) {
            settle('failed', { error: '内置浏览器不可用，本岗位沟通动作未下发' });
            return;
          }
          // 从这里开始才是真正的沟通阶段：超时计时与沟通阶段看门狗都只计量这一段
          setApplyStage('open_job');
          armTimeout();
          sendOnce();
          // 「继续沟通/立即沟通」的沟通入口常整页跳转到聊天页（app.zhipin.com / /web/geek/chat），导航会使 preload 重注入、
          // 原 domApply 被中断 → 只发了 BOSS 系统招呼而 AI 招呼没写进去。检测到已跳到聊天页且新 preload 就绪后，
          // 重发 start-apply 补写 AI 招呼语（变通）。仅当 URL 命中聊天页才重发；job_detail 就地开窗不重发，避免重复发送。
          // 以 docToken 区分文档：同一文档只下发一次（preload 侧另有并发去重），页面若在聊天空白/加载中
          // 重载一次，新文档会再次收到 start-apply，不再因一次性标志失效而干等到 55s 超时。
          // 检测窗口放宽到与投递看门狗一致（最长约 3 分钟），覆盖聊天窗口渲染慢的情形。
          const detectDeadline = Date.now() + Math.max(60000, (stuckSec - 10) * 1000);
          const resentDocs = new Set<string>();
          while (Date.now() < detectDeadline) {
            let st: any = null;
            try { st = await webviewApi.current?.pageStatus?.(domTab); } catch { st = null; }
            const u = String(st?.url || '');
            if (isChatUrl(u)) {
              const d2 = Date.now() + 6000;
              while (Date.now() < d2) {
                if (webviewApi.current?.isPreloadReady?.(domTab) && !webviewApi.current?.isLoading?.(domTab)) break;
                await sleep(300);
              }
              // 等就绪后重新探一次，取当前文档的 token（等待期间可能已切换/重载文档）
              let cur: any = null;
              try { cur = await webviewApi.current?.pageStatus?.(domTab); } catch { cur = null; }
              const docKey = String(cur?.docToken || st?.docToken || '') || u;
              if (!resentDocs.has(docKey)) {
                resentDocs.add(docKey);
                sendOnce();
              }
            }
            await sleep(1200);
          }
        })();
      });
    } finally {
      domWaitRef.current = null;
      deliveryInFlightRef.current = false;
      releaseDelivery(candidate.id, pf);
    }

    if (domResult.mode === 'success') {
      handleDelivered(candidate.id, domResult.tabId);
      return;
    }
    if (domResult.mode === 'risk') {
      // 保留标签供人工完成安全验证
      handleRisk(domResult.payload?.code, domResult.payload?.message || '');
      return;
    }
    if (domResult.mode === 'aborted') {
      // 手动暂停发生在沟通动作下发之前：岗位保持「投递中」队列态（不判失败、不占用今日投递名额）
      addLog('warn', `已暂停：${domTitle}（沟通动作未下发，岗位仍在投递队列中）`);
      if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
      setApplyStage(null);
      setActiveId(null);
      recomputeStats();
      // 暂停期间用户可能已重新启动：此时按队列继续；否则就此收口
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (domResult.mode === 'skip') {
      const msg = String(domResult.payload?.error || '外部网申岗位，跳过');
      updatePending(candidate.id, { status: 'skipped', error: msg });
      addLog('warn', `已跳过外部网申岗位：${domTitle}（${msg}）`);
      if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    if (domResult.mode === 'continue_chat') {
      // 「继续沟通」入口：该岗位已与 HR 建立过会话（此前已沟通过/已投递过），
      // 不再按新投递发招呼语并计成功——移入「自动沟通」队列（status=opened，AutoChat 接管），
      // 并从工作台投递队列移除（防重复投递同一 HR、不占用今日投递名额）。
      updatePending(candidate.id, { status: 'opened', error: '' });
      addLog('warn', `${domTitle}：检测到「继续沟通」（已建立会话），已移入自动沟通队列`);
      if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
      setApplyStage(null);
      recomputeStats();
      if (useAppStore.getState().autoAssist) requestRunNext();
      return;
    }
    // failed / timeout
    const errMsg = String(domResult.payload?.error || 'DOM 沟通投递失败');
    // needsReview：已点击但没确认到「本次新增的己方气泡」——证据不足，既不能算成功，
    // 也不能当作可安全重试的失败（可能其实已发出）。保留标签与页面交人工核对，暂停引擎。
    const needsReview = domResult.payload?.needsReview === true;
    updatePending(candidate.id, {
      status: 'failed', error: errMsg, retryable: !needsReview,
      ...(needsReview ? { needsReview: true } : {}),
    });
    addLog('error', `投递失败：${domTitle}（${errMsg}）`);
    if (needsReview) {
      setApplyStage(null);
      recomputeStats();
      pauseAssist(errMsg);
      return;
    }
    if (activeTabRef.current) { webviewApi.current?.closeTab(activeTabRef.current); activeTabRef.current = null; }
    setApplyStage(null);
    recomputeStats();
    if (useAppStore.getState().autoAssist) {
      addLog('warn', '继续投递下一个岗位');
      requestRunNext();
    } else {
      addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
    }
  };

  const runNext = async () => {
    // 暂停守卫：暂停态下不允许再开新岗位（暂停瞬间 running 仍为 true 的路径仍可能触发本轮，
    // 若不加守卫会再开一个岗位页并真的投递出去）
    if (!useAppStore.getState().autoAssist) return;
    // 多平台适配：投递覆盖全部平台——BOSS 走 webview 官方接口；猎聘/智联/51Job
    // 分别新建对应平台标签页做 DOM 投递（见下方平台分派分支）。
    // 投递顺序完全由 rerankPending 决定（状态组 → 平台优先级 → priorityScore → AI 分 → 入队时间），
    // 不再记忆「最近点击批准的那个」：原 preferIdRef 是单值 ref，连点多个批准只会记最后一个，
    // 反而让先批准的被无理由后置，属于伪优先级，已移除。
    const ranked = rerankPending(useDataStore.getState().pending, useSettingsStore.getState().config);
    const candidate = ranked.find((p) => p.status === 'approved_queue' && !isDeliveryClaimed(p.id, p.job?.platform));
    if (!candidate) {
      if (visualActiveRef.current || cfxActiveRef.current) return;
      if (useSettingsStore.getState().config.executionMode === 'auto' && !searchTriggered.current) {
        searchTriggered.current = true;
        addLog('info', '没有待投递的岗位，先自动采集一批岗位');
        startCollect();
        return;
      }
      addLog('info', '队列已空，投递结束');
      setRunning(false);
      setAutoAssist(false);
      return;
    }
    setActiveId(candidate.id);
    // 复位暂停信号：上一轮暂停/停止留下的中止标记不能拦住本次重新启动
    deliveryAbortRef.current = false;
    lastApplyStageRef.current = '';
    setApplyStage('queued');
    addLog('info', `按匹配优先级投递：${candidate.job?.title || '岗位'}（AI ${candidate.analysis?.score || 0} 分）`);
    const url = String(candidate.job?.url || '').trim();
    if (!url) { pauseAssist('岗位缺少详情链接，无法投递'); return; }

    // 预检（冷却/每日上限）：不通过就别白开页面。
    // 岗位间隔节流不在这里等 —— 已挪到打开标签页之后，与页面加载并行（见各通道函数内）。
    if (!precheckDelivery()) return;

    // 通道分派：非 BOSS → DOM 投递；BOSS 且优先隐身 → Camoufox；其余 → BOSS DOM。
    // 各通道内部自行 claim/release 投递锁（try/finally 保证配对），runNext 不再持有锁语义。
    const sendCfg = useSettingsStore.getState().config;
    const cfx0 = sendCfg.camoufox || { enabled: false, os: 'windows', pages: 1, prefer: false };
    const pf = String(candidate.job?.platform || 'boss') as JobPlatform;
    if (pf && pf !== 'boss') { await deliverNonBoss(candidate, url); return; }
    if (cfx0.enabled && cfx0.prefer) { await deliverCamoufox(candidate); return; }
    await deliverBossDom(candidate, url);
  };

  useEffect(() => { runNextRef.current = runNext; });

  useEffect(() => { loadBossCityCodes().catch(() => {}); }, []);

  // 响应设置页「扫码登录」请求：在工作台 webview 新建标签页打开对应平台登录页
  useEffect(() => {
    if (!browserLoginRequest || !webviewApi.current) return;
    const { platform, loginUrl } = browserLoginRequest;
    const label = platformLabel(platform);
    try {
      const tabId = webviewApi.current.openInNewTab(loginUrl, `${label}登录`, 'main');
      if (tabId) addLog('info', `已打开 ${label} 登录页，请在内置浏览器中完成登录`);
    } finally {
      clearBrowserLogin();
    }
  }, [browserLoginRequest, clearBrowserLogin, addLog]);

  useEffect(() => {
    if (running) requestRunNext();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  // ===== 沟通阶段卡住看门狗 =====
  useEffect(() => {
    if (commStuckTimerRef.current) { clearTimeout(commStuckTimerRef.current); commStuckTimerRef.current = null; }
    if (!running || !autoAssist || !activeId) return;
    if (!applyStage || !COMM_PHASE_STAGES.includes(applyStage)) return;
    const stuckId = activeId;
    const item = useDataStore.getState().pending.find((p) => p.id === stuckId);
    const title = item?.job?.title || '岗位';
    const sec = Math.max(10, Number(useSettingsStore.getState().config.commStuckTimeoutSec) || 60);
    addLog('info', `已进入沟通阶段「${taskStageMetaFor(item?.job?.platform, applyStage).label}」，看门狗启动：若 ${sec} 秒内无进展将跳过该岗位转投下一个`);
    commStuckTimerRef.current = setTimeout(() => {
      const cur = useDataStore.getState().pending.find((p) => p.id === stuckId);
      if (!cur || cur.status !== 'approved_queue') return;
      updatePending(stuckId, { status: 'failed', error: `沟通阶段卡住超过 ${sec} 秒（未进入投递），已跳过该岗位转投下一个`, retryable: true });
      addLog('warn', `沟通卡住超时（>${sec}s），跳过该岗位并继续下一个：${title}`);
      setApplyStage(null);
      recomputeStats();
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
      if (useAppStore.getState().autoAssist) requestRunNext();
    }, sec * 1000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyStage, running, autoAssist, activeId]);

  // ===== webview 回传的投递阶段（apply-stage，DOM 兜底投递用）=====
  const handleApplyStage = (stage: string, data: any = {}, tabId?: string) => {
    // 诊断日志（stage:'log'）不驱动状态机，放行且不受跨标签守卫影响，便于排查外来标签的串台。
    if (stage === 'log') { addLog('info', String(data?.message || '')); return; }
    const current = useDataStore.getState();
    const active = activeId ? current.pending.find((p) => p.id === activeId) : undefined;
    // 风控优先于跨标签/活跃岗守卫：任何标签撞上安全验证都必须触发账号级冷却，
    // 否则用户在别的标签或采集过程中撞滑块时，账号保护完全不生效。
    if (stage === 'risk') {
      if (domWaitRef.current) { domWaitRef.current('risk', { code: data?.code, message: data?.message || '' }, tabId); return; }
      const crossTab = Boolean(tabId && activeTabRef.current && tabId !== activeTabRef.current);
      handleRisk(data?.code, data?.message || '', { deferPending: crossTab || !activeId });
      return;
    }
    // 跨标签防串台：只有「本次投递所用标签页」回传的阶段才驱动当前岗位的状态机。
    // 历史现象：上一个岗位超时/失败后其标签页虽有 closeTab，但关闭是异步的，在途回传仍会到达；
    // 这些外来事件会被当成当前岗位的进度（日志里冒出上一个岗位的标题，甚至把阶段写错）。
    // 同一次投递内整页跳转（job_detail → 聊天页）tabId 不变，故正常流程不受影响。
    if (tabId && activeTabRef.current && tabId !== activeTabRef.current) return;
    // 暂停时会保留在途投递的 activeId；但若 activeId 已被清空而 DOM 等待槽仍在途，
    // 终态仍必须回写 —— 否则页面照常把招呼语发出去，工作台只能等兜底超时 → 误判「投递失败」。
    if (!active && !domWaitRef.current) return;
    if (stage === 'continue_chat') {
      // 「继续沟通」入口：该岗位已与 HR 建立过会话（此前已沟通过/已投递过），
      // 不再按新投递发招呼语并计成功——移入「自动沟通」队列（status=opened，AutoChat 接管），
      // 并从工作台投递队列移除（防重复投递同一 HR、不占用今日投递名额）。
      if (domWaitRef.current) { domWaitRef.current('continue_chat', {}, tabId); return; }
      if (!activeId) return;
      updatePending(activeId, { status: 'opened', error: '' });
      addLog('warn', `${active?.job?.title || '岗位'}：检测到「继续沟通」（已建立会话），已移入自动沟通队列`);
      setApplyStage(null);
      recomputeStats();
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
      if (useAppStore.getState().autoAssist) {
        addLog('warn', '继续投递下一个岗位');
        requestRunNext();
      } else {
        addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
      }
      return;
    }
    if (stage === 'failed') {
      const error = String(data.error || '投递失败');
      if (data.external === true) {
        if (domWaitRef.current) { domWaitRef.current('skip', { error }, tabId); return; }
        if (!activeId) return;
        updatePending(activeId, { status: 'skipped', error });
        addLog('warn', `已跳过：${active?.job?.title || ''}（${error}）`);
        setApplyStage(null);
        recomputeStats();
        if (running) requestRunNext();
        return;
      }
      // 有 DOM 等待槽在途（工作台 BOSS 直投）→ 只回写终态，状态/日志由 runNext 统一处理（去重）
      if (domWaitRef.current) { domWaitRef.current('failed', { error, needsReview: data.needsReview === true }, tabId); return; }
      if (!activeId) return;
      updatePending(activeId, { status: 'failed', error });
      addLog('error', `投递失败：${active?.job?.title || ''}（${error}）`);
      setApplyStage(null);
      recomputeStats();
      if (activeTabRef.current) {
        webviewApi.current?.closeTab(activeTabRef.current);
        activeTabRef.current = null;
      }
      if (useAppStore.getState().autoAssist) {
        addLog('warn', '继续投递下一个岗位');
        requestRunNext();
      } else {
        addLog('warn', '投递引擎未运行，已暂停。请人工核对后启动投递。');
      }
      return;
    }
    if (stage === 'verify_result') {
      if (domWaitRef.current) { domWaitRef.current('success', {}, tabId); return; }
      if (!activeId) return;
      handleDelivered(activeId, tabId);
      return;
    }
    // 点击「立即沟通/继续沟通」已受理、等待整页跳转聊天页：只做进度日志（不驱动终态）。
    // 之前该阶段被静默忽略，点击未生效时日志停在「打开沟通窗口」直到 55s 超时，无从排查。
    if (stage === 'navigating') {
      if (lastApplyStageRef.current !== 'navigating') {
        lastApplyStageRef.current = 'navigating';
        addLog('info', `${active?.job?.title || '岗位'}：${String(data?.message || '沟通入口需要跳转聊天页，等待聊天窗口就绪…')}`);
      }
      return;
    }
    if (TRACKED_STAGES.includes(stage as TaskStage)) {
      setApplyStage(stage as TaskStage);
      // 进度日志去重：同一阶段反复回传（如聊天窗口渲染慢/重绘导致的重复 open_chat/fill）只记一条
      if (lastApplyStageRef.current !== stage) {
        lastApplyStageRef.current = stage as TaskStage;
        const meta = taskStageMetaFor(active?.job?.platform, stage as TaskStage);
        addLog('info', `${active?.job?.title || '岗位'}：${meta.label}`);
      }
      return;
    }
  };

  const activeItem = pending.find((p) => p.id === activeId) || null;
  const currentPhase = applyStage ? stageToPhase(applyStage) : null;

  // ===== 侧边栏底部「当前动作」状态（与 StatusBar 的 OpenClaw 连接状态区分开）=====
  // chatRunning 作为重跑触发器：自动沟通停止后，若工作台仍在运行则恢复工作台文本
  const chatRunning = useAutoChatStore((s) => s.chatRunning);
  useEffect(() => {
    let action: string | null = null;
    if (cfxCollecting) action = '正在隐身搜集岗位信息';
    else if (visualCollecting) action = '正在搜集岗位信息';
    else if (running && applyStage) {
      const label = taskStageMetaFor(activeItem?.job?.platform, applyStage).label;
      if (COMM_PHASE_STAGES.includes(applyStage)) action = `正在自动沟通：${label}`;
      else action = `正在投递：${label}`;
    } else if (running) action = '投递引擎运行中';
    else action = null;

    const store = useAppStore.getState();
    if (action) store.setCurrentAction('workbench', action);
    else store.clearCurrentAction('workbench');
  }, [cfxCollecting, visualCollecting, running, applyStage, activeItem, chatRunning]);

  const deliveryTasks = useMemo(() => {
    const list: { p: PendingItem; stage: TaskStage; label: string; progress: number }[] = [];
    for (const p of pending) {
      const pf = p.job?.platform;
      if (p.status === 'approved_queue') {
        const stage: TaskStage = p.id === activeId && applyStage ? applyStage : 'queued';
        const meta = taskStageMetaFor(pf, stage);
        list.push({ p, stage, label: meta.label, progress: meta.progress });
      } else if (p.status === 'pending') {
        const meta = taskStageMetaFor(pf, 'waiting_review');
        list.push({ p, stage: 'waiting_review', label: meta.label, progress: meta.progress });
      } else if (p.status === 'sent') {
        const meta = taskStageMetaFor(pf, 'success');
        list.push({ p, stage: 'success', label: meta.label, progress: meta.progress });
      } else if (p.status === 'failed') {
        const meta = taskStageMetaFor(pf, 'failed');
        list.push({ p, stage: 'failed', label: meta.label, progress: meta.progress });
      }
    }
    const rank = (t: { p: PendingItem; stage: TaskStage }) => {
      if (t.p.id === activeId) return 0;
      if (t.p.status === 'pending') return 1;
      if (t.p.status === 'approved_queue') return 2;
      if (t.p.status === 'sent') return 3;
      return 4;
    };
    list.sort((a, b) => rank(a) - rank(b) || Number(b.p.approvedAt || b.p.createdAt || 0) - Number(a.p.approvedAt || a.p.createdAt || 0));
    return list;
  }, [pending, activeId, applyStage]);

  const deliveryQueuedCount = deliveryTasks.filter((t) => t.p.status === 'approved_queue' && t.p.id !== activeId).length;
  const deliveryPendingCount = deliveryTasks.filter((t) => t.p.status === 'pending').length;
  const deliverySentCount = deliveryTasks.filter((t) => t.p.status === 'sent').length;
  const deliveryFailedCount = deliveryTasks.filter((t) => t.p.status === 'failed').length;
  const deliveryApprovedCount = pending.filter((p) => p.status === 'approved').length;
  // 「一键投递」可点条件 = 队列里还有可投递的岗位（「待投递」或已入队的「投递中」）。
  // 与右侧「开始投递」口径统一，避免批准即入队后本按钮长期置灰（详见 onOneClickDeliver 注释）。
  const deliverableCount = pending.filter((p) => p.status === 'approved' || p.status === 'approved_queue').length;
  const collecting = visualCollecting || cfxCollecting;

  // 采集任务概览（与「任务进度」页共用 taskRuns，用于卡片内联动展示）
  const collectRuns = useMemo(() => taskRuns.filter((t) => isCollectRunId(t.id)), [taskRuns]);
  const collectRunActive = collectRuns.filter((t) => t.status === 'running').length;
  const collectRunDone = collectRuns.filter((t) => t.status === 'success').length;
  const collectRunFailed = collectRuns.filter((t) => t.status === 'failed').length;
  const collectRunQueued = collectRuns.filter((t) => t.status === 'queued').length;
  const collectRunSkipped = collectRuns.filter((t) => t.status === 'skipped' || t.status === 'ignored').length;
  // 最新一个采集批次里的失败组合数（用于决定是否展示「重试失败任务」按钮）
  const latestCollectFailedCount = useMemo(() => {
    if (!collectRuns.length) return 0;
    const groups = new Map<string, { ts: number; runs: TaskRun[] }>();
    for (const r of collectRuns) {
      const key = r.collectBatchId || 'legacy';
      const g = groups.get(key);
      if (g) g.runs.push(r);
      else groups.set(key, { ts: key === 'legacy' ? 0 : (Number(key.split('_')[2]) || 0), runs: [r] });
    }
    let latest: { ts: number; runs: TaskRun[] } | null = null;
    for (const g of groups.values()) {
      const gTs = g.ts || Math.max(0, ...g.runs.map((r) => r.updatedAt || 0));
      const lTs = latest ? latest.ts || Math.max(0, ...latest.runs.map((r) => r.updatedAt || 0)) : -1;
      if (!latest || gTs > lTs) latest = g;
    }
    return latest ? latest.runs.filter((r) => r.status === 'failed').length : 0;
  }, [collectRuns]);

  // 分区统计（去重口径，互不重叠，合计=下方岗位列表总数）：
  //   搜索中 = 正在采集；待确认 = 待人工确认岗位；待投递 = 已确认等待投递；投递中 = 投递流程进行中；已完成 = 投递成功；失败 = 投递失败
  const statSearching = collecting ? 1 : 0;
  const statToConfirm = deliveryPendingCount;
  const statToDeliver = deliveryApprovedCount;
  const statDelivering = deliveryQueuedCount + (activeItem && applyStage ? 1 : 0);
  const statDone = deliverySentCount;
  const statFailed = deliveryFailedCount;

  const isHiddenStatus = (status: string) => status === 'ignored' || status === 'skipped';
  const rankedAll = useMemo(() => rerankPending(pending, config), [pending, config]);
  // 「全部」只展示**尚未投递**的岗位：已投递（sent）不混入总览，避免队列越用越长。
  // 已投递数据完整保留在 pending 中，仍可通过「已投递」标签单独查看（见下方 ranked 分支）。
  const activeAll = useMemo(() => rankedAll.filter((p) => p.status !== 'sent'), [rankedAll]);
  // 「全部」走 activeAll（排除 sent）；选具体标签时走全量 rankedAll，保证「已投递」标签能正常筛出内容。
  const ranked = useMemo(() => {
    const base = filter === 'all' ? activeAll : rankedAll.filter((p) => p.status === filter);
    return showIgnored ? base : base.filter((p) => !isHiddenStatus(p.status));
  }, [activeAll, rankedAll, filter, showIgnored]);

  // 标签数字与各自列表同源：全部 = 未投递总数；其余 = 对应状态总数（含已投递）
  const visibleAllCount = showIgnored ? activeAll.length : activeAll.filter((p) => !isHiddenStatus(p.status)).length;
  // 「已投递」总数：标签计数与「清理已投递」入口共用同一口径
  const sentTotal = pending.filter((p) => p.status === 'sent').length;
  const WB_FILTERS = [
    { key: 'all', label: `全部 ${visibleAllCount}` },
    { key: 'pending', label: `待确认 ${pending.filter((p) => p.status === 'pending').length}` },
    { key: 'approved', label: `待投递 ${pending.filter((p) => p.status === 'approved').length}` },
    { key: 'approved_queue', label: `投递中 ${pending.filter((p) => p.status === 'approved_queue').length}` },
    { key: 'sent', label: `已投递 ${sentTotal}` },
    { key: 'failed', label: `失败 ${pending.filter((p) => p.status === 'failed').length}` },
  ];

  // ===== 岗位福利标签（welfareTag）=====
  // P5-03：原实现是渲染期逐卡执行的纯函数（含 51 条正则），Workbench 任何 state 变化
  // （采集期 visualItem rAF 节流 / 投递期 applyStage 高频变化）都会重跑全部可见卡片 × 全部正则。
  // 拆分：computeWelfareTag = 纯逻辑；welfareTag = 按「岗位 id + 输入语料指纹」的结果缓存。
  // 缓存键必须含语料指纹（welfare/cardText/description/title 长度），否则采集期
  // enrichCollectedWelfare 补全福利后标签不会刷新。
  const computeWelfareTag = (p: PendingItem) => {
    // 候选文本 = 已存的福利标签 + JD 描述 + 卡片文本 + 标题。
    // 即使 welfare 因旧数据/采集缺失为空，也能据持久化的 description 现场推导蓝绿黄标签。
    const corpus = [
      ...(Array.isArray(p.job?.welfare) ? p.job.welfare : []),
      p.job?.description,
      p.job?.cardText,
      p.job?.title,
      p.job?.hrActive,
    ]
      .filter(Boolean)
      .join(' ');
    if (!corpus.trim()) return null;
    const hit = (pairs: Array<readonly [string, RegExp]>) =>
      Array.from(new Set(pairs.filter(([, re]) => re.test(corpus)).map(([label]) => label)));
    // 工作时间按性质分色：双休=绿（好）、大小周/轮休=蓝（中性）、单休=黄（警示）。
    const workGood = hit(WF_WORK_GOOD);
    const workMid = hit(WF_WORK_MID);
    const workBad = hit(WF_WORK_BAD);
    // 双休等工作制度再叠加 detectWorkSchedule 权威识别（词表覆盖 做五休二/大小休/单双休/每周N天 等
    // 更广措辞），保证只要有工作制度信号就展示、绝不因去重/截断被删掉（与「任务进度」页同口径）。
    const wSchedule = detectWorkSchedule(p.job);
    if (wSchedule.detected) {
      if (/^双休$/.test(wSchedule.label)) { if (!workGood.includes('双休')) workGood.push('双休'); }
      else if (/^大小周$/.test(wSchedule.label)) { if (!workMid.includes('大小周')) workMid.push('大小周'); }
      else if (/^单休$/.test(wSchedule.label)) { if (!workBad.includes('单休')) workBad.push('单休'); }
    }
    // 社保保障与薪酬：细致区分「五险一金」与「五险」——五险一金 = 社保 + 公积金（绿标、强保障）；
    // 仅有「五险」（无公积金）保障弱一档，单独用警示色展示并注明，绝不与五险一金混淆。
    // 同时避免「五险一金」因 /[五5]险/ 被误标成两个标签（五险一金 已含五险，不并列展示）。
    const insRaw = hit(WF_INSURE);
    const hasFullIns = insRaw.some((l) => WF_FULL_INS.test(l));
    const hasFullFund = insRaw.includes('住房公积金');
    const hasAnyFund = insRaw.some((l) => WF_FUND.test(l));
    const benefit = [
      // 五险单独走 insuranceOnly 警示；「公积金」仅在出现完整「住房公积金」时不再并列
      ...insRaw.filter((l) => l !== '五险').filter((l) => !(hasFullFund && l === '公积金')),
      ...hit(WF_BENEFIT),
    ].slice(0, 3);
    // 仅有「五险」（未含一金/公积金项）→ 独立警示：与五险一金作细致区分
    const insuranceOnly = !hasFullIns && !hasAnyFund && insRaw.includes('五险') ? ['五险'] : [];
    // 警示项（潜在陷阱关键字，黄标）：弹性工作/工时、高提成、有责无责底薪、期权画饼、收费、岗位包装、
    // 以及加班文化 / 末位淘汰 / 试用期不缴社保 / 长期出差驻场 / 无薪实习 / 就业歧视等（发散覆盖常见用工风险）。
    const trap = hit(WF_TRAP);
    if (!workGood.length && !workMid.length && !workBad.length && !benefit.length && !trap.length && !insuranceOnly.length) return null;
    return (
      <>
        {workGood.length > 0 && (
          <Tooltip title={`工作时间（双休/标准工时）`}>
            <span className="job-info-chip job-info-chip--green">{workGood.join('、')}</span>
          </Tooltip>
        )}
        {workMid.length > 0 && (
          <Tooltip title={`工作时间（大小周/轮休，较累）`}>
            <span className="job-info-chip job-info-chip--blue">{workMid.join('、')}</span>
          </Tooltip>
        )}
        {workBad.length > 0 && (
          <Tooltip title={`⚠ 单休/做六休一，需综合薪资评估`}>
            <span className="job-info-chip job-info-chip--amber">{workBad.join('、')}</span>
          </Tooltip>
        )}
        {benefit.length > 0 && (
          <Tooltip title={`好信号：${benefit.join('、')}——正规社保/薪酬保障，可作为优先沟通的参考`}>
            <span className="job-info-chip job-info-chip--green">{benefit.join('、')}</span>
          </Tooltip>
        )}
        {insuranceOnly.length > 0 && (
          <Tooltip title={`「五险」未含「一金」（缺住房公积金）：保障弱于「五险一金」，沟通时建议确认公积金缴纳情况`}>
            <span className="job-info-chip job-info-chip--amber">{insuranceOnly.join('、')}（无公积金）</span>
          </Tooltip>
        )}
        {trap.length > 0 && (
          <Tooltip title={`⚠ 命中求职陷阱关键字：${trap.join('、')}。多为弹性打卡、低底薪高提成、画饼期权、收费培训、无偿加班或试用期不缴社保等，需仔细核实薪资结构、用工方式与合同条款`}>
            <span className="job-info-chip job-info-chip--amber">{trap.join('、')}</span>
          </Tooltip>
        )}
      </>
    );
  };

  // P5-03：结果级缓存——语料指纹一致则直接复用上次的 ReactNode（返回 null 也缓存）
  const welfareCacheRef = useRef(new Map<string, React.ReactNode>());
  const welfareTag = useCallback((p: PendingItem) => {
    const corpusKey =
      (Array.isArray(p.job?.welfare) ? p.job.welfare.join(',') : '') + '|' +
      String(p.job?.description || '').length + '|' +
      String(p.job?.cardText || '').length + '|' +
      String(p.job?.title || '').length;
    const key = p.id + '|' + corpusKey;
    const cached = welfareCacheRef.current.get(key);
    if (cached !== undefined) return cached;
    const node = computeWelfareTag(p);
    welfareCacheRef.current.set(key, node);
    return node;
  }, []);

  const interviewModeTag = (p: PendingItem) => {
    const mode = p.job?.interviewMode;
    if (mode !== 'online' && mode !== 'offline') return null;
    const isOnline = mode === 'online';
    return (
      <Tooltip title={`面试方式（页面识别）：${isOnline ? '线上' : '线下'}`}>
        <span className={`job-info-chip ${isOnline ? 'job-info-chip--blue' : 'job-info-chip--purple'}`}>
          {isOnline ? '线上面试' : '线下面试'}
        </span>
      </Tooltip>
    );
  };

  // 用工类型标签（兼职）：JD「工作周期：长期兼职」「结算方式：日结」等被本地识别为兼职岗位时展示，
  // 让「我搜的是兼职」一眼可核对（只作展示，不改判定与排序）。
  const employmentTypeTag = (p: PendingItem) => {
    if (p.job?.employmentType !== 'parttime') return null;
    const detail = [p.job?.workPeriod, p.job?.settlement].filter(Boolean).join(' · ');
    const isDaily = /日结/.test(String(p.job?.settlement || '')) || /日结/.test(detail);
    return (
      <Tooltip title={`用工类型：兼职（从 JD「工作周期 / 结算方式」识别）${detail ? `｜${detail}` : ''}`}>
        <span className="job-info-chip job-info-chip--purple">{isDaily ? '兼职·日结' : '兼职'}</span>
      </Tooltip>
    );
  };

  // 正在进行的采集任务文案（岗位信息行展示 + 超长时 tooltip 全文）
  const visualInfoText = `${
    visualItem.index || visualItem.total ? `${visualItem.index}/${visualItem.total}` : '准备中…'
  }${visualItem.title ? ` ${visualItem.title}` : ''}${visualItem.company ? ` · ${visualItem.company}` : ''}`;

  return (
    <div
      className={
        'workbench'
        + (panelMaximized === 'tasks' ? ' is-max-tasks' : '')
        + (panelMaximized === 'detail' ? ' is-max-detail' : '')
        + (tasksCollapsed ? ' is-tasks-collapsed' : '')
        + (detailCollapsed ? ' is-detail-collapsed' : '')
      }
      ref={workbenchRef}
    >
      <div className={'workbench-center' + (tasksCollapsed ? ' is-collapsed' : '')}>
        {tasksCollapsed && (
          <button
            type="button"
            className="wb-panel-rail wb-panel-rail--left"
            onClick={() => setTasksCollapsed(false)}
            title="展开任务清单"
            aria-label="展开任务清单"
          >
            <span className="wb-panel-rail__icon"><ProfileOutlined /></span>
            <span className="wb-panel-rail__label">任务清单</span>
            <span className="wb-panel-rail__arrow"><RightOutlined /></span>
          </button>
        )}
        <Card size="small" className="wb-progress-card" title="岗位进度"
          extra={
            <Space size={6} wrap={false} style={{ flexShrink: 0 }}>
              <Select
                size="small"
                mode="multiple"
                style={{ minWidth: 140, maxWidth: 200 }}
                maxTagCount="responsive"
                value={searchPlatforms}
                onChange={handleSearchPlatformsChange}
                options={enabledPlatforms.map((p) => ({ value: p, label: platformLabel(p) }))}
                placeholder="选择采集平台"
              />
              {visualCollecting || cfxCollecting ? (
                <Button size="small" danger icon={<StopOutlined />} onClick={stopAllCollect}>停止</Button>
              ) : (
                <Button size="small" type="primary" icon={<SearchOutlined />} onClick={() => { startCollect(); }}>
                  {searchPlatforms.length > 1
                    ? `采集 ${searchPlatforms.length} 平台`
                    : (searchPlatforms[0] === 'boss' && config.camoufox?.enabled ? '隐身采集' : '搜索采集')}
                </Button>
              )}
            </Space>
          }
          styles={{ body: { padding: 12 } }}>
          <div className="wb-progress-stats">
            <div className={'wb-stat' + (statSearching ? ' is-on' : '')}>
              <span className="wb-stat-num">{collecting ? '●' : '0'}</span>
              <span className="wb-stat-label">搜索中</span>
            </div>
            <div className={'wb-stat' + (statToConfirm ? ' is-on' : '')}>
              <span className="wb-stat-num">{statToConfirm}</span>
              <span className="wb-stat-label">待确认</span>
            </div>
            <div className={'wb-stat' + (statToDeliver ? ' is-on' : '')}>
              <span className="wb-stat-num">{statToDeliver}</span>
              <span className="wb-stat-label">待投递</span>
            </div>
            <div className={'wb-stat' + (statDelivering ? ' is-on' : '')}>
              <span className="wb-stat-num">{statDelivering}</span>
              <span className="wb-stat-label">投递中</span>
            </div>
            <div className={'wb-stat' + (statDone ? ' is-on' : '')}>
              <span className="wb-stat-num">{statDone}</span>
              <span className="wb-stat-label">已完成</span>
            </div>
            <div className={'wb-stat' + (statFailed ? ' is-on' : '')}>
              <span className="wb-stat-num">{statFailed}</span>
              <span className="wb-stat-label">失败</span>
            </div>
          </div>

          {/* 无关键字采集（随机岗位推荐）前置提醒：岗位完全由平台按账号内的求职意向推荐，
              资料未完善会采到不相关岗位，故在卡片内常驻提醒并提供直达在线简历入口 */}
          {config.collectWithoutKeyword && (
            <Alert
              type="info"
              showIcon
              style={{ marginTop: 10, padding: '6px 10px', background: '#fff' }}
              message={
                <span style={{ fontSize: 12 }}>
                  无关键字采集：岗位按账号内求职意向推荐，请先完善在线简历与求职意向。
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: 0, marginLeft: 4, fontSize: 12 }}
                    onClick={() => webviewApi.current?.openInNewTab(BOSS_RESUME_URL, 'BOSS 在线简历')}
                  >
                    去完善
                  </Button>
                </span>
              }
            />
          )}

          <div className="delivery-summary" style={{ marginTop: 8 }}>
            <Text type="secondary" style={{ fontSize: 12, flex: 1 }}>
              {deliveryTasks.length > 0
                ? [
                    statDelivering && `投递中 ${statDelivering} 个`,
                    statToConfirm && `待确认 ${statToConfirm} 个`,
                    statToDeliver && `待投递 ${statToDeliver} 个`,
                    statDone && `已完成 ${statDone} 个`,
                    statFailed && `失败 ${statFailed} 个`,
                  ].filter(Boolean).join(' · ') + '，可在下方列表查看详情。'
                : collecting
                  ? `正在逐个读取岗位信息，结果会自动加入下方列表…${analysisStats.running || analysisStats.queued ? ` 当前 AI 分析 ${analysisStats.running} 个，排队 ${analysisStats.queued} 个。` : ''}`
                  : '还没有进行中的岗位。点「搜索采集」按投递方向采集岗位，或在右侧浏览器打开岗位后点「加入任务」，进度会实时显示在这里。'}
            </Text>
          </div>

          {collectRuns.length > 0 && (
            <div
              className="wb-collect-tasks"
              style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              <Tag
                color={
                  collecting || collectRunActive > 0 || collectRunQueued > 0
                    ? 'processing'
                    : collectRunFailed > 0
                      ? 'error'
                      : collectRunSkipped > 0
                        ? 'warning'
                        : 'success'
                }
                style={{ margin: 0 }}
              >
                采集任务{' '}
                {collecting || collectRunActive > 0
                  ? `进行中 ${Math.max(collectRunActive, collecting ? 1 : 0)}`
                  : collectRunQueued > 0
                    ? `排队中 ${collectRunQueued}`
                    : collectRunFailed > 0
                      ? `失败 ${collectRunFailed}`
                      : collectRunSkipped > 0
                        ? `未完成 ${collectRunSkipped}`
                        : '已完成'}
              </Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>
                共 {collectRuns.length} 个搜索组合 · 已完成 {collectRunDone} · 失败 {collectRunFailed}
                {collectRunQueued > 0 ? ` · 排队 ${collectRunQueued}` : ''}
                {collectRunSkipped > 0 ? ` · 已跳过 ${collectRunSkipped}` : ''}
              </Text>
              <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setRoute('tasks')}>
                查看任务进度
              </Button>
            </div>
          )}

          {(deliveryFailedCount > 0 || latestCollectFailedCount > 0) && (
            <div style={{ marginTop: 8 }}>
              <Button size="small" icon={<ReloadOutlined />} onClick={onRetryAllFailed}>
                重试失败任务{latestCollectFailedCount > 0 ? `（最新采集批次 ${latestCollectFailedCount} 个失败组合）` : ''}
              </Button>
            </div>
          )}

          {/* 可视化采集进度（逐岗位滚动 + 高亮 + 点击展开，实时展示，可暂停/继续）
              —— 两行展示：第一行岗位信息（超长省略不溢出），第二行进度条 + 操作按钮 */}
          {(visualCollecting || cfxCollecting) && (
            <div className="visual-progress-inline" style={{ marginTop: 10, padding: '8px 12px', background: 'var(--hover-bg)', borderRadius: 8, border: '1px dashed var(--border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <Text
                  title={visualInfoText}
                  style={{
                    flex: '1 1 auto', minWidth: 0, fontSize: 12, lineHeight: '18px',
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  }}
                >
                  {visualInfoText}
                </Text>
                <Tag
                  style={{ margin: 0, flex: '0 0 auto' }}
                  color={
                    visualItem.status === '完成' ? 'green' :
                    visualItem.status === '滚动中' ? 'blue' :
                    visualItem.status === '点击中' ? 'cyan' : 'default'
                  }
                >
                  {cfxCollecting ? '隐身在搜' : (visualItem.status || '准备中')}
                </Tag>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, minWidth: 0 }}>
                <Progress
                  size="small"
                  percent={visualItem.total ? Math.round((visualItem.index / visualItem.total) * 100) : 0}
                  style={{ flex: '1 1 0', minWidth: 0, margin: 0 }}
                  strokeColor={{ from: MATCH_SCORE_COLOR, to: '#078A83' }}
                />
                {visualCollecting && (
                  <Button
                    size="small"
                    style={{ flex: '0 0 auto' }}
                    icon={visualPaused ? <CaretRightOutlined /> : <PauseOutlined />}
                    onClick={() => controlCollect(visualPaused ? 'resume' : 'pause')}
                  >
                    {visualPaused ? '继续' : '暂停'}
                  </Button>
                )}
              </div>
            </div>
          )}

          {!visualCollecting && !cfxCollecting && !activeItem && (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={deliveryTasks.length > 0 ? '没有正在投递的岗位' : '还没有岗位，先「搜索采集」或「加入任务」'}
              style={{ marginTop: 8 }}
            />
          )}          {activeItem && (
            <div className="delivery-task-list">
              <div key={activeItem.id} className={'delivery-task is-' + activeItem.status + ' is-active'}>
                <div className="delivery-task-head">
                  <div style={{ minWidth: 0 }}>
                    <div className="delivery-task-title">{cleanTitle(activeItem.job?.title, activeItem.job?.salary)}</div>
                    <div className="delivery-task-sub">
                      <PlatformChip platform={activeItem.job?.platform} />
                      {formatMetaLine(activeItem.job?.company, activeItem.job?.location, activeItem.job?.salary) || '岗位信息处理中'}
                    </div>
                  </div>
                  <Tag color="processing" style={{ margin: 0, flex: '0 0 auto' }}>{currentPhase ? currentPhase.label : '投递中'}</Tag>
                </div>
                <Progress percent={currentPhase ? currentPhase.progress : 0} size="small" strokeColor={{ from: MATCH_SCORE_COLOR, to: '#078A83' }} status="active" />
                <div className="delivery-task-meta">
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {currentPhase ? currentPhase.label : '准备中'} · {currentPhase ? currentPhase.progress : 0}%
                    {activeItem.retryCount ? ` · 已重试 ${activeItem.retryCount} 次` : ''}
                  </Text>
                </div>
                {activeItem.error && <div className="job-error">⚠ {activeItem.error}</div>}
                <div className="delivery-task-actions delivery-task-actions--single">
                  <Button size="small" icon={<EyeOutlined />} onClick={() => activeItem.job?.url && webviewApi.current?.openInNewTab(activeItem.job.url, activeItem.job?.title)}>打开岗位</Button>
                  <span className="action-spacer" />
                  <Button
                    size="small"
                    danger
                    icon={<StopOutlined />}
                    onClick={() => {
                      // 先置位中止信号再暂停：在途通道若还在等节流/页面就绪，必须在沟通动作下发前退出
                      deliveryAbortRef.current = true;
                      pauseAssist('用户手动暂停当前投递');
                    }}
                  >
                    暂停投递
                  </Button>
                </div>
              </div>
            </div>
          )}
        </Card>

        {/* 子模块：岗位筛选区（Segmented 过滤器 + 显示已忽略/跳过） */}
        <div className="wb-filter-section">
          <Segmented
            block
            size="small"
            value={filter}
            onChange={(val) => setFilter(val as string)}
            options={WB_FILTERS.map((f) => ({ value: f.key, label: f.label }))}
          />
          <div className="wb-filter-toolbar">
            <button
              type="button"
              className={`wb-ignored-toggle${showIgnored ? ' is-on' : ''}`}
              aria-pressed={showIgnored}
              onClick={() => setShowIgnored((v) => !v)}
            >
              <span className="wb-ignored-toggle__text">显示已忽略/跳过</span>
              <span className="wb-ignored-toggle__switch" aria-hidden>
                <span className="wb-ignored-toggle__knob" />
              </span>
            </button>
            <div className="wb-filter-toolbar__right">
              <Button size="small" type="primary" icon={<ThunderboltOutlined />} onClick={onOneClickDeliver} disabled={!deliverableCount || running} title={running ? '投递引擎已在运行' : '把队列里已确认的岗位立刻开始投递（与右侧「开始投递」同一引擎开关）'}>一键投递</Button>
              <Button size="small" icon={<CheckOutlined />} onClick={onApproveAll}>批量确认</Button>
              <Button size="small" onClick={onRejectAll}>全部忽略</Button>
            </div>
          </div>
        </div>
        <div className="wb-sort-hint">
          <InfoCircleOutlined className="wb-sort-hint__icon" />
          <Text type="secondary" style={{ fontSize: 11, lineHeight: 1.4 }}>
            {filter === 'sent'
              ? `共 ${sentTotal} 个已投递岗位记录；可逐条删除，也可一次清理全部。`
              : '待确认岗位按 AI 匹配分从高到低排列；点「确认」即加入「投递中」队列，确认前可先修改求职招呼语（招呼语为空则无法确认）。'}
          </Text>
          {/* 批量清理入口挂在提示条右侧：只在「已投递」标签下出现，不挤占上方 3 列主操作按钮组 */}
          {filter === 'sent' && (
            <Button
              size="small"
              danger
              type="text"
              className="wb-sort-hint__action"
              icon={<DeleteOutlined />}
              onClick={onClearDelivered}
              disabled={!sentTotal}
              title="一次删除全部已投递岗位记录（清空已投递列表）"
            >
              清理已投递
            </Button>
          )}
        </div>
        <div className="wb-jobs">
          {ranked.length === 0 ? (
            <div className="soft-block" style={{ padding: '40px 20px', textAlign: 'center' }}>
              <Empty description="暂无任务。在右侧浏览器打开岗位后点「加入任务」" />
            </div>
          ) : (
            <>
              {(jobsExpanded ? ranked : ranked.slice(0, 5)).map((p: PendingItem) => {
                const chip = scoreChip(p.analysis?.score);
                const st = STATUS_TAG[p.status] || { color: 'default', label: p.status };
                const dd = dueDiligenceTag(p.job?.dueDiligence);
                const isPending = p.status === 'pending';
                const isExpanded = expandedIds.has(p.id);
                // 元信息行只展示真实解析到的「公司 · 地点 · 薪资」；缺字段时整行不渲染，绝不显示占位/裸链接占位，
                // 投递/招呼语依赖这些真实字段（见 overlay 权威解析），缺失即视为旧卡，需重新「加入任务」触发自愈补齐。
                const metaLine = formatMetaLine(p.job?.company, p.job?.location, p.job?.salary);
                // 「面试」入口：把该岗位的 JD 快照带入模拟面试（岗位缓存只留 7 天，必须当场快照）
                const openMockInterview = () => {
                  const st = useAppStore.getState();
                  st.requestMockInterview({
                    jobId: p.job?.jobId ? String(p.job.jobId) : null,
                    jobTitle: String(p.job?.title || ''),
                    company: String(p.job?.company || ''),
                    jdText: String(p.job?.description || p.job?.cardText || ''),
                  });
                  st.setRoute('mockInterview');
                };
                // 终态岗位统一删除入口（已投递 / 失败 / 已忽略 / 已跳过）：这些状态没有其他出口，
                // 不给删除就只能永久堆积在「已投递」标签或「显示已忽略/跳过」里。
                const deleteTerminalButton = (statusLabel: string) => (
                  <Popconfirm
                    title={`删除该${statusLabel}岗位？`}
                    description="仅删除本地岗位记录，不影响已发出的消息与平台上的实际投递；删除后相关计数同步减少。"
                    okText="确认删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => onDeleteTerminal(p.id)}
                  >
                    <Button size="small" danger icon={<DeleteOutlined />}>删除</Button>
                  </Popconfirm>
                );
                return (
                  <div key={p.id} className={'job-card ' + jobCardStatus(p) + (p.id === activeId ? ' is-active' : '')}>
                    <div className="job-header" role="button" tabIndex={0} aria-expanded={isExpanded}
                      onClick={() => toggleExpanded(p.id)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpanded(p.id); } }}>
                      <div className="job-header-main">
                        <div className="job-title-row">
                          <div className="job-title">
                            <PlatformChip platform={p.job?.platform} compact />
                            {cleanTitle(p.job?.title, p.job?.salary)}
                          </div>
                          <div className="job-header-badges">
                            {p.priorityRank != null && <span className="score-rank">#{p.priorityRank}</span>}
                            {chip.cls && <span className={'score-chip ' + chip.cls}>{chip.text}</span>}
                            <button className="job-expand-btn" type="button" title={isExpanded ? '收起' : '展开'} onClick={(e) => { e.stopPropagation(); toggleExpanded(p.id); }}>
                              <ChevronDown rotate={isExpanded ? 0 : -90} size={11} />
                            </button>
                          </div>
                        </div>
                        {metaLine ? (
                          <div className="job-company">{metaLine}</div>
                        ) : (
                          <div className="job-company" style={{ color: '#999', fontSize: 12 }}>
                            ⚠ 信息待补全：重新「加入任务」可补齐公司/地点/薪资
                            {(p.job as any)?.parseDiag && (
                              <span style={{ display: 'block', fontSize: 11, opacity: 0.7 }}>诊断:{(p.job as any).parseDiag}</span>
                            )}
                          </div>
                        )}
                        <div className="job-meta job-meta--wb">
                          {/* 首个标签 = AI 四种匹配度（档位：推荐/匹配/谨慎/不推荐，由 AI 四层整体裁决生成）；
                              旧数据缺 fitLevel 时降级为决策徽标（推荐/谨慎/不推荐），避免两枚「推荐」重复展示 */}
                          {p.analysis && (
                            <>
                              {p.analysis.fitLevel ? (
                                <span className="job-fit-tag">{fitLevelLabel(p.analysis.fitLevel)}</span>
                              ) : (
                                <span className={`job-decision job-decision--${
                                  p.analysis.decision === 'recommend' ? 'recommend'
                                    : p.analysis.decision === 'cautious' ? 'cautious' : 'reject'
                                }`}>
                                  {p.analysis.decision === 'recommend' ? '推荐' : p.analysis.decision === 'cautious' ? '谨慎' : '不推荐'}
                                </span>
                              )}
                              {/* P3-07 产品口径：匹配档低于用户设置的推荐岗位分时加信息标签（decision/排序/入队语义不变） */}
                              {p.analysis.fitLevel === 'match' && Number(p.analysis.score) < (Number(config.minScore) || 75) ? (
                                <Tooltip title={`岗位分析分 ${p.analysis.score} 低于你设置的推荐岗位分（≥ ${Number(config.minScore) || 75} 分才显示「推荐」）。匹配但未达推荐线，是否投递由你决定。`}>
                                  <span className="task-flag-badge task-flag-badge--neutral">未达推荐线（{Number(config.minScore) || 75} 分）</span>
                                </Tooltip>
                              ) : null}
                            </>
                          )}
                          {welfareTag(p)}
                          {employmentTypeTag(p)}
                          {interviewModeTag(p)}
                          {/* 工商摘要（只读公司主页字段）：注销/吊销等状态一眼可见，正常态则显示注册资本 */}
                          {p.job?.companyProfile && bizProfileTag(p.job.companyProfile) ? (
                            <Tooltip title="来自招聘平台公司主页的工商信息（只读公开字段），只做提示，不影响是否投递">
                              <span className="task-flag-badge task-flag-badge--neutral">{bizProfileTag(p.job.companyProfile)}</span>
                            </Tooltip>
                          ) : null}
                          {/* 背调摘要（B/C 层）：只在中/高风险时出现；评级非权威，绝不自动跳过岗位 */}
                          {dd ? (
                            <Tooltip title={`AI 背调评级：${dd.label}（非权威，仅提示，不影响是否投递）。${dd.stale ? '负面信号已变化，建议展开重新评估；' : ''}${dd.summary || '展开岗位卡可查看依据与来源。'}`}>
                              <span className="task-flag-badge task-flag-badge--neutral">{dd.text}</span>
                            </Tooltip>
                          ) : null}
                        </div>
                      </div>
                      {p.needsReview && (
                        <Tooltip title="已点击发送，但页面没有出现可确认的「本次新增己方气泡」。可能已发出，请人工核对后再决定是否重试（不会自动重发）。">
                          <Tag color="orange" style={{ margin: 0, flex: '0 0 auto' }}>需人工核对</Tag>
                        </Tooltip>
                      )}
                      <Tag color={st.color} style={{ margin: 0, flex: '0 0 auto' }}>{st.label}</Tag>
                    </div>
                    {isExpanded && (
                      <div className="job-body" onClick={(e) => e.stopPropagation()}>
                        {/* 求职进展（P1-6）：与投递状态正交，只做 HR 侧流程跟踪；未投递的岗位不展示 */}
                        {(p.status === 'sent' || p.progressStage) && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0 8px' }}>
                            <span style={{ fontSize: 12, color: 'var(--fg-subtle)' }}>求职进展</span>
                            <ProgressStageSelect value={p.progressStage} onChange={(patch) => updatePending(p.id, patch)} />
                          </div>
                        )}
                        {p.analysis?.reason && <div className="job-reason">{p.analysis.reason}</div>}
                        {p.analysis?.aiNote && <div className="job-ainote">{p.analysis.aiNote}</div>}
                        {/* 招呼语区：有/无招呼语都给出同一个「生成/重新生成」入口——
                            无招呼语时也按同一套提示词规则现生成，而不是只留一句「暂无招呼语」 */}
                        <div className="job-greeting-editor">
                          <div className="job-greeting-label">
                            <span>
                              {p.deliveryGreeting || p.analysis?.greeting
                                ? (isPending ? '将以求职者身份发送，可直接修改' : '已生成的招呼语，可编辑后重新使用')
                                : '暂无招呼语，可按当前提示词生成'}
                            </span>
                            <Button
                              size="small"
                              type="link"
                              icon={<ReloadOutlined />}
                              loading={regeneratingId === p.id}
                              disabled={!!regeneratingId && regeneratingId !== p.id}
                              onClick={() => { void onRegenerateGreeting(p.id); }}
                              title="按当前生效的提示词生成招呼语：技能「打招呼语（工作台定制）」启用时用技能正文，关闭后用简历中心「提示词正文」；输入未变也会强制重新请求，不吃旧缓存"
                            >
                              {p.deliveryGreeting || p.analysis?.greeting ? '重新生成' : '生成招呼语'}
                            </Button>
                          </div>
                          {p.deliveryGreeting || p.analysis?.greeting ? (
                            <GreetingEditor
                              value={p.deliveryGreeting || p.analysis?.greeting || ''}
                              onCommit={(v) => updatePending(p.id, { deliveryGreeting: v })}
                            />
                          ) : (
                            <Text type="secondary" style={{ fontSize: 12 }}>暂无招呼语</Text>
                          )}
                        </div>
                        {/* 企业工商（P1-5 A 层）：只读公司主页自身字段，只做提示，不参与投递判定 */}
                        <CompanyBizPanel
                          company={String(p.job?.company || '')}
                          profile={p.job?.companyProfile}
                          readPage={async () => {
                            const api = webviewApi.current;
                            if (!api) return { error: '内置浏览器未就绪' };
                            if (!api.readPage) return { error: '当前浏览器通道不支持只读读取（请切换到内置浏览器）' };
                            const tabId = api.getActiveTabId?.() || '';
                            return await api.readPage(tabId);
                          }}
                          onSave={(profile) => updatePending(p.id, { job: { ...(p.job || {}), companyProfile: profile } })}
                        />
                        {/* 企业背调 B/C 层：负面信号 + AI 评级。同样只提示，不改岗位状态与投递顺序 */}
                        <CompanyDueDiligencePanel
                          company={String(p.job?.company || '')}
                          biz={p.job?.companyProfile}
                          state={p.job?.dueDiligence}
                          openUrl={(url, title) => webviewApi.current?.openInNewTab(url, title)}
                          readPage={async () => {
                            const api = webviewApi.current;
                            if (!api) return { error: '内置浏览器未就绪' };
                            if (!api.readPage) return { error: '当前浏览器通道不支持只读读取（请切换到内置浏览器）' };
                            const tabId = api.getActiveTabId?.() || '';
                            return await api.readPage(tabId);
                          }}
                          onSave={(dueDiligence) => updatePending(p.id, { job: { ...(p.job || {}), dueDiligence } })}
                        />
                      </div>
                    )}
                    {p.error && <div className="job-error">⚠ {p.error}</div>}
                    <div className="job-actions">
                      {isPending ? (
                        // ===== 待确认：唯一可「确认沟通」的态（无招呼语会被 onApprove 拒绝）=====
                        <>
                          <div className="job-actions-right">
                            <Button size="small" type="primary" icon={<CheckOutlined />} onClick={() => onApprove(p.id)}>确认沟通</Button>
                          </div>
                          <div className="job-actions-left">
                            <Tooltip title={JOB_ACTION_TIPS.openInApp}><Button size="small" icon={<EyeOutlined />} onClick={() => p.job?.url && webviewApi.current?.openInNewTab(p.job.url, p.job?.title)}>打开</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.ignore}><Button size="small" onClick={() => onIgnore(p.id)}>忽略</Button></Tooltip>
                          </div>
                        </>
                      ) : p.status === 'approved_queue' || p.status === 'approved' ? (
                        // ===== 已确认入队（投递中）/ 历史遗留待投递：只能「撤回」退回待确认 =====
                        // 09-16：批准即入队后 approved_queue 是常态。此前该态落入下面的兜底分支，
                        // 显示「批准 / 重试」（语义错位：已确认的岗位还让人再点一次批准，点重试则被打回待确认），
                        // 与 pending 卡的「确认沟通」不构成对称动作 —— 现统一为「撤回」。
                        <>
                          <div className="job-actions-right">
                            <Button size="small" icon={<UndoOutlined />} onClick={() => onRevert(p.id)}>撤回</Button>
                          </div>
                          <div className="job-actions-left">
                            <Tooltip title={JOB_ACTION_TIPS.openInApp}><Button size="small" icon={<EyeOutlined />} onClick={() => p.job?.url && webviewApi.current?.openInNewTab(p.job.url, p.job?.title)}>打开</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.ignore}><Button size="small" onClick={() => onIgnore(p.id)}>忽略</Button></Tooltip>
                          </div>
                        </>
                      ) : (
                        // ===== 终态：已投递 / 失败 / 已跳过等 =====
                        <>
                          <div className="job-actions-left">
                            {p.status === 'sent' ? (
                              <Button size="small" type="primary" icon={<CheckOutlined />} disabled>已投递</Button>
                            ) : (
                              // 失败等非终态：允许重新投递（回到投递队列）。
                              // 不再叫「批准」——该岗位已确认过，此时只是重跑投递，叫「重试」才不会
                              // 与待确认卡的「确认沟通」混淆（用户反馈：已确认的岗位还显示「批准」很怪）。
                              <Tooltip title={JOB_ACTION_TIPS.retry}><Button size="small" type="primary" icon={<ReloadOutlined />} onClick={() => onRetry(p.id)}>重试</Button></Tooltip>
                            )}
                          </div>
                          <div className="job-actions-right">
                            <Tooltip title={JOB_ACTION_TIPS.openInApp}><Button size="small" icon={<EyeOutlined />} onClick={() => p.job?.url && webviewApi.current?.openInNewTab(p.job.url, p.job?.title)}>打开</Button></Tooltip>
                            <Tooltip title={JOB_ACTION_TIPS.mockInterview}><Button size="small" onClick={openMockInterview}>面试</Button></Tooltip>
                            {p.status === 'sent' ? (
                              // 已投递是终态：忽略/跳过对它无意义（此前两个按钮恒灰），替换为可用的「删除」
                              deleteTerminalButton('已投递')
                            ) : p.status === 'skipped' || p.status === 'ignored' ? (
                              // 已跳过 / 已忽略本就收口，再给「忽略 / 跳过」是同义重复；要恢复请用左侧「重试」
                              deleteTerminalButton(p.status === 'skipped' ? '已跳过' : '已忽略')
                            ) : (
                              // 失败等未收口终态：保留「跳过」出口，同时允许直接删除不再需要的记录
                              <>
                                <Tooltip title={JOB_ACTION_TIPS.skip}><Button size="small" onClick={() => onSkip(p.id)}>跳过</Button></Tooltip>
                                {deleteTerminalButton('失败')}
                              </>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
              {ranked.length > 5 && (
                <div className="job-expand-bar">
                  <Button size="small" type="link" onClick={() => setJobsExpanded((v) => !v)}>
                    {jobsExpanded ? '收起' : `展开其余 ${ranked.length - 5} 个岗位`}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

        <LogStream />
      </div>

      {/* 中栏 / 右栏之间的可拖拽分隔条（hover 浮出折叠 / 全屏按钮；双击重置中栏宽度） */}
      {!panelMaximized && (
        <PanelResizer
          className="wb-resizer"
          ariaLabel="调整任务清单与详情面板宽度"
          onDragStart={handleTasksResizeStart}
          onDrag={handleTasksResize}
          onDragEnd={handleTasksResizeEnd}
          onDoubleClick={handleTasksResizeReset}
        >
          {!tasksCollapsed && (
            <>
              <Tooltip title="折叠任务清单（只留图标条）" placement="right" destroyTooltipOnHide>
                <button type="button" className="wb-resizer-btn" onClick={() => setTasksCollapsed(true)} aria-label="折叠任务清单">
                  <MenuFoldOutlined />
                </button>
              </Tooltip>
              <Tooltip title="任务清单全屏" placement="right" destroyTooltipOnHide>
                <button type="button" className="wb-resizer-btn" onClick={() => togglePanelMaximized('tasks')} aria-label="任务清单全屏">
                  <ExpandOutlined />
                </button>
              </Tooltip>
            </>
          )}
          {!tasksCollapsed && !detailCollapsed && <span className="wb-resizer-divider" aria-hidden />}
          {!detailCollapsed && (
            <>
              <Tooltip title="详情 / 浏览器全屏" placement="left" destroyTooltipOnHide>
                <button type="button" className="wb-resizer-btn" onClick={() => togglePanelMaximized('detail')} aria-label="详情面板全屏">
                  <ExpandOutlined />
                </button>
              </Tooltip>
              <Tooltip title="折叠详情 / 浏览器（只留图标条）" placement="left" destroyTooltipOnHide>
                <button type="button" className="wb-resizer-btn" onClick={() => setDetailCollapsed(true)} aria-label="折叠详情面板">
                  <MenuUnfoldOutlined />
                </button>
              </Tooltip>
            </>
          )}
        </PanelResizer>
      )}

      <div className={'workbench-right' + (detailCollapsed ? ' is-collapsed' : '')} ref={rightPaneRef}>
        <BrowserView
          onJoinTask={onJoinTask}
          onJobExtracted={handleJobExtracted}
          onApplyStage={handleApplyStage}
          onRiskRedirect={handleRiskRedirect}
          onLoginState={handleLoginState}
          onCollectProgress={handleCollectProgress}
          onCollectDone={handleCollectDone}
          apiRef={webviewApi}
          overlaySuppressed={visualCollecting}
        />
      </div>

      {/* 右栏折叠后的图标条（点击展开；此时右栏仍保持原尺寸挂在背后，不影响 webview 任务） */}
      {detailCollapsed && !panelMaximized && (
        <button
          type="button"
          className="wb-panel-rail wb-panel-rail--right"
          onClick={() => setDetailCollapsed(false)}
          title="展开详情 / 浏览器"
          aria-label="展开详情 / 浏览器"
        >
          <span className="wb-panel-rail__arrow"><LeftOutlined /></span>
          <span className="wb-panel-rail__icon"><GlobalOutlined /></span>
          <span className="wb-panel-rail__label">详情 · 浏览器</span>
        </button>
      )}

      {/* 面板全屏时的切换 / 退出浮条（Esc 同样可退出） */}
      {panelMaximized && (
        <div className="wb-max-bar" role="toolbar" aria-label="面板全屏控制">
          <button
            type="button"
            className={'wb-max-bar__btn' + (panelMaximized === 'tasks' ? ' is-active' : '')}
            onClick={() => setPanelMaximized('tasks')}
          >
            <ProfileOutlined /> 任务清单
          </button>
          <button
            type="button"
            className={'wb-max-bar__btn' + (panelMaximized === 'detail' ? ' is-active' : '')}
            onClick={() => setPanelMaximized('detail')}
          >
            <GlobalOutlined /> 详情 · 浏览器
          </button>
          <span className="wb-max-bar__sep" aria-hidden />
          <button type="button" className="wb-max-bar__btn" onClick={() => setPanelMaximized(null)}>
            <CompressOutlined /> 退出全屏 <kbd className="wb-max-bar__kbd">Esc</kbd>
          </button>
        </div>
      )}

      {/* 风控弹框：命中任何风控码都必须让用户看见（可能在别的页面 / 窗口已收进托盘） */}
      <RiskAlertModal
        alert={riskAlert}
        onPrimary={handleRiskPrimary}
        onClose={() => setRiskAlert(null)}
      />
    </div>
  );
}
