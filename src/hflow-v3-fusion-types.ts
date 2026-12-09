import { z } from "zod";
import {
  FORMATION_MODES,
  TASK_COMPLEXITIES,
  TASK_RISK_TIERS,
  type FormationMode,
  type PipelineStage,
  type TaskComplexity,
  type TaskRiskTier,
} from "./execution-pipeline-types.ts";

/* ============================================================================
 * OPC-OS <-> Herdr / herdr-flow v3 <-> Agent Home Central Fusion Contracts
 * Shared across backend services (src/server/*) and frontend (web/src/*).
 * ============================================================================ */

export type HflowSlotHealthStatus = "healthy" | "degraded" | "blocked";

export interface HflowModelSlotStatus {
  slot: string;
  cli: string;
  tier: "high" | "mid" | "low" | "audit" | string;
  effectiveModel: string;
  modelFamily: string;
  quotaBucket: string;
  pinned: boolean;
  reliability: number | null;
  sampleCount: number;
  degraded: boolean;
  healthStatus: HflowSlotHealthStatus;
  failureDomain: string | null;
  retryAfter: number | null;
  reason: string | null;
  extraArgs: string[];
}

export interface HflowModelStackSnapshot {
  catalogPresent: boolean;
  catalogUpdatedAt: string | null;
  slots: HflowModelSlotStatus[];
  disabledSlots: string[];
  gitHubHost: string;
  defaultMaxConcurrent: number;
  machineConcurrency: Record<string, number>;
  fetchedAt: string;
}

export interface HerdrChildWorkerView {
  address: string;
  name: string;
  parent: string | null;
  runId: string | null;
  attemptId: string | null;
  taskId: string | null;
  state: "live" | "ended" | "unknown";
  rawStatus: string | null;
  hidden: boolean;
}

export interface UiVerifyFindingView {
  severity: "p0" | "p1" | "info";
  category?: string | null;
  summary: string;
  timestampSec: number | null;
  fixSuggestion?: string | null;
}

export type UiVerifyGateState =
  | "off"
  | "pass"
  | "blocked"
  | "missing"
  | "stale"
  | "waived"
  | "inconclusive";

export interface UiVerifyGateSummary {
  state: UiVerifyGateState;
  blocked: boolean;
  verdictId: string | null;
  subjectSha: string | null;
  p0Count: number;
  p1Count: number;
  videoPath: string | null;
  videoAvailable: boolean;
  durationMs: number | null;
  manifestId: string | null;
  waivedBy?: string | null;
  waiveReason?: string | null;
  reason: string | null;
  findings: UiVerifyFindingView[];
}

export type HflowDeliveryAutonomy = "manual" | "judge" | "strict";

export type HflowDeliveryTarget =
  | "local_commit"
  | "local_merge"
  | "push_branch"
  | "open_pr"
  | "pr_auto_merge"
  | "custom_ship";

export type HflowDeliveryStatus =
  | "pending"
  | "judging"
  | "closing_out"
  | "pr_waiting"
  | "shipping"
  | "post_verifying"
  | "delivered"
  | "needs_fix"
  | "needs_human"
  | "aborted"
  | "failed";

export interface HflowDeliveryEscalationOption {
  label: string;
  detail?: string | null;
}

export interface HflowDeliveryEscalationView {
  prompt: string;
  context?: string | null;
  reasons: string[];
  options: HflowDeliveryEscalationOption[];
  recommended?: string | null;
  stakes?: string | null;
  stopped?: string | null;
  why?: string | null;
}

export interface HflowDeliverySummary {
  deliveryId: string;
  runId: string;
  repoPath: string;
  subjectSha: string;
  autonomy: HflowDeliveryAutonomy;
  target: HflowDeliveryTarget;
  targetBranch: string | null;
  status: HflowDeliveryStatus;
  decision: string | null;
  confidence: number | null;
  judgeRunner: string | null;
  rulePack: string | null;
  prUrl: string | null;
  commitSha: string | null;
  summary: string | null;
  inboxNotified: boolean;
  inboxMessageId: string | null;
  escalation: HflowDeliveryEscalationView | null;
  updatedAt: string;
}

export interface HflowVerdictDetailView {
  verdictId: string;
  runId: string;
  subjectSha: string;
  kind: "independent_audit" | "mainline" | "delivery_judge" | "ui_visual" | string;
  decision: "pass" | "fail" | "inconclusive" | string;
  auditorRunner: string | null;
  modelFamily: string | null;
  score: number | null;
  summary: string | null;
  defects: string[];
  findings: Array<{
    severity?: string | null;
    title?: string | null;
    summary?: string | null;
    file?: string | null;
    timestampSec?: number | null;
  }>;
  evidenceRefs: string[];
  createdAt: string | null;
}

export interface HflowAttemptSummaryView {
  attemptId: string;
  taskId: string;
  runner: string;
  role: string;
  host: string;
  workDir: string;
  branch: string;
  terminalId: string;
  status: string;
  subjectSha: string;
  error: string;
  updatedAt: string;
}

export interface HflowRelayCheckpointView {
  checkpointId: string;
  round: number;
  snapshotSha: string;
  summary: string;
  verifyPassed: boolean | null;
  createdAt: string;
}

export interface HflowRaceWinnerView {
  attemptId: string | null;
  runner: string | null;
  score: number | null;
  outcome: string | null;
  summary: string | null;
}

export interface HflowV3RunProjection {
  runId: string;
  requestId: string | null;
  taskId: string | null;
  repoPath: string;
  baseSha: string;
  resolvedMode: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  attempts: HflowAttemptSummaryView[];
  verdicts: HflowVerdictDetailView[];
  uiVerify: UiVerifyGateSummary | null;
  delivery: HflowDeliverySummary | null;
  nextCheckpoints: HflowRelayCheckpointView[];
  raceWinner: HflowRaceWinnerView | null;
}

export interface HflowRepoRuleDeliveryView {
  packId: string;
  title: string;
  autonomy: HflowDeliveryAutonomy | null;
  target: HflowDeliveryTarget | null;
  targetBranch: string | null;
  shipSteps: string[];
  requiredGates: string[];
  defaultVerifyCommand: string | null;
}

/* ---------- Unified Intervention Hub Contracts (Wave B) ---------- */

export const INTERVENTION_SOURCE_KINDS = [
  "herdr_blocked",
  "hflow_delivery",
  "ui_verify_blocked",
  "agent_home_approval",
  "pipeline_closeout",
  "pipeline_design",
] as const;
export type InterventionSourceKind = (typeof INTERVENTION_SOURCE_KINDS)[number];

export const INTERVENTION_ACTIONS = [
  "approve_deliver",
  "resume_deliver",
  "hold",
  "return_to_fix",
  "waive_ui_verify",
  "apply_closeout",
  "focus_herdr",
  "answer_design",
  "approve_agent_home",
  "reject_agent_home",
] as const;
export type InterventionActionKind = (typeof INTERVENTION_ACTIONS)[number];

export interface UnifiedInterventionItem {
  id: string;
  sourceKind: InterventionSourceKind;
  severity: "p0" | "p1";
  taskId: string | null;
  taskTitle: string;
  project: string;
  repoPath: string | null;
  runId: string | null;
  deliveryId: string | null;
  terminalAddress: string | null;
  inboxMessageId: string | null;
  approvalId: string | null;
  designQuestionId: string | null;
  title: string;
  summary: string;
  reasons: string[];
  options: Array<{ label: string; detail?: string | null; action: InterventionActionKind }>;
  recommendedAction?: InterventionActionKind | null;
  isBlockedPermission?: boolean;
  uiVerify?: UiVerifyGateSummary | null;
  delivery?: HflowDeliverySummary | null;
  deepLinkHash: string;
  createdAt: string;
  updatedAt: string;
}

export const InterventionResolveSchema = z.object({
  action: z.enum(INTERVENTION_ACTIONS),
  reason: z.string().trim().max(1000).optional(),
  fixInstruction: z.string().trim().max(4000).optional(),
  answer: z.string().trim().max(2000).optional(),
  questionId: z.string().trim().max(200).optional(),
});
export type InterventionResolveInput = z.infer<typeof InterventionResolveSchema>;

export interface InterventionListResponse {
  ok: true;
  total: number;
  items: UnifiedInterventionItem[];
  byKind: Partial<Record<InterventionSourceKind, number>>;
  fetchedAt: string;
}

/* ---------- Central Task Ingest for Agent Home -> Cockpit (Q1 Option A) ---------- */

export const CentralTaskIngestSchema = z.object({
  externalRef: z.string().trim().min(1).max(240),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(20_000).optional().default(""),
  project: z.string().trim().max(120).optional().default(""),
  repoPath: z.string().trim().max(1000).optional(),
  verifyCommand: z.string().trim().max(2000).optional(),
  priority: z.enum(["P0", "P1", "P2", "P3"]).optional().default("P1"),
  complexity: z.enum(TASK_COMPLEXITIES).optional(),
  riskTier: z.enum(TASK_RISK_TIERS).optional(),
  formation: z.enum(FORMATION_MODES).optional().default("auto"),
  targetHost: z.string().trim().max(120).optional().default("auto"),
  requesterBotId: z.string().trim().max(120).optional(),
  sessionId: z.string().trim().max(200).optional(),
  goalId: z.string().trim().max(200).optional(),
  callbackUrl: z.string().trim().max(1000).optional(),
  autoQueue: z.boolean().optional().default(true),
  autoStart: z.boolean().optional().default(false),
});
export type CentralTaskIngestInput = z.infer<typeof CentralTaskIngestSchema>;

export interface CentralTaskIngestResult {
  ok: true;
  deduplicated: boolean;
  started: boolean;
  queued: boolean;
  stage: PipelineStage;
  taskId: string;
  externalRef: string;
  formation: FormationMode;
  complexity: TaskComplexity;
  riskTier: TaskRiskTier;
}
