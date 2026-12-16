// 风控弹框 —— 命中平台风控时**必须让用户看见**的唯一界面。
//
// 为什么必须是弹框而不是一行日志：风控升级是分钟级的（1006 限速 → 35 滑块 → 36 异常 → 32 封禁），
// 用户在别的页面 / 窗口收进托盘时，日志滚动区根本不会被看到；等他自己发现，账号已经进下一级。
// 因此：① 系统通知把人叫回来（lib/notify.ts），② 回到应用后这个弹框给出「现在该做什么」。
//
// 弹框不可用「遮罩点击」误关：命中 32/35 时用户需要明确确认，避免手滑关掉后再也找不到原因。

import { Button, Modal, Tag, Typography } from 'antd';
import type { RiskAlert } from '@/lib/bossclaw/riskAlert';

const { Text, Paragraph } = Typography;

export interface RiskAlertModalProps {
  alert: RiskAlert | null;
  /** 用户点了「去完成验证 / 去登录 / 打开受限页面」：由调用方聚焦到对应标签页 */
  onPrimary: () => void;
  /** 关闭弹框（风控状态不变，只是收起提示） */
  onClose: () => void;
}

export default function RiskAlertModal({ alert, onPrimary, onClose }: RiskAlertModalProps) {
  const open = Boolean(alert);
  const alertData = alert;
  const canGo = Boolean(alertData?.actionLabel);

  return (
    <Modal
      open={open}
      title={
        alertData ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Tag color={alertData.tone === 'error' ? 'red' : 'orange'} style={{ marginInlineEnd: 0 }}>
              风控 {alertData.code ?? '-'}
            </Tag>
            <span>{alertData.title}</span>
          </span>
        ) : ''
      }
      onCancel={onClose}
      maskClosable={false}
      keyboard={false}
      width={520}
      destroyOnHidden
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button onClick={onClose}>我知道了</Button>
          {canGo && (
            <Button type="primary" danger={alertData?.tone === 'error'} onClick={onPrimary}>
              {alertData?.actionLabel}
            </Button>
          )}
        </div>
      }
    >
      {alertData && (
        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
          <Paragraph style={{ marginBottom: 10 }}>
            <Text strong>{alertData.summary}</Text>
          </Paragraph>
          {alertData.cooldownMinutes > 0 && (
            <Paragraph style={{ marginBottom: 10 }}>
              <Text type="secondary">
                已自动冷却 {alertData.cooldownMinutes} 分钟（截止约{' '}
                {new Date(Date.now() + alertData.cooldownMinutes * 60000).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
                ）；期间所有投递 / 采集 / 跟聊均已暂停。
              </Text>
            </Paragraph>
          )}
          <ol style={{ margin: '0 0 10px', paddingInlineStart: 20 }}>
            {alertData.steps.map((s) => (
              <li key={s} style={{ marginBottom: 4 }}>{s}</li>
            ))}
          </ol>
          <Text type="secondary" style={{ fontSize: 12 }}>
            风控命中是平台侧判定，本应用只做「主动降频 + 遇险即停」，不会尝试绕过验证。
          </Text>
        </div>
      )}
    </Modal>
  );
}
