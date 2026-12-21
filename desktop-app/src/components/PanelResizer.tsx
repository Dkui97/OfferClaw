/**
 * PanelResizer —— 三栏自由缩放用的可拖拽分隔条（2026-12-21）
 *
 * 设计要点：
 * - 只负责指针事件与 rAF 节流，宽度计算/落库交给调用方（onDragStart / onDrag / onDragEnd）；
 * - 拖拽期间在 <html> 上挂 `is-panel-resizing`：CSS 用全屏透明遮罩拦截 webview 的鼠标事件，
 *   否则指针划过 <webview>（OOPIF 独立进程）时宿主页面收不到 pointermove，拖拽会「卡住」；
 * - 拖拽只回调 clientX，不触碰任何任务/浏览器状态，纯前端展示层；
 * - 子元素（children）用于浮出折叠/最大化按钮，按钮点击不会触发拖拽。
 */
import { useRef } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';

export interface PanelResizerProps {
  /** 无障碍名称（role="separator"） */
  ariaLabel: string;
  className?: string;
  /** 拖拽开始（携带起始 clientX，调用方据此记录起始宽度） */
  onDragStart?: (clientX: number) => void;
  /** 拖拽中（已按 rAF 节流，每帧最多回调一次） */
  onDrag?: (clientX: number) => void;
  /** 拖拽结束（提交最终宽度到 store） */
  onDragEnd?: () => void;
  /** 双击：重置宽度 / 切换折叠 */
  onDoubleClick?: () => void;
  /** 分隔条内 hover 浮出的按钮组（折叠 / 最大化） */
  children?: ReactNode;
}

export default function PanelResizer({
  ariaLabel,
  className,
  onDragStart,
  onDrag,
  onDragEnd,
  onDoubleClick,
  children,
}: PanelResizerProps) {
  const rafRef = useRef(0);
  const lastXRef = useRef(0);
  // 回调放 ref：拖拽期间即便父组件重渲染换了闭包，也始终调用最新的 onDrag
  const onDragRef = useRef(onDrag);
  onDragRef.current = onDrag;

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // 浮出的工具按钮不启动拖拽
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    lastXRef.current = e.clientX;
    document.documentElement.classList.add('is-panel-resizing');
    onDragStart?.(e.clientX);

    const flush = () => {
      rafRef.current = 0;
      onDragRef.current?.(lastXRef.current);
    };
    const onMove = (ev: PointerEvent) => {
      lastXRef.current = ev.clientX;
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(flush);
    };
    const finish = () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
        flush(); // 松手前把最后一帧位置补上，避免宽度停在上一帧
      }
      document.documentElement.classList.remove('is-panel-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      onDragEnd?.();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  return (
    <div
      className={'panel-resizer' + (className ? ' ' + className : '')}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      title="拖动调整宽度 · 双击重置"
      onPointerDown={handlePointerDown}
      onDoubleClick={onDoubleClick}
    >
      <span className="panel-resizer__grip" aria-hidden />
      {children ? <div className="panel-resizer__tools">{children}</div> : null}
    </div>
  );
}
