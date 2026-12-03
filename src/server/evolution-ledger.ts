import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  EVOLUTION_ENTRY_STATUSES,
  EVOLUTION_TARGET_KINDS,
  MODEL_VALIDATION_STATUSES,
  type EvolutionConflictFinding,
  type EvolutionDiffCheckResult,
  type EvolutionEntryStatus,
  type EvolutionEvalContext,
  type EvolutionFailureCase,
  type EvolutionLedgerDetail,
  type EvolutionLedgerEntry,
  type EvolutionLedgerQueryResult,
  type EvolutionLedgerSummary,
  type EvolutionSyncFileResult,
  type EvolutionTargetKind,
  type ModelValidationRecord,
} from "../evolution-ledger-types.ts";
import {
  DEFAULT_LEDGER_RELATIVE_PATH,
  MAX_MODEL_VALIDATIONS,
  analyzeConflicts,
  buildSupersedesClosure,
  checkDiffCoverage,
  compareTimestamps,
  fileContentHash,
  hasLatestValidationFailure,
  isGovernedHarnessPath,
  isValidIsoTimestamp,
  latestValidationByModel,
  loadLedgerFile as loadLedgerFileRaw,
  normalizeHarnessPath as normalizeHarnessPathRaw,
  parseLedgerJsonl as parseLedgerJsonlRaw,
  pathsOverlap as pathsOverlapRaw,
  readLedgerSnapshot as readLedgerSnapshotRaw,
  sameCorePayload,
  saveLedgerFile,
  serializeLedgerJsonl,
  summarizeLedger,
  validateEntry as validateEntryRaw,
  withLedgerFileLock as withLedgerFileLockRaw,
  writeTempLedgerFile,
} from "../../scripts/evolution-ledger.mjs";
import { ApiError } from "./logic.ts";
import { submitAuth } from "./workflow/http.ts";

export {
  DEFAULT_LEDGER_RELATIVE_PATH,
  MAX_MODEL_VALIDATIONS,
  isGovernedHarnessPath,
  isValidIsoTimestamp,
  saveLedgerFile,
  serializeLedgerJsonl,
  summarizeLedger,
};

const ENTRY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/i;

const nullableShort = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v.length > 0 ? v : null))
    .nullable()
    .optional();

const nullableIsoTimestamp = (label: string) =>
  z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v.length > 0 ? v : null))
    .refine((v) => v === null || isValidIsoTimestamp(v), `${label} 需为严格 ISO-8601 时间戳（含时区）`)
    .nullable()
    .optional();

const updateOutcomeSchema = z.strictObject({
  observedOutcome: z.string().trim().min(1, "实测变化（observedOutcome）不能为空").max(2000),
  commitSha: z
    .string()
    .trim()
    .regex(COMMIT_SHA_RE, "commitSha 需为 7-40 位十六进制 SHA")
    .nullable()
    .optional(),
  verifiedAt: nullableIsoTimestamp("verifiedAt"),
  status: z.enum(EVOLUTION_ENTRY_STATUSES).optional(),
});

const modelValidationInputSchema = z.strictObject({
  model: z.string().trim().min(1, "模型名称不能为空").max(120),
  status: z.enum(MODEL_VALIDATION_STATUSES),
  observedOutcome: z.string().trim().min(1, "实测变化不能为空").max(2000),
  verifyCommand: nullableShort(500),
  verifiedAt: nullableIsoTimestamp("verifiedAt"),
});

const checkDiffSchema = z.strictObject({
  changedPaths: z.array(z.string().min(1).max(260)).max(500),
  requiredEntryIds: z.array(z.string().trim().regex(ENTRY_ID_RE)).max(100).optional(),
  includeTests: z.boolean().optional(),
});

const syncFileSchema = z.strictObject({
  direction: z.enum(["import", "export", "both"]).default("both"),
});

export function normalizeHarnessPath(raw: string): string {
  try {
    return normalizeHarnessPathRaw(raw);
  } catch (error) {
    throw new ApiError(400, "evolution_invalid_path", error instanceof Error ? error.message : String(error));
  }
}

export function pathsOverlap(a: string, b: string): boolean {
  try {
    return pathsOverlapRaw(a, b);
  } catch (error) {
    throw new ApiError(400, "evolution_invalid_path", error instanceof Error ? error.message : String(error));
  }
}

export function parseLedgerJsonl(raw: string): EvolutionLedgerEntry[] {
  try {
    return parseLedgerJsonlRaw(raw);
  } catch (error) {
    throw new ApiError(422, "evolution_ledger_corrupt", error instanceof Error ? error.message : String(error));
  }
}

export function loadLedgerFile(filePath: string): EvolutionLedgerEntry[] {
  try {
    return loadLedgerFileRaw(filePath);
  } catch (error) {
    throw new ApiError(422, "evolution_ledger_corrupt", error instanceof Error ? error.message : String(error));
  }
}

function readLedgerSnapshot(filePath: string): ReturnType<typeof readLedgerSnapshotRaw> {
  try {
    return readLedgerSnapshotRaw(filePath);
  } catch (error) {
    throw new ApiError(422, "evolution_ledger_corrupt", error instanceof Error ? error.message : String(error));
  }
}

function withLedgerFileLock<T>(filePath: string, fn: () => T): T {
  try {
    return withLedgerFileLockRaw(filePath, fn);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "LEDGER_LOCKED") {
      throw new ApiError(409, "evolution_sync_conflict", error instanceof Error ? error.message : "账本文件正在被占用。");
    }
    throw error;
  }
}

export function analyzeEvolutionConflicts(
  entries: readonly EvolutionLedgerEntry[],
  options: { targetModel?: string; path?: string } = {},
): EvolutionConflictFinding[] {
  try {
    return analyzeConflicts(entries, options);
  } catch (error) {
    throw new ApiError(400, "evolution_invalid_path", error instanceof Error ? error.message : String(error));
  }
}

export function checkGovernedDiffCoverage(
  rawChangedPaths: readonly string[],
  entries: readonly EvolutionLedgerEntry[],
  options: { requiredEntryIds?: readonly string[]; includeTests?: boolean } = {},
): EvolutionDiffCheckResult {
  try {
    return checkDiffCoverage(rawChangedPaths, entries, options);
  } catch (error) {
    throw new ApiError(400, "evolution_invalid_path", error instanceof Error ? error.message : String(error));
  }
}

function generateEntryId(): string {
  return `evl_${randomBytes(6).toString("hex")}`;
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase().replace(/\s+/g, " ");
}

interface LedgerRow {
  id: string;
  target_kind: string;
  target_paths_json: string;
  rule_key: string | null;
  problem_cluster: string;
  problem_description: string;
  rationale: string;
  predicted_outcome: string;
  observed_outcome: string | null;
  failure_case_json: string;
  eval_context_json: string;
  status: string;
  supersedes_json: string;
  model_validations_json: string;
  author: string;
  created_at: string;
  updated_at: string;
}

function rowToEntry(row: LedgerRow): EvolutionLedgerEntry {
  return {
    id: row.id,
    targetKind: row.target_kind as EvolutionTargetKind,
    targetPaths: JSON.parse(row.target_paths_json) as string[],
    ruleKey: row.rule_key,
    problemCluster: row.problem_cluster,
    problemDescription: row.problem_description,
    rationale: row.rationale,
    predictedOutcome: row.predicted_outcome,
    observedOutcome: row.observed_outcome,
    failureCase: JSON.parse(row.failure_case_json) as EvolutionFailureCase,
    evalContext: JSON.parse(row.eval_context_json) as EvolutionEvalContext,
    status: row.status as EvolutionEntryStatus,
    supersedes: JSON.parse(row.supersedes_json) as string[],
    modelValidations: JSON.parse(row.model_validations_json) as ModelValidationRecord[],
    author: row.author,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface EvolutionLedgerStoreOptions {
  ledgerFilePath?: string;
  now?: () => string;
  renameFile?: (oldPath: string, newPath: string) => void;
}

export interface EvolutionLedgerQueryFilters {
  path?: string;
  ruleKey?: string;
  cluster?: string;
  model?: string;
  status?: EvolutionEntryStatus;
  targetKind?: EvolutionTargetKind;
  q?: string;
  targetModel?: string;
}

const SELECT_COLUMNS = `
  id, target_kind, target_paths_json, rule_key, problem_cluster, problem_description,
  rationale, predicted_outcome, observed_outcome, failure_case_json, eval_context_json,
  status, supersedes_json, model_validations_json, author, created_at, updated_at
`;

export const EVOLUTION_LEDGER_DDL = `
  CREATE TABLE IF NOT EXISTS opc_evolution_ledger (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL,
    target_paths_json TEXT NOT NULL,
    rule_key TEXT,
    problem_cluster TEXT NOT NULL,
    problem_description TEXT NOT NULL,
    rationale TEXT NOT NULL,
    predicted_outcome TEXT NOT NULL,
    observed_outcome TEXT,
    failure_case_json TEXT NOT NULL,
    eval_context_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    supersedes_json TEXT NOT NULL DEFAULT '[]',
    model_validations_json TEXT NOT NULL DEFAULT '[]',
    author TEXT NOT NULL DEFAULT 'agent',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_evolution_ledger_status ON opc_evolution_ledger(status, updated_at);
  CREATE INDEX IF NOT EXISTS idx_evolution_ledger_rule_key ON opc_evolution_ledger(rule_key);
  CREATE INDEX IF NOT EXISTS idx_evolution_ledger_cluster ON opc_evolution_ledger(problem_cluster);
`;

export const EVOLUTION_LEDGER_REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const DEFAULT_EVOLUTION_LEDGER_FILE_PATH = resolve(EVOLUTION_LEDGER_REPO_ROOT, DEFAULT_LEDGER_RELATIVE_PATH);

export class EvolutionLedgerStore {
  private readonly ledgerFilePath: string;
  private readonly now: () => string;
  private readonly renameFile: (oldPath: string, newPath: string) => void;

  constructor(private readonly db: DatabaseSync, options: EvolutionLedgerStoreOptions = {}) {
    this.ledgerFilePath = resolve(options.ledgerFilePath ?? DEFAULT_EVOLUTION_LEDGER_FILE_PATH);
    this.now = options.now ?? (() => new Date().toISOString());
    this.renameFile = options.renameFile ?? renameSync;
    db.exec(EVOLUTION_LEDGER_DDL);
  }

  private atomic<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  allEntries(): EvolutionLedgerEntry[] {
    const rows = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM opc_evolution_ledger ORDER BY created_at DESC, id DESC`)
      .all() as unknown as LedgerRow[];
    return rows.map(rowToEntry);
  }

  private findRaw(id: string): EvolutionLedgerEntry | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM opc_evolution_ledger WHERE id=?`)
      .get(id) as unknown as LedgerRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  get(id: string): EvolutionLedgerDetail {
    const entry = this.findRaw(id);
    if (!entry) {
      throw new ApiError(404, "evolution_ledger_missing", `找不到演化账本条目：${id}`);
    }
    const all = this.allEntries();
    const byId = new Map(all.map((e) => [e.id, e]));
    const supersedesEntries = entry.supersedes
      .map((depId) => byId.get(depId))
      .filter((item): item is EvolutionLedgerEntry => Boolean(item));
    const supersededBy = all.filter((item) => item.supersedes.includes(entry.id));
    return { entry, supersedesEntries, supersededBy };
  }

  record(rawInput: unknown): { entry: EvolutionLedgerEntry; created: boolean } {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new ApiError(400, "evolution_ledger_input", "演化账本条目必须为 JSON 对象。");
    }
    const inputObj = rawInput as Record<string, unknown>;
    const keepSupersededActive = inputObj.keepSupersededActive === true;
    if (inputObj.keepSupersededActive !== undefined && typeof inputObj.keepSupersededActive !== "boolean") {
      throw new ApiError(400, "evolution_ledger_input", "keepSupersededActive 必须为布尔值。");
    }

    const now = this.now();
    const rawEval =
      inputObj.evalContext && typeof inputObj.evalContext === "object" && !Array.isArray(inputObj.evalContext)
        ? (inputObj.evalContext as Record<string, unknown>)
        : null;
    const explicitVerifiedAt = rawEval?.verifiedAt !== undefined && rawEval?.verifiedAt !== null && rawEval?.verifiedAt !== "";

    const hydratedInput: Record<string, unknown> = {
      ...inputObj,
      id: inputObj.id ?? generateEntryId(),
      createdAt: inputObj.createdAt ?? now,
      updatedAt: inputObj.updatedAt ?? now,
      ...(rawEval
        ? {
            evalContext: {
              ...rawEval,
              ...(rawEval.verifiedAt === undefined && inputObj.observedOutcome ? { verifiedAt: now } : {}),
            },
          }
        : {}),
    };

    let entry: EvolutionLedgerEntry;
    try {
      entry = validateEntryRaw(hydratedInput, { requireTimestamps: false });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "演化账本条目格式不合法。";
      if (msg.includes("不能 supersedes 自身")) {
        throw new ApiError(400, "evolution_ledger_cycle", msg);
      }
      if (msg.includes("不能以 active 状态")) {
        throw new ApiError(400, "evolution_status_invariant", msg);
      }
      throw new ApiError(400, "evolution_ledger_input", msg);
    }

    return this.atomic(() => {
      const existing = this.findRaw(entry.id);
      if (existing) {
        if (sameCorePayload(existing, entry, { explicitVerifiedAt })) {
          return { entry: existing, created: false };
        }
        throw new ApiError(409, "evolution_ledger_conflict", `条目 ID ${entry.id} 已存在且内容不同。`);
      }

      if (entry.supersedes.length > 0) {
        const all = this.allEntries();
        const byId = new Map(all.map((e) => [e.id, e]));
        for (const depId of entry.supersedes) {
          if (!byId.has(depId)) {
            throw new ApiError(404, "evolution_supersedes_missing", `supersedes 引用的条目不存在：${depId}`);
          }
        }
        byId.set(entry.id, entry);
        const closure = buildSupersedesClosure(byId);
        if (closure.get(entry.id)?.has(entry.id)) {
          throw new ApiError(400, "evolution_ledger_cycle", `条目 ${entry.id} 的 supersedes 关系形成环路。`);
        }
      }

      this.db
        .prepare(
          `INSERT INTO opc_evolution_ledger (
            id, target_kind, target_paths_json, rule_key, problem_cluster, problem_description,
            rationale, predicted_outcome, observed_outcome, failure_case_json, eval_context_json,
            status, supersedes_json, model_validations_json, author, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          entry.id,
          entry.targetKind,
          JSON.stringify(entry.targetPaths),
          entry.ruleKey,
          entry.problemCluster,
          entry.problemDescription,
          entry.rationale,
          entry.predictedOutcome,
          entry.observedOutcome,
          JSON.stringify(entry.failureCase),
          JSON.stringify(entry.evalContext),
          entry.status,
          JSON.stringify(entry.supersedes),
          JSON.stringify(entry.modelValidations),
          entry.author,
          entry.createdAt,
          entry.updatedAt,
        );

      const isLiveEntry = entry.status === "active" || entry.status === "needs_revalidation";
      if (!keepSupersededActive && isLiveEntry && entry.supersedes.length > 0) {
        const updateStmt = this.db.prepare(
          "UPDATE opc_evolution_ledger SET status='superseded', updated_at=? WHERE id=? AND status IN ('active','needs_revalidation')",
        );
        for (const depId of entry.supersedes) {
          updateStmt.run(now, depId);
        }
      }

      return { entry, created: true };
    });
  }

  updateOutcome(id: string, rawInput: unknown): EvolutionLedgerEntry {
    const parsed = updateOutcomeSchema.safeParse(rawInput);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new ApiError(400, "evolution_outcome_input", first?.message ?? "实测变化更新参数无效。");
    }
    const data = parsed.data;
    const now = this.now();

    return this.atomic(() => {
      const current = this.findRaw(id);
      if (!current) {
        throw new ApiError(404, "evolution_ledger_missing", `找不到演化账本条目：${id}`);
      }
      const nextStatus: EvolutionEntryStatus = data.status ?? current.status;
      if (nextStatus === "active" && hasLatestValidationFailure(current)) {
        throw new ApiError(
          409,
          "evolution_validation_unresolved",
          `条目 ${id} 仍存在未解决的 fail/degraded 跨模型复验，无法直接置回 active（请先补录 pass 复验）。`,
        );
      }
      const nextEvalContext: EvolutionEvalContext = {
        ...current.evalContext,
        commitSha: data.commitSha !== undefined ? data.commitSha : current.evalContext.commitSha ?? null,
        verifiedAt: data.verifiedAt ?? now,
      };
      this.db
        .prepare(
          "UPDATE opc_evolution_ledger SET observed_outcome=?, eval_context_json=?, status=?, updated_at=? WHERE id=?",
        )
        .run(data.observedOutcome, JSON.stringify(nextEvalContext), nextStatus, now, id);

      return {
        ...current,
        observedOutcome: data.observedOutcome,
        evalContext: nextEvalContext,
        status: nextStatus,
        updatedAt: now,
      };
    });
  }

  recordModelValidation(id: string, rawInput: unknown): EvolutionLedgerEntry {
    const parsed = modelValidationInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new ApiError(400, "evolution_validation_input", first?.message ?? "跨模型复验参数无效。");
    }
    const data = parsed.data;
    const now = this.now();

    return this.atomic(() => {
      const current = this.findRaw(id);
      if (!current) {
        throw new ApiError(404, "evolution_ledger_missing", `找不到演化账本条目：${id}`);
      }
      if (current.status !== "active" && current.status !== "needs_revalidation") {
        throw new ApiError(
          409,
          "evolution_validation_inactive",
          `条目 ${id} 当前状态为 ${current.status}，无法直接追加跨模型复验。`,
        );
      }
      const record: ModelValidationRecord = {
        model: data.model,
        status: data.status,
        observedOutcome: data.observedOutcome,
        verifyCommand: data.verifyCommand ?? null,
        verifiedAt: data.verifiedAt ?? now,
      };
      const nextValidations = [...current.modelValidations, record];
      if (nextValidations.length > MAX_MODEL_VALIDATIONS) {
        throw new ApiError(
          400,
          "evolution_validation_limit",
          `单条目 modelValidations 最多保留 ${MAX_MODEL_VALIDATIONS} 条，请创建新演化条目 supersedes 本条目。`,
        );
      }
      const latestMap = latestValidationByModel({ modelValidations: nextValidations });
      const hasRemainingFailure = [...latestMap.values()].some((v) => v.status !== "pass");
      const nextStatus: EvolutionEntryStatus = hasRemainingFailure ? "needs_revalidation" : "active";
      this.db
        .prepare("UPDATE opc_evolution_ledger SET model_validations_json=?, status=?, updated_at=? WHERE id=?")
        .run(JSON.stringify(nextValidations), nextStatus, now, id);

      return {
        ...current,
        modelValidations: nextValidations,
        status: nextStatus,
        updatedAt: now,
      };
    });
  }

  query(filters: EvolutionLedgerQueryFilters = {}): EvolutionLedgerQueryResult {
    const all = this.allEntries();
    const filterPath = filters.path?.trim() ? normalizeHarnessPath(filters.path) : null;
    const filterRule = filters.ruleKey?.trim() ? normalizeKey(filters.ruleKey) : null;
    const filterCluster = filters.cluster?.trim() ? normalizeKey(filters.cluster) : null;
    const filterModel = filters.model?.trim() ? normalizeModelKey(filters.model) : null;
    const q = filters.q?.trim().toLowerCase() || null;

    const filtered = all.filter((entry) => {
      if (filterPath && !entry.targetPaths.some((p) => pathsOverlap(p, filterPath))) return false;
      if (filterRule && (!entry.ruleKey || normalizeKey(entry.ruleKey) !== filterRule)) return false;
      if (filterCluster && normalizeKey(entry.problemCluster) !== filterCluster) return false;
      if (filterModel) {
        const primaryMatch = normalizeModelKey(entry.evalContext.model) === filterModel;
        const valMatch = entry.modelValidations.some((v) => normalizeModelKey(v.model) === filterModel);
        if (!primaryMatch && !valMatch) return false;
      }
      if (filters.status && entry.status !== filters.status) return false;
      if (filters.targetKind && entry.targetKind !== filters.targetKind) return false;
      if (q) {
        const haystack = [
          entry.id,
          entry.ruleKey ?? "",
          entry.problemCluster,
          entry.problemDescription,
          entry.rationale,
          entry.predictedOutcome,
          entry.observedOutcome ?? "",
          entry.failureCase.title,
          entry.failureCase.failureTrace,
          entry.evalContext.model,
          ...entry.targetPaths,
        ]
          .join("\n")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    const conflicts = analyzeEvolutionConflicts(all, {
      targetModel: filters.targetModel,
      path: filterPath ?? undefined,
    });
    const summary = summarizeLedger(filtered, conflicts);
    return { entries: filtered, summary, conflicts };
  }

  conflicts(options: { targetModel?: string; path?: string } = {}): EvolutionConflictFinding[] {
    return analyzeEvolutionConflicts(this.allEntries(), options);
  }

  checkDiff(rawInput: unknown): EvolutionDiffCheckResult {
    const parsed = checkDiffSchema.safeParse(rawInput);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new ApiError(400, "evolution_diff_input", first?.message ?? "diff 检查参数无效。");
    }
    return checkGovernedDiffCoverage(parsed.data.changedPaths, this.allEntries(), {
      requiredEntryIds: parsed.data.requiredEntryIds,
      includeTests: parsed.data.includeTests,
    });
  }

  syncFile(rawInput: unknown): EvolutionSyncFileResult {
    const parsed = syncFileSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new ApiError(400, "evolution_sync_input", "direction 仅支持 import、export 或 both。");
    }
    if (this.db.isTransaction) {
      throw new ApiError(409, "evolution_sync_nested_tx", "不能在未提交的外层数据库事务中执行文件同步。");
    }
    const { direction } = parsed.data;
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let exported = 0;
    let totalInStore = 0;

    withLedgerFileLock(this.ledgerFilePath, () => {
      let stagedTmpPath: string | null = null;
      let filePublished = false;
      let publishedHash: string | null = null;
      const initialSnapshot = readLedgerSnapshot(this.ledgerFilePath);
      const initialHash = initialSnapshot.hash;
      const fileEntries = initialSnapshot.entries;
      try {
        this.atomic(() => {
          const existingMap = new Map(this.allEntries().map((e) => [e.id, e]));

          if (direction === "export") {
            for (const item of fileEntries) {
              const existing = existingMap.get(item.id);
              if (!existing) {
                throw new ApiError(
                  409,
                  "evolution_sync_conflict",
                  `账本文件存在数据库尚未收录的条目 ${item.id}，直接 export 会丢弃本地记录，请改用 direction='both' 合并。`,
                );
              }
              const cmp = compareTimestamps(item.updatedAt, existing.updatedAt);
              if (
                cmp > 0 ||
                (cmp === 0 && !sameCorePayload(existing, item, { explicitVerifiedAt: true, includeCreatedAt: true }))
              ) {
                throw new ApiError(
                  409,
                  "evolution_sync_conflict",
                  `账本文件中的条目 ${item.id} 更新于数据库或存在同时间戳分歧，直接 export 会丢弃本地修改，请改用 direction='both' 处理。`,
                );
              }
            }
          }

          if (direction === "import" || direction === "both") {
            const mergedMap = new Map(existingMap);
            for (const item of fileEntries) {
              const existing = existingMap.get(item.id);
              if (!existing) {
                mergedMap.set(item.id, item);
                continue;
              }
              const cmp = compareTimestamps(item.updatedAt, existing.updatedAt);
              if (cmp > 0) {
                mergedMap.set(item.id, item);
              } else if (
                cmp === 0 &&
                !sameCorePayload(existing, item, { explicitVerifiedAt: true, includeCreatedAt: true })
              ) {
                throw new ApiError(
                  409,
                  "evolution_sync_conflict",
                  `条目 ${item.id} 在数据库与 JSONL 文件中具有相同的 updatedAt（${item.updatedAt}）但内容不一致，已中止同步以防静默覆盖。`,
                );
              }
            }
            const closure = buildSupersedesClosure(mergedMap);
            for (const [id, mergedEntry] of mergedMap.entries()) {
              for (const depId of mergedEntry.supersedes) {
                if (!mergedMap.has(depId)) {
                  throw new ApiError(
                    422,
                    "evolution_ledger_corrupt",
                    `同步后的账本条目 ${id} 引用了不存在的 supersedes 条目：${depId}`,
                  );
                }
              }
              if (closure.get(id)?.has(id)) {
                throw new ApiError(422, "evolution_ledger_corrupt", `同步后的账本存在 supersedes 环路引用：${id}`);
              }
            }
            for (const item of fileEntries) {
              const existing = existingMap.get(item.id);
              if (existing) {
                if (compareTimestamps(item.updatedAt, existing.updatedAt) > 0) {
                  this.db
                    .prepare(
                      `UPDATE opc_evolution_ledger SET
                        target_kind=?, target_paths_json=?, rule_key=?, problem_cluster=?, problem_description=?,
                        rationale=?, predicted_outcome=?, observed_outcome=?, failure_case_json=?, eval_context_json=?,
                        status=?, supersedes_json=?, model_validations_json=?, author=?, created_at=?, updated_at=?
                      WHERE id=?`,
                    )
                    .run(
                      item.targetKind,
                      JSON.stringify(item.targetPaths),
                      item.ruleKey,
                      item.problemCluster,
                      item.problemDescription,
                      item.rationale,
                      item.predictedOutcome,
                      item.observedOutcome,
                      JSON.stringify(item.failureCase),
                      JSON.stringify(item.evalContext),
                      item.status,
                      JSON.stringify(item.supersedes),
                      JSON.stringify(item.modelValidations),
                      item.author,
                      item.createdAt,
                      item.updatedAt,
                      item.id,
                    );
                  updated += 1;
                } else {
                  skipped += 1;
                }
                continue;
              }
              this.db
                .prepare(
                  `INSERT INTO opc_evolution_ledger (
                    id, target_kind, target_paths_json, rule_key, problem_cluster, problem_description,
                    rationale, predicted_outcome, observed_outcome, failure_case_json, eval_context_json,
                    status, supersedes_json, model_validations_json, author, created_at, updated_at
                  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                )
                .run(
                  item.id,
                  item.targetKind,
                  JSON.stringify(item.targetPaths),
                  item.ruleKey,
                  item.problemCluster,
                  item.problemDescription,
                  item.rationale,
                  item.predictedOutcome,
                  item.observedOutcome,
                  JSON.stringify(item.failureCase),
                  JSON.stringify(item.evalContext),
                  item.status,
                  JSON.stringify(item.supersedes),
                  JSON.stringify(item.modelValidations),
                  item.author,
                  item.createdAt,
                  item.updatedAt,
                );
              imported += 1;
            }
          }

          const all = this.allEntries();
          totalInStore = all.length;
          if (direction === "export" || direction === "both") {
            const ordered = [...all].sort(
              (a, b) => compareTimestamps(a.createdAt, b.createdAt) || a.id.localeCompare(b.id),
            );
            stagedTmpPath = writeTempLedgerFile(this.ledgerFilePath, ordered);
            const nextHash = fileContentHash(stagedTmpPath);
            // Recheck destination hash immediately before rename to narrow un-locked external editor race.
            if (fileContentHash(this.ledgerFilePath) !== initialHash) {
              throw new ApiError(
                409,
                "evolution_sync_conflict",
                "同步写入前检测到账本 JSONL 文件在外部被并发修改，已回滚本次同步以防覆盖。",
              );
            }
            // Publish JSONL inside the single BEGIN IMMEDIATE transaction so any rename failure
            // rolls back SQLite atomically without a post-COMMIT concurrent-write window.
            this.renameFile(stagedTmpPath, this.ledgerFilePath);
            stagedTmpPath = null;
            publishedHash = nextHash;
            filePublished = true;
            exported = ordered.length;
          }
        });
      } catch (error) {
        if (filePublished && initialSnapshot) {
          // Only revert the published file if it still matches what we just wrote; never discard a concurrent edit.
          if (fileContentHash(this.ledgerFilePath) !== publishedHash) {
            throw new ApiError(
              409,
              "evolution_sync_conflict",
              `数据库提交失败且账本文件在发布后已被外部并发修改，为防丢弃外部改动已中止自动恢复：${error instanceof Error ? error.message : String(error)}`,
            );
          }
          try {
            if (initialSnapshot.exists && initialSnapshot.rawBytes !== null) {
              const restoreTmp = `${this.ledgerFilePath}.restore.${process.pid}.${randomBytes(4).toString("hex")}`;
              try {
                writeFileSync(restoreTmp, initialSnapshot.rawBytes);
                if (fileContentHash(this.ledgerFilePath) !== publishedHash) {
                  throw new ApiError(
                    409,
                    "evolution_sync_conflict",
                    "恢复原账本文件前检测到外部并发修改，已保留外部改动。",
                  );
                }
                this.renameFile(restoreTmp, this.ledgerFilePath);
              } catch (restoreErr) {
                rmSync(restoreTmp, { force: true });
                throw restoreErr;
              }
            } else {
              rmSync(this.ledgerFilePath, { force: true });
            }
          } catch (restoreError) {
            if (restoreError instanceof ApiError) throw restoreError;
            throw new Error(
              `同步提交失败且恢复原账本文件失败：${error instanceof Error ? error.message : String(error)}（恢复错误：${restoreError instanceof Error ? restoreError.message : String(restoreError)}）`,
            );
          }
        }
        throw error;
      } finally {
        if (stagedTmpPath) rmSync(stagedTmpPath, { force: true });
      }
    });

    return {
      direction,
      filePath: this.ledgerFilePath,
      imported,
      updated,
      skipped,
      exported,
      totalInStore,
    };
  }
}

export interface RegisterEvolutionLedgerRouteOptions {
  user: (c: Context) => unknown;
  submitToken?: string;
  ledgerFilePath?: string;
}

export function registerEvolutionLedgerRoutes(
  app: Hono,
  db: DatabaseSync,
  options: RegisterEvolutionLedgerRouteOptions,
): EvolutionLedgerStore {
  const store = new EvolutionLedgerStore(db, { ledgerFilePath: options.ledgerFilePath });
  const { permits } = submitAuth(options.submitToken);
  const requireAccess = (c: Context) => {
    if (permits(c)) return;
    options.user(c);
  };

  const base = "/api/opc/evolution-ledger";

  app.use(base, async (c, next) => {
    requireAccess(c);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use(`${base}/*`, async (c, next) => {
    requireAccess(c);
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get(base, (c) => {
    const statusRaw = c.req.query("status");
    const targetKindRaw = c.req.query("targetKind");
    const status =
      statusRaw && (EVOLUTION_ENTRY_STATUSES as readonly string[]).includes(statusRaw)
        ? (statusRaw as EvolutionEntryStatus)
        : undefined;
    const targetKind =
      targetKindRaw && (EVOLUTION_TARGET_KINDS as readonly string[]).includes(targetKindRaw)
        ? (targetKindRaw as EvolutionTargetKind)
        : undefined;
    if (statusRaw && !status) {
      throw new ApiError(400, "evolution_ledger_query", `无效的 status 过滤值：${statusRaw}`);
    }
    if (targetKindRaw && !targetKind) {
      throw new ApiError(400, "evolution_ledger_query", `无效的 targetKind 过滤值：${targetKindRaw}`);
    }
    return c.json(
      store.query({
        path: c.req.query("path"),
        ruleKey: c.req.query("ruleKey"),
        cluster: c.req.query("cluster"),
        model: c.req.query("model"),
        status,
        targetKind,
        q: c.req.query("q"),
        targetModel: c.req.query("targetModel"),
      }),
    );
  });

  app.get(`${base}/conflicts`, (c) => {
    const findings = store.conflicts({
      targetModel: c.req.query("targetModel"),
      path: c.req.query("path"),
    });
    return c.json({
      conflicts: findings,
      conflictCount: findings.length,
      highSeverityConflictCount: findings.filter((item) => item.severity === "high").length,
    });
  });

  app.get(`${base}/:id`, (c) => c.json(store.get(c.req.param("id"))));

  app.post(base, async (c) => {
    const result = store.record(await c.req.json());
    return c.json(result, result.created ? 201 : 200);
  });

  app.patch(`${base}/:id/outcome`, async (c) => {
    const entry = store.updateOutcome(c.req.param("id"), await c.req.json());
    return c.json({ entry });
  });

  app.post(`${base}/:id/validations`, async (c) => {
    const entry = store.recordModelValidation(c.req.param("id"), await c.req.json());
    return c.json({ entry });
  });

  app.post(`${base}/check-diff`, async (c) => {
    return c.json(store.checkDiff(await c.req.json()));
  });

  app.post(`${base}/sync-file`, async (c) => {
    const rawText = await c.req.text();
    const body = rawText.trim() ? JSON.parse(rawText) : {};
    return c.json(store.syncFile(body));
  });

  return store;
}
