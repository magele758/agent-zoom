export const EVOLUTION_TARGET_KINDS = [
  "skill",
  "harness_script",
  "agents_rule",
  "hook",
  "prompt",
  "workflow",
] as const;

export type EvolutionTargetKind = (typeof EVOLUTION_TARGET_KINDS)[number];

export const EVOLUTION_ENTRY_STATUSES = [
  "active",
  "superseded",
  "reverted",
  "needs_revalidation",
] as const;

export type EvolutionEntryStatus = (typeof EVOLUTION_ENTRY_STATUSES)[number];

export const MODEL_VALIDATION_STATUSES = ["pass", "fail", "degraded"] as const;

export type ModelValidationStatus = (typeof MODEL_VALIDATION_STATUSES)[number];

export const EVOLUTION_CONFLICT_KINDS = [
  "rule_key_conflict",
  "overlapping_path_unlinked",
  "cross_model_drift",
  "missing_observed_outcome",
  "broken_supersedes_ref",
] as const;

export type EvolutionConflictKind = (typeof EVOLUTION_CONFLICT_KINDS)[number];

export type EvolutionConflictSeverity = "high" | "medium" | "low";

export interface EvolutionFailureCase {
  /** Concise title of the concrete fault case that triggered this change. */
  title: string;
  /** Observed error trace, log snippet, or reproduction failure output. */
  failureTrace: string;
  /** Deterministic command or trigger used to reproduce the fault. */
  reproCommand?: string | null;
  /** Exit code observed when reproducing the fault, if applicable. */
  exitCode?: number | null;
  /** Optional link to issue, task ID, test case, or commit reference. */
  sourceRef?: string | null;
}

export interface EvolutionEvalContext {
  /** Primary model on which this harness/rule change was authored and evaluated. */
  model: string;
  /** Optional runner/provider identifier (e.g., agy, codex, claude, grok). */
  provider?: string | null;
  /** Benchmark, test suite, or scenario name used for verification. */
  benchmarkOrSuite?: string | null;
  /** Verification command executed to measure observedOutcome. */
  verifyCommand?: string | null;
  /** Git commit SHA associated with this change, if available. */
  commitSha?: string | null;
  /** ISO-8601 timestamp when observedOutcome was measured. */
  verifiedAt?: string | null;
}

export interface ModelValidationRecord {
  model: string;
  status: ModelValidationStatus;
  observedOutcome: string;
  verifyCommand?: string | null;
  verifiedAt: string;
}

/**
 * Google SIM (Self-Improvement Memory) 4-tuple record for local Skill / Harness evolution.
 * Captures problem, rationale, predicted outcome, observed outcome, concrete failure case,
 * and model evaluation context to prevent cross-model drift and silent rule conflicts.
 */
export interface EvolutionLedgerEntry {
  id: string;
  targetKind: EvolutionTargetKind;
  targetPaths: string[];
  ruleKey: string | null;
  /** Short cluster tag grouping recurring harness defects (e.g., "stop-hook-bypass"). */
  problemCluster: string;
  /** SIM #1: Concrete problem description. */
  problemDescription: string;
  /** SIM #2: Modification rationale & underlying assumption. */
  rationale: string;
  /** SIM #3: Expected behavioral shift. */
  predictedOutcome: string;
  /** SIM #4: Measured delta after verification (null until verified). */
  observedOutcome: string | null;
  /** Triggering concrete failure case with evidence/reproduction anchor. */
  failureCase: EvolutionFailureCase;
  /** Evaluation context (model, suite, verify command, commit). */
  evalContext: EvolutionEvalContext;
  status: EvolutionEntryStatus;
  /** Prior entry IDs intentionally replaced by this evolution step. */
  supersedes: string[];
  /** Subsequent cross-model revalidation records. */
  modelValidations: ModelValidationRecord[];
  author: string;
  createdAt: string;
  updatedAt: string;
}

export interface EvolutionLedgerDetail {
  entry: EvolutionLedgerEntry;
  supersedesEntries: EvolutionLedgerEntry[];
  supersededBy: EvolutionLedgerEntry[];
}

export interface EvolutionConflictFinding {
  kind: EvolutionConflictKind;
  severity: EvolutionConflictSeverity;
  entryIds: string[];
  paths: string[];
  ruleKey: string | null;
  problemCluster: string | null;
  targetModel: string | null;
  message: string;
  recommendation: string;
}

export interface EvolutionLedgerSummary {
  total: number;
  byStatus: Record<EvolutionEntryStatus, number>;
  byTargetKind: Record<EvolutionTargetKind, number>;
  models: string[];
  clusters: string[];
  conflictCount: number;
  highSeverityConflictCount: number;
}

export interface EvolutionLedgerQueryResult {
  entries: EvolutionLedgerEntry[];
  summary: EvolutionLedgerSummary;
  conflicts: EvolutionConflictFinding[];
}

export interface EvolutionDiffCheckResult {
  ok: boolean;
  governedPaths: string[];
  ignoredPaths: string[];
  uncoveredPaths: string[];
  coveredBy: Record<string, string[]>;
  requiredNewEntryMode: boolean;
  message: string;
}

export interface EvolutionSyncFileResult {
  direction: "import" | "export" | "both";
  filePath: string;
  imported: number;
  updated: number;
  skipped: number;
  exported: number;
  totalInStore: number;
}
