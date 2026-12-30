// store/useUpdateStore.ts —— 应用内自动更新状态机
//
// 流程：idle → checking → available（用户确认）→ downloading → verifying → installing
//       → 主进程静默安装并自动重启（Windows）/ 打开系统安装器（macOS / Linux）
// 任一步失败 → error（可重试 / 关闭）；用户取消下载 → 回到 available。
// 状态放在全局 store：设置页「版本与更新」卡片、启动每日检查通知、全局更新弹窗共用同一份进度，
// 避免两处各自维护状态导致「弹窗关了卡片还在转圈」之类的口径漂移。
import { create } from 'zustand';
import { checkForUpdates, type UpdateCheckResult } from '@/lib/bossclaw/updateCheck';
import { electronApi } from '@/lib/electronApi';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done'
  | 'error';

export interface UpdateProgress {
  phase?: string;
  received?: number;
  total?: number;
  percent?: number;
  bytesPerSecond?: number;
}

interface UpdateState {
  phase: UpdatePhase;
  result: UpdateCheckResult | null;
  progress: UpdateProgress | null;
  /** 更新流程（下载 / 安装）失败原因 */
  error: string;
  /** 安装器已打开（macOS / Linux）的引导文案 */
  doneMessage: string;
  modalOpen: boolean;
  check: (force?: boolean) => Promise<UpdateCheckResult>;
  /** 写入外部检查结果（如启动时的每日自动检查） */
  setResult: (result: UpdateCheckResult) => void;
  /** 弹出「发现新版本，是否立即更新」询问框 */
  promptUpdate: (result?: UpdateCheckResult) => void;
  /** 重新打开更新弹窗（有可用更新时回到询问态） */
  openPrompt: () => void;
  /** 用户确认更新：下载 → 校验 → 自动安装 */
  startUpdate: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  retry: () => void;
  dismiss: () => void;
  closeDone: () => void;
}

let progressUnsub: (() => void) | null = null;
let activeRun = 0;

const BUSY_PHASES: UpdatePhase[] = ['downloading', 'verifying', 'installing'];

function isBusy(phase: UpdatePhase): boolean {
  return BUSY_PHASES.includes(phase);
}

export const useUpdateStore = create<UpdateState>()((set, get) => ({
  phase: 'idle',
  result: null,
  progress: null,
  error: '',
  doneMessage: '',
  modalOpen: false,

  check: async (force = false) => {
    const cur = get();
    if (isBusy(cur.phase)) {
      return cur.result || { ok: false, current: '', error: '正在更新中，请稍候' };
    }
    set({ phase: 'checking' });
    let r: UpdateCheckResult;
    try {
      r = await checkForUpdates(force);
    } catch (e) {
      r = {
        ok: false,
        current: get().result?.current || '',
        error: e instanceof Error ? e.message : String(e),
      };
    }
    // 检查期间如果已进入下载/安装，不覆盖更新流程状态
    const now = get().phase;
    if (now === 'checking' || !isBusy(now)) {
      set({ result: r, phase: r.ok && r.hasUpdate ? 'available' : 'idle' });
    }
    return r;
  },

  setResult: (result) => {
    if (isBusy(get().phase)) return;
    set({
      result,
      phase: result.ok && result.hasUpdate ? 'available' : 'idle',
      error: '',
      progress: null,
    });
  },

  promptUpdate: (result) => {
    const cur = get();
    if (isBusy(cur.phase)) return;
    const r = result || cur.result;
    if (!r?.ok || !r.hasUpdate) return;
    set({ result: r, phase: 'available', error: '', progress: null, modalOpen: true });
  },

  openPrompt: () => {
    const cur = get();
    if (isBusy(cur.phase)) {
      set({ modalOpen: true });
      return;
    }
    if (!cur.result?.ok || !cur.result.hasUpdate) return;
    set({ phase: 'available', error: '', progress: null, modalOpen: true });
  },

  startUpdate: async () => {
    const cur = get();
    const r = cur.result;
    if (!r?.ok || !r.hasUpdate) return;
    if (isBusy(cur.phase) || cur.phase === 'checking') return;
    const asset = r.asset;
    if (!asset) {
      set({
        phase: 'error',
        error: '当前系统暂未找到适配的安装包，请稍后再试',
        progress: null,
        modalOpen: true,
      });
      return;
    }

    const run = ++activeRun;
    set({
      phase: 'downloading',
      modalOpen: true,
      error: '',
      doneMessage: '',
      progress: { phase: 'downloading', received: 0, total: asset.size || 0, percent: 0, bytesPerSecond: 0 },
    });

    progressUnsub?.();
    progressUnsub = electronApi.appUpdate.onProgress((p) => {
      if (run !== activeRun) return;
      const s = get();
      if (s.phase !== 'downloading' && s.phase !== 'verifying') return;
      const nextPhase: UpdatePhase = p.phase === 'verifying' ? 'verifying' : 'downloading';
      set({
        progress: { ...(s.progress || {}), ...p },
        ...(nextPhase !== s.phase ? { phase: nextPhase } : {}),
      });
    });

    try {
      const dl = await electronApi.appUpdate.download({
        version: r.latest,
        name: asset.name,
        url: asset.url,
        size: asset.size,
        sha256: asset.sha256,
      });
      if (run !== activeRun) return;
      if (!dl.ok || !dl.filePath) {
        if (dl.canceled) {
          set({ phase: 'available', progress: null, error: '' });
        } else {
          set({ phase: 'error', progress: null, error: dl.error || '下载更新失败，请稍后重试' });
        }
        return;
      }

      const curProgress = get().progress || {};
      set({
        phase: 'installing',
        progress: {
          ...curProgress,
          phase: 'installing',
          percent: 100,
          received: dl.bytes ?? curProgress.received ?? 0,
          total: dl.bytes ?? curProgress.total ?? asset.size ?? 0,
        },
      });

      const inst = await electronApi.appUpdate.install({ filePath: dl.filePath });
      if (run !== activeRun) return;
      if (!inst.ok) {
        set({ phase: 'error', progress: null, error: inst.error || '安装更新失败，请稍后重试' });
        return;
      }
      if (inst.willQuit) {
        // 主进程稍后会退出并由安装器接管：保持「正在安装并重启」提示
        set({ phase: 'installing', doneMessage: '' });
      } else {
        set({
          phase: 'done',
          modalOpen: true,
          doneMessage: inst.message || '安装程序已打开，请按系统提示完成更新',
        });
      }
    } catch (e) {
      if (run !== activeRun) return;
      set({
        phase: 'error',
        progress: null,
        error: e instanceof Error ? e.message : String(e),
        modalOpen: true,
      });
    } finally {
      if (run === activeRun) {
        progressUnsub?.();
        progressUnsub = null;
      }
    }
  },

  cancelDownload: async () => {
    const s = get();
    if (s.phase !== 'downloading' && s.phase !== 'verifying') return;
    try {
      await electronApi.appUpdate.cancel();
    } catch {
      /* 取消失败不影响下载结果回传 */
    }
  },

  retry: () => {
    const s = get();
    if (s.phase !== 'error') return;
    void s.startUpdate();
  },

  dismiss: () => {
    const s = get();
    if (isBusy(s.phase)) return;
    set({ modalOpen: false });
  },

  closeDone: () => {
    if (isBusy(get().phase)) return;
    set({ modalOpen: false });
  },
}));
