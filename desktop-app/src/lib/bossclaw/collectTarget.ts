// 采集「页面是否就是本组合的目标页」的判定（唯一权威）。
//
// 为什么需要：`waitTabReady` 原先只看 readyState / 卡片数 / 正文长度。上一组合的页面**同样满足**
// 这三个条件，于是新导航刚发起就判「已就绪」并开始点卡片 → 下一轮 `loadURLInTab` 又把还在加载的
// 页面顶掉。典型症状就是日志里成片的 `ERR_ABORTED`、点到空卡片、解析不全。
//
// 口径：只比较「平台无关的稳定部分」——host + path + 白名单内的查询参数（值已解码）。
// 忽略 `seoRefer` 之类平台附加参数与参数顺序（BOSS 会重定向补参、重排），否则永远判不等。

/**
 * 参与比对的查询参数 = **结果集的语义身份**，不是 URL 字节身份。
 *
 * 只取 query + city 两个：
 *   · query（关键词）与 city（城市）不同 → 必然是另一个结果页，这正是要拦的「读到上一组合」；
 *   · jobType / experience / degree / salary / scale 平台会按自身筛选状态**丢弃或改写**（等于默认值时
 *     通常不再回写进 URL），若一并参与比对，正常页面会被判成「不匹配」而白等到超时。
 * 另外 page 不参与：当前采集不翻页（见 searchUrl.ts buildJobSearchUrl）。
 */
const TRACKED_PARAMS = ['query', 'city'];

/**
 * 归一化后的目标键：`host + path + 已排序的跟踪参数`。
 * 非法 URL / 非 http(s) 一律返回空串（调用方据此判定「无法比对」而不是「匹配」）。
 */
export function collectTargetKey(url: string): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const params: Array<[string, string]> = [];
  for (const key of TRACKED_PARAMS) {
    const value = u.searchParams.get(key);
    if (value) params.push([key, value]);
  }
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = params.map(([k, v]) => `${k}=${v}`).join('&');
  const path = u.pathname.replace(/\/+$/, '') || '/';
  return `${u.host.toLowerCase()}${path}${query ? `?${query}` : ''}`;
}

/** 当前页面是否就是本组合的目标页（host + path + 跟踪参数全部一致） */
export function sameCollectTarget(actualUrl: string, expectedUrl: string): boolean {
  const a = collectTargetKey(actualUrl);
  if (!a) return false;
  return a === collectTargetKey(expectedUrl);
}

/** 两个 URL 的 host + path 是否相同（诊断用：查询参数被平台改掉时给出可读原因） */
export function sameCollectPath(actualUrl: string, expectedUrl: string): boolean {
  const cut = (u: string) => {
    const k = collectTargetKey(u);
    const i = k.indexOf('?');
    return i < 0 ? k : k.slice(0, i);
  };
  const a = cut(actualUrl);
  if (!a) return false;
  return a === cut(expectedUrl);
}
