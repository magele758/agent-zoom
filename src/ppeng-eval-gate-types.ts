/* ============================================================================
 * ppeng-agent-core Capability Evaluation Non-Degradation Gate Contracts
 * Hard-blocks merging or marking features as completed/merged for
 * ppeng-agent-core (and alias ppeng-agent-bot) whenever Agent capability
 * evaluation fails, degrades, drops frozen floor cases, or lacks required
 * non-degradation evidence on capability-affecting paths.
 * ============================================================================ */

export const PPENG_CANONICAL_PROJECT = "ppeng-agent-core" as const;

export const PPENG_PROJECT_ALIASES = [
  "ppeng-agent-core",
  "ppeng-agent-bot",
] as const;

export const PPENG_REPO_SLUGS = [
  "magele758/ppeng-agent-core",
  "magele758/ppeng-agent-bot",
] as const;

export const PPENG_PACKAGE_NAME = "@ppeng/agent-workspace" as const;

export const PPENG_CAPABILITY_PATH_PREFIXES = [
  "packages/core/",
  "packages/agent-loop/",
  "packages/capability-gateway/",
  "packages/agent-",
  "apps/daemon/",
  "skills/",
  "scripts/agent-eval/",
] as const;

export const PPENG_PROTECTED_FLOOR_FILES = [
  "doc/eval-results/2026-11-04-session-regression-floor.json",
  "doc/eval-results/2026-11-04-session-capability-floor.json",
  "doc/eval-results/grok-bot-baseline-20261024.json",
] as const;

export const PPENG_EVAL_SIGNALS = [
  "fast_failed",
  "fast_skipped",
  "fast_timeout",
  "daemon_missing",
  "verify_wiring_failed",
  "floor_tampered",
  "hflow_rule_blocked",
  "regressed",
  "blocked",
  "dropped",
  "invalid",
  "inconclusive",
  "pass_rate_drop",
  "category_drop",
  "budget_regression",
  "weakened_policy",
  "missing_live_evidence",
  "live_capability_not_established",
  "explicit_degraded_claim",
] as const;

export type PpengEvalSignal = (typeof PPENG_EVAL_SIGNALS)[number];

export interface PpengTargetContext {
  project?: string | null;
  canonicalProject?: string | null;
  repoFullName?: string | null;
  repoPath?: string | null;
}

export interface PpengFastEvalSummary {
  exitCode: number | null;
  timedOut?: boolean;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  skippedCases: number;
  daemonOk: boolean;
  failedCaseIds?: string[];
  rawTail?: string;
}

export interface PpengCompareReportSummary {
  evaluationKind?: "live" | "simulation" | string | null;
  verdict?: string | null;
  promotionEligible?: boolean | null;
  control?: boolean | null;
  gitSha?: string | null;
  dirty?: boolean | null;
  baselinePassRate?: number | null;
  candidatePassRate?: number | null;
  categoryDrops?: Array<{ category: string; drop: number }>;
  tokenRatio?: number | null;
  latencyRatio?: number | null;
  regressions?: string[];
  blockers?: string[];
  invalid?: string[];
  policyWeakened?: boolean;
}

export interface PpengFloorCheckSummary {
  verdict: "held" | "dropped" | "baseline" | "invalid";
  droppedTaskIds?: string[];
  reason?: string;
}

export interface PpengRulePluginSummary {
  invoked: boolean;
  exitCode: number | null;
  passed: boolean;
  summary?: string | null;
  defects?: string[];
}

export interface PpengCapabilityArtifacts {
  changedPaths: string[];
  diffKnown: boolean;
  headSha?: string | null;
  allowFloorUpdate?: boolean;
  explicitCallbackVerdict?: string | null;
  rulePlugin?: PpengRulePluginSummary | null;
  fastEval?: PpengFastEvalSummary | null;
  wiringVerifyExitCode?: number | null;
  liveCompare?: PpengCompareReportSummary | null;
  floorCheck?: PpengFloorCheckSummary | null;
}

export interface PpengEvalGateResult {
  applies: boolean;
  ok: boolean;
  touchesCapabilityPaths: boolean;
  reason: string;
  signals: PpengEvalSignal[];
  httpStatus: 200 | 422;
  httpCode: "ok" | "capability_eval_degraded";
  deliveryState: "verify_failed" | null;
  verifyPassed: false | null;
}
