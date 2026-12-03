import type { DirectDispatchDeliveryInfo } from "../../src/execution-pipeline-types.ts";

export function closeoutReview(delivery: DirectDispatchDeliveryInfo, verifyCommand: string, opensPr: boolean, targetBranch: string) {
  if (delivery.state === "merged" || delivery.state === "pr_open") return null;
  const failed = delivery.state === "verify_failed";
  if (!failed && delivery.state !== "awaiting_closeout" && !delivery.dirtyFiles?.length) return null;

  const auditFailed = /^(fail(?:ed)?|reject(?:ed)?|block(?:ed)?)$/i.test(delivery.auditVerdict ?? "");
  const headline = failed ? auditFailed ? "审计未通过，交付已暂停" : "交付已暂停，等待修复" : "改动等待交付";
  let reason = "";
  if (failed) {
    const summary = delivery.summary?.trim();
    const diagnostic = delivery.verifyOutput?.split(/\r?\n/).map((line) => line.trim()).find((line) =>
      /error TS\d+|cannot find|module not found|^FAIL\b|[A-Za-z]*Error:|错误|失败/i.test(line));
    const failingSentence = summary?.split(/(?<=[。；])|\n+/).map((line) => line.trim()).find((line) =>
      /失败|缺失|未通过|无法|阻断|failed|error/i.test(line));
    reason = diagnostic || failingSentence || summary || "执行者报告了失败，尚未提供具体原因。";
  }
  const destination = opensPr ? "推送工作分支并创建 PR，等待人工合入" : `提交工作区改动并合入 ${targetBranch}`;
  const action = verifyCommand
    ? `${failed ? "重新验收" : "验收"}并${opensPr ? "创建 PR" : "合并"}`
    : `直接${opensPr ? "创建 PR" : "提交并合并"}`;
  return { failed, headline, reason, destination, action };
}
