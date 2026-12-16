// 风控提示（弹框 + 系统通知）的**唯一文案来源**。
//
// 为什么单独成模块：命中风控时用户必须在几十秒内做对一件事（验滑块 / 停手 / 重新登录），
// 文案写错方向比不提示更糟——「重试」会把 1 天封禁推到 3 天（见 safety.ts 的升级链路）。
// 而文案散落在 Workbench 的 if/else 里既无法离线回归，也会随分支增删漂移。
// 因此这里只做「码 → 该说什么 / 要不要人去处理」的纯映射，UI 与通知都消费同一份结果。
//
// 口径：只描述事实与下一步该做什么，**不提供任何绕过手段**（与 safety.ts 同一安全不变量）。

import { classifyRiskCode, type RiskSeverity } from './safety';

export interface RiskAlert {
  /** 平台风控码（无码时为 null，按 challenge 处理） */
  code: number | null;
  severity: RiskSeverity;
  /** 弹框色调：error = 必须人工介入；warning = 已自动退避，等待即可 */
  tone: 'error' | 'warning';
  /** 弹框标题（也是系统通知标题的后半段） */
  title: string;
  /** 一句话结论：发生了什么 */
  summary: string;
  /** 下一步该做什么（按顺序展示，1~4 条） */
  steps: string[];
  /** 本次写入的冷却时长（分钟，0 = 不进冷却） */
  cooldownMinutes: number;
  /** 是否需要人工到页面上完成操作（滑块 / 点选 / 登录） */
  humanActionRequired: boolean;
  /** 主按钮文案；null = 无需人工动作，只能等待冷却 */
  actionLabel: string | null;
}

export interface RiskAlertInput {
  code?: number | null;
  /** 原始提示（平台文案或本地判定结果），为空时用级别默认结论 */
  message?: string;
  /** 已按用户设置解析出的冷却时长（safety.ts::resolveCooldownMs） */
  cooldownMs: number;
}

const MAX_COOLDOWN_MINUTES = 24 * 60;

function minutesOf(ms: number): number {
  const m = Math.round((Number(ms) || 0) / 60000);
  if (!Number.isFinite(m) || m <= 0) return 0;
  return Math.min(MAX_COOLDOWN_MINUTES, m);
}

/**
 * 码 → 提示文案。
 *
 * 级别与冷却比例的权威在 safety.ts（CODE_MAP / resolveCooldownMs），此处只决定「怎么说」，
 * 不重复定义任何时长，避免两处口径漂移。
 */
export function buildRiskAlert(input: RiskAlertInput): RiskAlert {
  const code = input.code == null ? null : Number(input.code);
  const signal = classifyRiskCode(code);
  const severity: RiskSeverity = signal?.severity || 'challenge';
  const cooldownMinutes = minutesOf(input.cooldownMs);
  const raw = String(input.message || '').trim();
  const msgOr = (fallback: string) => raw || fallback;

  if (severity === 'banned') {
    return {
      code,
      severity,
      tone: 'error',
      title: '账号已被限制，自动化已全部停止',
      summary: msgOr('平台判定该账户存在异常行为，已限制访问'),
      steps: [
        '不要点「重新投递 / 重试」：重复请求会把封禁从 1 天升级到 3 天甚至更久',
        '到 BOSS 直聘网页查看解禁时间与原因，期间不要反复刷新受限页面',
        '解禁后先用人工浏览器正常使用 1~2 天，再重新开启自动化',
        '本应用不会尝试绕过平台风控',
      ],
      cooldownMinutes,
      humanActionRequired: false,
      actionLabel: code == null ? null : '查看受限页面',
    };
  }

  if (severity === 'challenge') {
    // 35 = 滑块/点选安全验证；36 = 账户异常（风险评分高）
    const isCaptcha = Number(code) === 35;
    return {
      code,
      severity,
      tone: 'error',
      title: isCaptcha ? '需要完成安全验证（滑块 / 点选）' : '账户异常，需要人工验证',
      summary: msgOr(isCaptcha ? '平台要求完成人机验证后才能继续' : '平台判定账户风险较高，要求人工验证'),
      steps: isCaptcha
        ? [
          '右侧浏览器已停在验证页，请手动完成滑块 / 点选验证',
          '验证通过后回到这里点「重新投递 / 开始采集」继续',
          '若验证页已消失，到右侧浏览器重新打开一次该页面',
          '验证未完成前不要重复点重试，否则会升级为封禁',
        ]
        : [
          '先完成右侧浏览器里的验证（若有），再等冷却结束',
          '期间不要重复投递；连续重试会升级为封禁（32）',
          '到 BOSS 网页确认账号状态是否正常',
        ],
      cooldownMinutes,
      humanActionRequired: true,
      actionLabel: isCaptcha ? '去完成验证' : '去处理',
    };
  }

  if (severity === 'env') {
    return {
      code,
      severity,
      tone: 'error',
      title: '检测到环境异常，已暂停',
      summary: msgOr('平台判定当前浏览器环境异常'),
      steps: [
        '确认仍是同一台电脑、同一网络；近期不要切换代理 / VPN / 加速器',
        '看启动日志有没有 PROFILE-VERSION-MISMATCH（UA 与内核版本不一致会被判环境异常）',
        '手动打开 BOSS 确认页面能正常访问，再继续',
      ],
      cooldownMinutes,
      humanActionRequired: true,
      actionLabel: '打开 BOSS 确认',
    };
  }

  if (severity === 'rate_limited') {
    return {
      code,
      severity,
      tone: 'warning',
      title: '请求过于频繁，已自动退避',
      summary: msgOr('平台限速（1006）：请求频率超过阈值'),
      steps: [
        `已自动冷却 ${cooldownMinutes || 0} 分钟，期间不要刷新页面或重复启动`,
        '到「设置 → 防封号」把「每分钟动作」调低（建议 ≤ 4）',
        '冷却结束后先投递 1~2 个岗位观察是否仍被限速',
      ],
      cooldownMinutes,
      humanActionRequired: false,
      actionLabel: null,
    };
  }

  // severity === 'login'
  return {
    code,
    severity,
    tone: 'warning',
    title: '登录已失效，自动化已暂停',
    summary: msgOr('会话失效或未登录'),
    steps: [
      '到右侧浏览器对应平台重新扫码 / 密码登录',
      '登录后回到这里重新开始投递或采集',
    ],
    cooldownMinutes,
    humanActionRequired: true,
    actionLabel: '去登录',
  };
}

/**
 * 系统通知正文（Windows toast）。
 * 约束：main.cjs::showSystemNotification 会把 body 截到 300 字，超长会把最关键的
 * 「下一步」截掉，因此这里固定只带 结论 + 前两步。
 */
export function notifyBodyFor(alert: RiskAlert): string {
  const steps = alert.steps.slice(0, 2).map((s, i) => `${i + 1}. ${s}`);
  const cool = alert.cooldownMinutes > 0 ? `（已冷却 ${alert.cooldownMinutes} 分钟）` : '';
  return [alert.summary + cool, ...steps].join('\n').slice(0, 300);
}

/** 系统通知标题：带上风控码，便于用户与日志/平台提示对应 */
export function notifyTitleFor(alert: RiskAlert): string {
  return `已自动停止（风控 ${alert.code ?? '-'}）· ${alert.title}`.slice(0, 80);
}
