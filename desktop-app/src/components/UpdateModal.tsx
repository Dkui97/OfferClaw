// 全局更新弹窗：询问是否更新 → 下载 / 校验进度 → 自动安装重启（或错误重试）
//
// 交互口径（类微信更新）：
//   · 询问态：明确告知「应用内自动更新」，不再出现「前往下载」或任何网页跳转；
//   · 下载 / 校验 / 安装中：不可通过遮罩、Esc 或右上角关闭误关，提供取消下载（校验 / 安装阶段不提供）；
//   · 失败态：给出可读原因与重试入口；
//   · 无适配安装包：直接说明系统暂无安装包，不提供跳转外链。
import type { ReactNode } from 'react';
import { Alert, Button, Modal, Progress } from 'antd';
import {
  CheckCircleFilled,
  CheckOutlined,
  CloseCircleOutlined,
  CloudDownloadOutlined,
  DownloadOutlined,
  LoadingOutlined,
  ReloadOutlined,
  RocketOutlined,
} from '@ant-design/icons';
import { useUpdateStore } from '@/store/useUpdateStore';
import { formatBytes } from '@/lib/bossclaw/updateCheck';

const AUTO_FEATURES = ['自动下载', '自动校验', '安装并重启'];

export default function UpdateModal() {
  const phase = useUpdateStore((s) => s.phase);
  const result = useUpdateStore((s) => s.result);
  const progress = useUpdateStore((s) => s.progress);
  const error = useUpdateStore((s) => s.error);
  const doneMessage = useUpdateStore((s) => s.doneMessage);
  const modalOpen = useUpdateStore((s) => s.modalOpen);
  const startUpdate = useUpdateStore((s) => s.startUpdate);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const retry = useUpdateStore((s) => s.retry);
  const dismiss = useUpdateStore((s) => s.dismiss);
  const closeDone = useUpdateStore((s) => s.closeDone);

  const latest = result?.latest || '';
  const current = result?.current || '';
  const asset = result?.asset;
  const busy = phase === 'downloading' || phase === 'verifying' || phase === 'installing';
  const closable = !busy;
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress?.percent) || (phase === 'installing' ? 100 : 0))));
  const total = Number(progress?.total) || Number(asset?.size) || 0;
  const received = Number(progress?.received) || 0;
  const speed = Number(progress?.bytesPerSecond) || 0;

  const onCancel = () => {
    if (phase === 'done') {
      closeDone();
      return;
    }
    dismiss();
  };

  let body: ReactNode = null;

  if (phase === 'downloading' || phase === 'verifying') {
    const verifying = phase === 'verifying';
    body = (
      <div className="app-update-dialog" aria-live="polite">
        <div className="app-update-dialog__hero">
          <div className="app-update-dialog__icon">
            <DownloadOutlined />
          </div>
          <div className="app-update-dialog__heading">
            <div className="app-update-dialog__title" id="app-update-title">
              正在更新 OfferClaw <span className="app-update-dialog__version">v{latest}</span>
            </div>
            <div className="app-update-dialog__sub">下载完成后将自动校验、安装并重启应用</div>
          </div>
        </div>
        <div className="app-update-dialog__progress">
          <div className="app-update-dialog__progress-top">
            <span>{verifying ? '正在校验安装包完整性…' : '正在下载安装包'}</span>
            <span className="app-update-dialog__percent">{pct}%</span>
          </div>
          <Progress
            percent={pct}
            showInfo={false}
            strokeColor="var(--brand)"
            trailColor="var(--border)"
            strokeWidth={8}
            strokeLinecap="round"
          />
          <div className="app-update-dialog__progress-meta">
            <span>
              {verifying
                ? '校验通过后自动开始安装'
                : total > 0
                  ? `${formatBytes(received)} / ${formatBytes(total)}`
                  : formatBytes(received)}
            </span>
            {!verifying && speed > 0 ? <span>{formatBytes(speed)}/s</span> : null}
          </div>
        </div>
        <div className="app-update-dialog__footer">
          <Button onClick={() => void cancelDownload()} disabled={verifying}>
            取消下载
          </Button>
        </div>
      </div>
    );
  } else if (phase === 'installing') {
    body = (
      <div className="app-update-dialog" aria-live="polite">
        <div className="app-update-dialog__hero">
          <div className="app-update-dialog__icon">
            <LoadingOutlined spin />
          </div>
          <div className="app-update-dialog__heading">
            <div className="app-update-dialog__title" id="app-update-title">
              正在安装更新
            </div>
            <div className="app-update-dialog__sub">OfferClaw v{latest} 即将安装完成</div>
          </div>
        </div>
        <div className="app-update-dialog__note">
          更新即将完成，应用会自动重启，请稍候；请不要手动关闭应用。
        </div>
      </div>
    );
  } else if (phase === 'done') {
    body = (
      <div className="app-update-dialog" aria-live="polite">
        <div className="app-update-dialog__hero">
          <div className="app-update-dialog__icon is-success">
            <CheckCircleFilled />
          </div>
          <div className="app-update-dialog__heading">
            <div className="app-update-dialog__title" id="app-update-title">
              安装程序已打开
            </div>
            <div className="app-update-dialog__sub">OfferClaw v{latest}</div>
          </div>
        </div>
        <div className="app-update-dialog__note">{doneMessage}</div>
        <div className="app-update-dialog__footer">
          <Button type="primary" onClick={closeDone}>
            我知道了
          </Button>
        </div>
      </div>
    );
  } else if (phase === 'error') {
    body = (
      <div className="app-update-dialog" aria-live="polite">
        <div className="app-update-dialog__hero">
          <div className="app-update-dialog__icon is-error">
            <CloseCircleOutlined />
          </div>
          <div className="app-update-dialog__heading">
            <div className="app-update-dialog__title" id="app-update-title">
              更新未完成
            </div>
            <div className="app-update-dialog__sub">当前版本 v{current} 保持不变</div>
          </div>
        </div>
        <Alert type="error" showIcon message={error || '下载或安装更新失败'} />
        <div className="app-update-dialog__hintline">
          可以点击「重试」重新下载；如果多次失败，请稍后在「设置 → 版本与更新」中再试。
        </div>
        <div className="app-update-dialog__footer">
          <Button onClick={dismiss}>关闭</Button>
          <Button type="primary" icon={<ReloadOutlined />} onClick={retry}>
            重试
          </Button>
        </div>
      </div>
    );
  } else if (phase === 'available' || phase === 'checking' || phase === 'idle') {
    const hasAsset = Boolean(asset);
    body = (
      <div className="app-update-dialog" aria-live="polite">
        <div className="app-update-dialog__hero">
          <div className="app-update-dialog__icon">
            <CloudDownloadOutlined />
          </div>
          <div className="app-update-dialog__heading">
            <div className="app-update-dialog__title" id="app-update-title">
              发现新版本 <span className="app-update-dialog__version">v{latest}</span>
            </div>
            <div className="app-update-dialog__sub">
              当前版本 v{current}
              {asset?.size ? ` · 安装包约 ${formatBytes(asset.size)}` : ''}
            </div>
          </div>
        </div>
        {hasAsset ? (
          <div className="app-update-dialog__note">
            <div>更新将由应用自动完成，无需前往网页手动下载：</div>
            <div className="app-update-dialog__chips">
              {AUTO_FEATURES.map((label) => (
                <span className="app-update-dialog__chip" key={label}>
                  <CheckOutlined />
                  {label}
                </span>
              ))}
            </div>
          </div>
        ) : (
          <Alert
            type="warning"
            showIcon
            message="当前系统暂未找到适配的安装包"
            description="请稍后再试，或确认系统版本是否受支持。"
          />
        )}
        <div className="app-update-dialog__footer">
          <Button onClick={dismiss}>{hasAsset ? '稍后再说' : '我知道了'}</Button>
          {hasAsset ? (
            <Button type="primary" icon={<RocketOutlined />} onClick={() => void startUpdate()}>
              立即更新
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <Modal
      open={modalOpen}
      centered
      width={460}
      footer={null}
      title={null}
      closable={closable}
      maskClosable={closable}
      keyboard={closable}
      onCancel={onCancel}
      className="app-update-modal"
      destroyOnClose={false}
    >
      {body}
    </Modal>
  );
}
