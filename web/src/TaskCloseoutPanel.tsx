import type { DirectDispatchDeliveryInfo } from "../../src/execution-pipeline-types";
import { closeoutReview } from "./closeout-review";

interface Props {
  delivery: DirectDispatchDeliveryInfo;
  verifyCommand: string;
  targetBranch: string;
  opensPr: boolean;
  push: boolean;
  busy: boolean;
  applying: boolean;
  error: string;
  onPush: (push: boolean) => void;
  onApply: () => void;
  onPrepareRepair?: (reason: string) => void;
}

export function TaskCloseoutPanel({ delivery, verifyCommand, targetBranch, opensPr, push, busy, applying, error, onPush, onApply, onPrepareRepair }: Props) {
  const review = closeoutReview(delivery, verifyCommand, opensPr, targetBranch);
  if (!review) return null;
  const files = delivery.dirtyFiles ?? [];
  const hasDetails = Boolean(delivery.summary || delivery.verifyOutput || files.length || delivery.pendingRunId);
  return <section aria-label="代码交付" className={`ewb-closeout-callout${review.failed ? " is-error" : ""}`}>
    <h4>{review.headline}</h4>
    {review.failed && <>
      <p className="ewb-closeout-reason">{review.reason}</p>
      <div className="ewb-closeout-repair">
        {onPrepareRepair ? <>
          <button type="button" disabled={busy} onClick={() => onPrepareRepair(review.reason)}>准备修复指令</button>
          <span>检查指令后发给执行者，等修复完成再交付。</span>
        </> : <span>可在本次执行目录修复，或启动新会话后把失败原因发给执行者。</span>}
      </div>
    </>}
    {hasDetails && <details className="ewb-closeout-details">
      <summary>查看执行报告{files.length ? `与 ${files.length} 个改动文件` : ""}</summary>
      {delivery.summary && <p>{delivery.summary}</p>}
      {delivery.verifyOutput && <pre className="ewb-log-tail">{delivery.verifyOutput}</pre>}
      {files.length > 0 && <ul aria-label="工作区改动文件">{files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
      {delivery.pendingRunId && <p>收尾计划 <code>{delivery.pendingRunId}</code></p>}
    </details>}
    <div className="ewb-closeout-next">
      {error && <p role="alert">{error}</p>}
      {verifyCommand ? <>
        <p>验收命令 <code>{verifyCommand}</code></p>
        <p>命令成功后，{review.destination}。</p>
      </> : <p>本次未配置验收命令。确认交付会直接{review.destination}。</p>}
      <div className="ewb-closeout-actions">
        <button type="button" className="ewb-btn-forest" disabled={busy} onClick={onApply}>
          {applying ? "正在交付…" : review.action}
        </button>
        {!opensPr && <label className="ewb-inline-check">
          <input type="checkbox" checked={push} disabled={busy} onChange={(event) => onPush(event.target.checked)} />
          合并后推送到远端
        </label>}
      </div>
    </div>
  </section>;
}
