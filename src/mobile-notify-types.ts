/**
 * Shared contract types for OPC OS Mobile Notifications (Feishu Interactive Cards + Tailscale Mobile Deep Links).
 */

export const MOBILE_NOTIFY_EVENTS = [
  "task_completed",
  "task_merged",
  "task_pr_open",
  "task_failed",
  "task_awaiting_closeout",
  "decision_escalated",
  "test",
] as const;

export type MobileNotifyEventKind = (typeof MOBILE_NOTIFY_EVENTS)[number];

export interface MobileNotifyConfig {
  enabled: boolean;
  /** Masked webhook URL returned by GET API; never expose raw secret token to browser. */
  feishuWebhookMasked: string;
  feishuWebhookConfigured: boolean;
  /** Public / Tailscale HTTPS base URL for clickable mobile links (e.g. https://macbook-pro-2.taile7bb25.ts.net:52443). */
  mobileBaseUrl: string;
  notifyOnCompleted: boolean;
  notifyOnFailed: boolean;
  notifyOnPrOpen: boolean;
  notifyOnAwaitingCloseout: boolean;
  notifyOnDecisionEscalated: boolean;
  updatedAt: string;
}

export interface MobileNotifyConfigPatch {
  enabled?: boolean;
  /** Pass full https://open.feishu.cn/open-apis/bot/v2/hook/... URL to update, or "" to clear DB override. */
  feishuWebhookUrl?: string;
  mobileBaseUrl?: string;
  notifyOnCompleted?: boolean;
  notifyOnFailed?: boolean;
  notifyOnPrOpen?: boolean;
  notifyOnAwaitingCloseout?: boolean;
  notifyOnDecisionEscalated?: boolean;
}

export interface MobileNotifyPayload {
  event: MobileNotifyEventKind;
  dedupeKey: string;
  taskId?: string | null;
  project?: string | null;
  title: string;
  summary?: string | null;
  executorName?: string | null;
  host?: string | null;
  branch?: string | null;
  commitSha?: string | null;
  prUrl?: string | null;
  verifyPassed?: boolean | null;
  auditVerdict?: string | null;
  detailHash?: string | null;
}

export interface MobileNotifyLogRecord {
  id: string;
  dedupeKey: string;
  event: MobileNotifyEventKind;
  channel: "feishu_webhook";
  status: "sent" | "skipped" | "failed";
  taskId: string | null;
  title: string;
  summary: string;
  error: string | null;
  createdAt: string;
}

export interface MobileNotifySendResult {
  sent: boolean;
  skipped: boolean;
  reason: string;
  logId?: string;
}

export interface MobileNotifyStatusResponse {
  config: MobileNotifyConfig;
  recentLogs: MobileNotifyLogRecord[];
}
