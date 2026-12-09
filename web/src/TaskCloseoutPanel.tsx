import { useRef, useState } from "react";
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
  runId?: string | null;
  waiving?: boolean;
  onPush: (push: boolean) => void;
  onApply: () => void;
  onPrepareRepair?: (reason: string) => void;
  onApproveDeliver?: () => void;
  onWaiveUiVerify?: (reason: string) => Promise<void> | void;
}

function uiVerifyStateBadgeClass(state: string): string {
  if (state === "pass" || state === "waived") return "is-ok";
  if (state === "blocked") return "is-bad";
  return "is-warn";
}

function findingSeverityBadgeClass(severity: string): string {
  if (severity === "p0") return "is-bad";
  if (severity === "p1") return "is-warn";
  return "is-node";
}

function formatConfidencePercent(confidence: number): string {
  const pct = confidence <= 1 ? confidence * 100 : confidence;
  return `${Math.round(pct)}%`;
}

export function TaskCloseoutPanel({
  delivery,
  verifyCommand,
  targetBranch,
  opensPr,
  push,
  busy,
  applying,
  error,
  runId,
  waiving = false,
  onPush,
  onApply,
  onPrepareRepair,
  onApproveDeliver,
  onWaiveUiVerify,
}: Props) {
  const [waiveReason, setWaiveReason] = useState("");
  const [waiveLocalError, setWaiveLocalError] = useState("");
  const videoRef = useRef<HTMLVideoElement>(null);

  const review = closeoutReview(delivery, verifyCommand, opensPr, targetBranch);
  if (!review) return null;

  const files = delivery.dirtyFiles ?? [];
  const hasDetails = Boolean(delivery.summary || delivery.verifyOutput || files.length || delivery.pendingRunId);
  const engine = delivery.deliveryEngine ?? null;
  const escalation = engine?.escalation ?? null;
  const escalationReasons = escalation?.reasons ?? [];
  const escalationOptions = escalation?.options ?? [];
  const showJudgePanel = Boolean(
    !review.uiBlocked
    && (review.needsHuman || (engine && escalation && engine.status === "needs_human")),
  );
  const showJudgeApprove = Boolean(showJudgePanel && onApproveDeliver);
  const uiVerify = delivery.uiVerify ?? null;
  const showUiVerify = Boolean(uiVerify && uiVerify.state !== "off");
  const uiFindings = uiVerify?.findings ?? [];
  const videoRunId = runId || delivery.activeRunId || delivery.pendingRunId || engine?.runId || null;
  const showVideo = Boolean(uiVerify?.videoAvailable && videoRunId);
  const canWaiveUi = Boolean(
    onWaiveUiVerify
    && uiVerify
    && (uiVerify.blocked
      || uiVerify.state === "blocked"
      || uiVerify.state === "missing"
      || uiVerify.state === "stale"
      || uiVerify.state === "inconclusive"),
  );

  function seekVideo(seconds: number) {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = seconds;
    void video.play?.().catch(() => {});
  }

  async function handleWaive() {
    const trimmed = waiveReason.trim();
    if (!trimmed) {
      setWaiveLocalError("请填写豁免原因。");
      return;
    }
    if (!onWaiveUiVerify) return;
    setWaiveLocalError("");
    try {
      await onWaiveUiVerify(trimmed);
      setWaiveReason("");
    } catch (cause) {
      setWaiveLocalError(cause instanceof Error ? cause.message : "豁免 UI 门禁失败。");
    }
  }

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
    {review.needsHuman && !review.failed && review.reason && !showJudgePanel && (
      <p className="ewb-closeout-reason">{review.reason}</p>
    )}
    {showJudgePanel && (
      <div className="ewb-judge-escalation" role="region" aria-label="Release Judge 人工升级">
        <div className="ewb-judge-head">
          <strong>Release Judge 拦截升级</strong>
          {engine?.judgeRunner && <span className="ewb-badge is-qa">Judge {engine.judgeRunner}</span>}
          {engine?.autonomy && <span className="ewb-badge">{engine.autonomy}</span>}
          {engine?.target && <span className="ewb-badge is-node">{engine.target}</span>}
          {typeof engine?.confidence === "number" && Number.isFinite(engine.confidence) && (
            <span className="ewb-badge">置信度 {formatConfidencePercent(engine.confidence)}</span>
          )}
        </div>
        {escalationReasons.length > 0 && (
          <div className="ewb-judge-reasons">
            {escalationReasons.map((reason, idx) => (
              <span key={`${reason}-${idx}`} className="ewb-badge is-warn">{reason}</span>
            ))}
          </div>
        )}
        <p className="ewb-judge-prompt">{escalation?.prompt || review.reason}</p>
        {escalation?.why && <p className="ewb-judge-meta">原因：{escalation.why}</p>}
        {escalation?.stakes && <p className="ewb-judge-meta">影响：{escalation.stakes}</p>}
        {escalation?.stopped && <p className="ewb-judge-meta">拦截点：{escalation.stopped}</p>}
        {escalation?.context && <p className="ewb-judge-meta">上下文：{escalation.context}</p>}
        {escalationOptions.length > 0 && (
          <ul className="ewb-judge-options">
            {escalationOptions.map((option, idx) => (
              <li key={`${option.label}-${idx}`}>
                <strong>{option.label}</strong>
                {option.label === escalation?.recommended && <> <span className="ewb-badge is-ok">推荐</span></>}
                {option.detail && <>：{option.detail}</>}
              </li>
            ))}
          </ul>
        )}
        {onApproveDeliver && (
          <div className="ewb-closeout-actions">
            <button type="button" className="ewb-btn-forest" disabled={busy || applying} onClick={onApproveDeliver}>
              {applying ? "正在执行交付…" : "批准并执行 hflow deliver"}
            </button>
          </div>
        )}
      </div>
    )}
    {showUiVerify && uiVerify && (
      <div className="ewb-ui-verify-panel" role="region" aria-label="UI 视觉终验">
        <div className="ewb-ui-verify-head">
          <strong>UI 视觉终验</strong>
          <span className={`ewb-badge ${uiVerifyStateBadgeClass(uiVerify.state)}`}>{uiVerify.state}</span>
          <span className={`ewb-badge ${uiVerify.p0Count > 0 ? "is-bad" : "is-ok"}`}>P0 {uiVerify.p0Count}</span>
          <span className={`ewb-badge ${uiVerify.p1Count > 0 ? "is-warn" : ""}`}>P1 {uiVerify.p1Count}</span>
        </div>
        {uiVerify.state === "waived" && uiVerify.waiveReason ? (
          <p className="ewb-policy-sub">已人工豁免：{uiVerify.waiveReason}</p>
        ) : uiVerify.reason ? (
          <p className="ewb-policy-sub">{uiVerify.reason}</p>
        ) : null}
        {uiFindings.length > 0 && (
          <ul className="ewb-ui-verify-findings">
            {uiFindings.map((finding, idx) => {
              const hasTimestamp = typeof finding.timestampSec === "number" && Number.isFinite(finding.timestampSec);
              return (
                <li key={`${finding.severity}-${finding.timestampSec ?? "na"}-${idx}`}>
                  <span className={`ewb-badge ${findingSeverityBadgeClass(finding.severity)}`}>
                    {finding.severity.toUpperCase()}
                  </span>
                  {hasTimestamp && (showVideo ? (
                    <button
                      type="button"
                      className="ewb-ui-verify-ts"
                      onClick={() => seekVideo(finding.timestampSec!)}
                    >
                      @{finding.timestampSec}s
                    </button>
                  ) : (
                    <span className="ewb-ui-verify-ts">@{finding.timestampSec}s</span>
                  ))}
                  {finding.category && <span className="ewb-badge">{finding.category}</span>}
                  <span>{finding.summary}</span>
                  {finding.fixSuggestion && <span className="ewb-policy-sub">修复建议：{finding.fixSuggestion}</span>}
                </li>
              );
            })}
          </ul>
        )}
        {showVideo && videoRunId && (
          <video
            ref={videoRef}
            className="ewb-ui-verify-video"
            controls
            preload="metadata"
            src={`/api/opc/hflow/runs/${encodeURIComponent(videoRunId)}/video`}
          />
        )}
        {canWaiveUi && (
          <div className="ewb-ui-verify-waive">
            <input
              type="text"
              aria-label="豁免 UI 门禁原因"
              placeholder="填写豁免原因（必填）"
              value={waiveReason}
              disabled={busy || waiving}
              onChange={(event) => {
                setWaiveReason(event.target.value);
                if (waiveLocalError) setWaiveLocalError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && waiveReason.trim() && !busy && !waiving) {
                  event.preventDefault();
                  void handleWaive();
                }
              }}
            />
            <button
              type="button"
              disabled={busy || waiving || !waiveReason.trim()}
              onClick={() => void handleWaive()}
            >
              {waiving ? "正在豁免…" : "豁免 UI 门禁 (Waive)"}
            </button>
          </div>
        )}
        {waiveLocalError && <p role="alert">{waiveLocalError}</p>}
      </div>
    )}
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
        {!showJudgeApprove && (
          <button type="button" className="ewb-btn-forest" disabled={busy} onClick={onApply}>
            {applying ? "正在交付…" : review.action}
          </button>
        )}
        {!opensPr && <label className="ewb-inline-check">
          <input type="checkbox" checked={push} disabled={busy} onChange={(event) => onPush(event.target.checked)} />
          合并后推送到远端
        </label>}
      </div>
    </div>
  </section>;
}
