// 风控事件总线 —— 让「任何引擎」命中的风控都能弹到用户面前。
//
// 为什么需要总线：风控处置散在三条独立通道里（工作台 DOM/API 投递、自动沟通、Camoufox 跟聊监听），
// 它们各自都能写冷却与日志，但只有工作台那一条接得到「界面弹框 + Windows 通知」。
// 结果是：自动沟通/跟聊在后台被拦时**完全没有提示**，用户第二天才发现账号已受限——
// 而平台的处罚是累进的（限速 → 验证 → 异常 → 封禁，且天数会累加）。
//
// 设计约束：
//   · 本模块只做「广播」，不认识 UI、不发通知、不做业务判断（谁订阅谁决定）；
//   · 订阅者抛错绝不能影响发布方（风控处置本身要继续执行）；
//   · 不用 window 事件 / CustomEvent：渲染层与 store 都可能早于组件挂载触发，纯订阅集合更可控。

export interface RiskEvent {
  /** 平台风控码（31/32/35/36/37/38/1006…），未知时为 null */
  code: number | null;
  /** 平台原始提示或本地判定结果 */
  message: string;
  /** 本次写入的冷却时长（毫秒）；0 = 不进冷却 */
  cooldownMs: number;
  /** 触发风控的标签页（有则弹框主按钮可直接定位到那一页） */
  tabId?: string;
  /** 来源通道，仅用于日志排查 */
  source?: 'workbench' | 'auto-chat' | 'watch' | 'collect' | 'drill';
}

type Listener = (event: RiskEvent) => void;

const listeners = new Set<Listener>();

/** 广播一次风控事件；无订阅者时静默（例如冷启动阶段） */
export function publishRisk(event: RiskEvent): void {
  const evt: RiskEvent = {
    code: event.code == null ? null : Number(event.code),
    message: String(event.message || ''),
    cooldownMs: Math.max(0, Number(event.cooldownMs) || 0),
    tabId: event.tabId || '',
    source: event.source,
  };
  for (const listener of [...listeners]) {
    try {
      listener(evt);
    } catch {
      /* 单个订阅者异常不得影响风控处置本身 */
    }
  }
}

/** 订阅风控事件，返回取消订阅函数 */
export function subscribeRisk(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 当前订阅者数量（回归断言用，避免「订阅被静默删掉」时无人发现） */
export function riskSubscriberCount(): number {
  return listeners.size;
}
