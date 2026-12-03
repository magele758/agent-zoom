import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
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
import { ApiError } from "./logic.ts";
import { submitAuth } from "./workflow/http.ts";

export const DEFAULT_LEDGER_RELATIVE_PATH = "docs/harness/evolution-ledger.jsonl";
export const MAX_MODEL_VALIDATIONS = 500;

const ENTRY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;
const RULE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,119}$/;
const CLUSTER_RE = /^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff._:/ -]{1,119}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/i;
const ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export function isValidIsoTimestamp(raw: string): boolean {
  const m = ISO_8601_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) return false;
  if (m[8]) {
    const tzHour = Number(m[9]);
    const tzMin = Number(m[10]);
    if (tzHour > 23 || tzMin > 59) return false;
  }
  return Number.isFinite(Date.parse(raw));
}

const nullableShort = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v.length > 0 ? v : null))
    .nullable()
    .optional();

const isoTimestamp = (label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label} 不能为空`)
    .max(64)
    .refine((v) => isValidIsoTimestamp(v), `${label} 需为严格 ISO-8601 时间戳（含时区）`);

const nullableIsoTimestamp = (label: string) =>
  z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v.length > 0 ? v : null))
    .refine((v) => v === null || isValidIsoTimestamp(v), `${label} 需为严格 ISO-8601 时间戳（含时区）`)
    .nullable()
    .optional();

const failureCaseSchema = z.strictObject({
  title: z.string().trim().min(1, "故障用例标题不能为空").max(200),
  failureTrace: z.string().trim().min(1, "故障日志/复现证据不能为空").max(4000),
  reproCommand: nullableShort(500),
  exitCode: z.number().int().min(-255).max(65535).nullable().optional(),
  sourceRef: nullableShort(300),
});

const evalContextSchema = z.strictObject({
  model: z.string().trim().min(1, "评测模型名称不能为空").max(120),
  provider: nullableShort(80),
  benchmarkOrSuite: nullableShort(200),
  verifyCommand: nullableShort(500),
  commitSha: z
    .string()
    .trim()
    .regex(COMMIT_SHA_RE, "commitSha 需为 7-40 位十六进制 SHA")
    .nullable()
    .optional(),
  verifiedAt: nullableIsoTimestamp("evalContext.verifiedAt"),
});

const modelValidationInputSchema = z.strictObject({
  model: z.string().trim().min(1, "模型名称不能为空").max(120),
  status: z.enum(MODEL_VALIDATION_STATUSES),
  observedOutcome: z.string().trim().min(1, "实测变化不能为空").max(2000),
  verifyCommand: nullableShort(500),
  verifiedAt: nullableIsoTimestamp("verifiedAt"),
});

const storedModelValidationSchema = z.strictObject({
  model: z.string().trim().min(1).max(120),
  status: z.enum(MODEL_VALIDATION_STATUSES),
  observedOutcome: z.string().trim().min(1).max(2000),
  verifyCommand: nullableShort(500),
  verifiedAt: isoTimestamp("modelValidations.verifiedAt"),
});

export function normalizeHarnessPath(raw: string): string {
  if (!raw || !raw.trim() || /[\0\r\n]/.test(raw)) {
    throw new ApiError(400, "evolution_invalid_path", "目标路径不能为空或包含非法字符。");
  }
  const slashed = raw.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-zA-Z]:\//.test(slashed) || isAbsolute(raw)) {
    throw new ApiError(400, "evolution_invalid_path", `目标路径必须为仓库相对路径：${raw}`);
  }
  const stripped = slashed.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (!stripped || !stripped.trim()) {
    throw new ApiError(400, "evolution_invalid_path", `无效的目标路径：${raw}`);
  }
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new ApiError(400, "evolution_invalid_path", `目标路径不能包含目录穿越段：${raw}`);
  }
  return stripped;
}

const targetPathSchema = z
  .string()
  .min(1)
  .max(260)
  .transform((value, ctx) => {
    try {
      return normalizeHarnessPath(value);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "无效的目标路径",
      });
      return z.NEVER;
    }
  });

const baseEntrySchemaFields = {
  id: z.string().trim().regex(ENTRY_ID_RE, "条目 ID 需为 2-80 位字母数字及 ._-").optional(),
  targetKind: z.enum(EVOLUTION_TARGET_KINDS),
  targetPaths: z
    .array(targetPathSchema)
    .min(1, "至少需要一个 targetPaths 仓库相对路径")
    .max(24)
    .transform((paths) => [...new Set(paths)]),
  ruleKey: z
    .string()
    .trim()
    .regex(RULE_KEY_RE, "ruleKey 需为 2-120 位规范标识符")
    .nullable()
    .optional(),
  problemCluster: z.string().trim().regex(CLUSTER_RE, "problemCluster 不能为空且长度不超过 120"),
  problemDescription: z.string().trim().min(1, "问题描述（problemDescription）不能为空").max(2000),
  rationale: z.string().trim().min(1, "修改动机（rationale）不能为空").max(2000),
  predictedOutcome: z.string().trim().min(1, "预期结果（predictedOutcome）不能为空").max(2000),
  observedOutcome: nullableShort(2000),
  failureCase: failureCaseSchema,
  evalContext: evalContextSchema,
  status: z.enum(EVOLUTION_ENTRY_STATUSES).optional(),
  supersedes: z
    .array(z.string().trim().regex(ENTRY_ID_RE, "supersedes 中包含无效条目 ID"))
    .max(20)
    .optional()
    .transform((items) => (items ? [...new Set(items)] : [])),
  modelValidations: z.array(storedModelValidationSchema).max(MAX_MODEL_VALIDATIONS).optional(),
  author: z.string().trim().min(1).max(120).optional(),
  createdAt: nullableIsoTimestamp("createdAt"),
  updatedAt: nullableIsoTimestamp("updatedAt"),
};

const recordEntrySchema = z.strictObject({
  ...baseEntrySchemaFields,
  keepSupersededActive: z.boolean().optional(),
});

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

const checkDiffSchema = z.strictObject({
  changedPaths: z.array(z.string().min(1).max(260)).max(500),
  requiredEntryIds: z.array(z.string().trim().regex(ENTRY_ID_RE)).max(100).optional(),
  includeTests: z.boolean().optional(),
});

const syncFileSchema = z.strictObject({
  direction: z.enum(["import", "export", "both"]).default("both"),
});

const storedEntrySchema = z.strictObject({
  ...baseEntrySchemaFields,
  id: z.string().trim().regex(ENTRY_ID_RE),
  status: z.enum(EVOLUTION_ENTRY_STATUSES),
  createdAt: isoTimestamp("createdAt"),
  updatedAt: isoTimestamp("updatedAt"),
});

function generateEntryId(): string {
  return `evl_${randomBytes(6).toString("hex")}`;
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase().replace(/\s+/g, " ");
}

function isTestFilePath(normalizedPath: string): boolean {
  return /(?:^|\/)(?:__tests__\/.*\.(?:[cm]?[jt]sx?|py|sh|go|rs)|.*\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|sh|go|rs))$/i.test(
    normalizedPath,
  );
}

/**
 * Returns true if a repo-relative path belongs to governed Skill / Harness / Agent Rules surfaces.
 */
export function isGovernedHarnessPath(rawPath: string, options: { includeTests?: boolean } = {}): boolean {
  let normalized: string;
  try {
    normalized = normalizeHarnessPath(rawPath);
  } catch {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (lower === DEFAULT_LEDGER_RELATIVE_PATH || lower === "docs/harness/evolution_ledger.md") {
    return false;
  }
  if (!options.includeTests && isTestFilePath(normalized)) {
    return false;
  }
  if (
    lower === "agents.md" ||
    lower.endsWith("/agents.md") ||
    lower === "claude.md" ||
    lower.endsWith("/claude.md") ||
    lower === "skill.md" ||
    lower.endsWith("/skill.md")
  ) {
    return true;
  }
  return (
    lower.startsWith("scripts/") ||
    lower.startsWith("skills/") ||
    lower.startsWith(".cursor/skills/") ||
    lower.startsWith(".claude/skills/") ||
    lower.startsWith(".agents/skills/") ||
    lower.startsWith("hooks/")
  );
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizeHarnessPath(a);
  const nb = normalizeHarnessPath(b);
  return na === nb || na.startsWith(nb + "/") || nb.startsWith(na + "/");
}

function pathCovers(entryTargetPath: string, changedPath: string): boolean {
  const target = normalizeHarnessPath(entryTargetPath);
  const changed = normalizeHarnessPath(changedPath);
  return target === changed || changed.startsWith(target + "/");
}

function buildSupersedesClosure(entriesById: Map<string, EvolutionLedgerEntry>): Map<string, Set<string>> {
  const closure = new Map<string, Set<string>>();
  for (const id of entriesById.keys()) {
    const visited = new Set<string>();
    const stack = [...(entriesById.get(id)?.supersedes ?? [])];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const next = entriesById.get(curr);
      if (next) {
        for (const dep of next.supersedes) {
          if (!visited.has(dep)) stack.push(dep);
        }
      }
    }
    closure.set(id, visited);
  }
  return closure;
}

function hasSupersedesLink(closure: Map<string, Set<string>>, a: string, b: string): boolean {
  return Boolean(closure.get(a)?.has(b) || closure.get(b)?.has(a));
}

function compareTimestamps(a: string, b: string): number {
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (Number.isFinite(pa) && Number.isFinite(pb)) {
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function latestValidationByModel(entry: Pick<EvolutionLedgerEntry, "modelValidations">): Map<string, ModelValidationRecord> {
  const latest = new Map<string, ModelValidationRecord>();
  for (const rec of entry.modelValidations) {
    const key = normalizeModelKey(rec.model);
    const prev = latest.get(key);
    if (!prev || compareTimestamps(rec.verifiedAt, prev.verifiedAt) >= 0) {
      latest.set(key, rec);
    }
  }
  return latest;
}

function hasLatestValidationFailure(entry: Pick<EvolutionLedgerEntry, "modelValidations">): boolean {
  for (const rec of latestValidationByModel(entry).values()) {
    if (rec.status !== "pass") return true;
  }
  return false;
}

/**
 * Deterministically analyzes SIM ledger entries for rule conflicts, unlinked overlapping edits,
 * unverified outcomes, broken supersession links, and cross-model drift.
 */
export function analyzeEvolutionConflicts(
  entries: readonly EvolutionLedgerEntry[],
  options: { targetModel?: string; path?: string } = {},
): EvolutionConflictFinding[] {
  const findings: EvolutionConflictFinding[] = [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const closure = buildSupersedesClosure(byId);
  const filterPath = options.path?.trim() ? normalizeHarnessPath(options.path) : null;
  const targetModel = options.targetModel?.trim() || null;
  const targetModelKey = targetModel ? normalizeModelKey(targetModel) : null;

  const matchesFilterPath = (entry: EvolutionLedgerEntry) =>
    !filterPath || entry.targetPaths.some((p) => pathsOverlap(p, filterPath));

  // 1. Broken supersedes references & cycles
  for (const entry of entries) {
    if (!matchesFilterPath(entry)) continue;
    const missing = entry.supersedes.filter((dep) => !byId.has(dep));
    if (missing.length > 0) {
      findings.push({
        kind: "broken_supersedes_ref",
        severity: "high",
        entryIds: [entry.id, ...missing],
        paths: [...entry.targetPaths],
        ruleKey: entry.ruleKey,
        problemCluster: entry.problemCluster,
        targetModel: null,
        message: `条目 ${entry.id} 引用了不存在的 supersedes 历史条目：${missing.join(", ")}`,
        recommendation: "修正 supersedes 字段为已存在的条目 ID，或导入缺失的历史账本记录。",
      });
    }
    if (closure.get(entry.id)?.has(entry.id)) {
      findings.push({
        kind: "broken_supersedes_ref",
        severity: "high",
        entryIds: [entry.id],
        paths: [...entry.targetPaths],
        ruleKey: entry.ruleKey,
        problemCluster: entry.problemCluster,
        targetModel: null,
        message: `条目 ${entry.id} 的 supersedes 链存在环路引用。`,
        recommendation: "保持 supersedes 为严格有向无环图（新条目指向旧条目）。",
      });
    }
  }

  const activeEntries = entries.filter((e) => e.status === "active" && matchesFilterPath(e));
  const liveEntries = entries.filter(
    (e) => (e.status === "active" || e.status === "needs_revalidation") && matchesFilterPath(e),
  );

  // 2. Rule key conflicts among live (active / needs_revalidation) entries sharing the same ruleKey
  const byRuleKey = new Map<string, EvolutionLedgerEntry[]>();
  for (const entry of liveEntries) {
    if (!entry.ruleKey) continue;
    const key = normalizeKey(entry.ruleKey);
    const list = byRuleKey.get(key) ?? [];
    list.push(entry);
    byRuleKey.set(key, list);
  }
  const reportedPairs = new Set<string>();
  for (const group of byRuleKey.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        reportedPairs.add([group[i].id, group[j].id].sort().join("::"));
      }
    }
    const paths = [...new Set(group.flatMap((e) => e.targetPaths))];
    findings.push({
      kind: "rule_key_conflict",
      severity: "high",
      entryIds: group.map((e) => e.id),
      paths,
      ruleKey: group[0].ruleKey,
      problemCluster: group[0].problemCluster,
      targetModel: null,
      message: `规则 ${group[0].ruleKey} 存在 ${group.length} 条同时生效的演化条目：${group.map((e) => e.id).join(", ")}`,
      recommendation: "核对这些规则是否存在互相覆盖或矛盾，确保被替代条目状态已转为 superseded/reverted。",
    });
  }

  // 3. Overlapping harness path edits on same problem cluster or different models without supersedes
  for (let i = 0; i < activeEntries.length; i += 1) {
    for (let j = i + 1; j < activeEntries.length; j += 1) {
      const left = activeEntries[i];
      const right = activeEntries[j];
      const pairKey = [left.id, right.id].sort().join("::");
      if (reportedPairs.has(pairKey)) continue;
      if (hasSupersedesLink(closure, left.id, right.id)) continue;

      const overlappingPaths = left.targetPaths.filter((lp) =>
        right.targetPaths.some((rp) => pathsOverlap(lp, rp)),
      );
      if (overlappingPaths.length === 0) continue;

      const sameCluster = normalizeKey(left.problemCluster) === normalizeKey(right.problemCluster);
      const diffModels = normalizeModelKey(left.evalContext.model) !== normalizeModelKey(right.evalContext.model);
      if (!sameCluster && !diffModels) continue;

      const reason = sameCluster
        ? `同一故障聚簇「${left.problemCluster}」`
        : `不同基座模型（${left.evalContext.model} vs ${right.evalContext.model}）`;
      findings.push({
        kind: "overlapping_path_unlinked",
        severity: "medium",
        entryIds: [left.id, right.id],
        paths: [...new Set(overlappingPaths)],
        ruleKey: left.ruleKey ?? right.ruleKey,
        problemCluster: sameCluster ? left.problemCluster : `${left.problemCluster} | ${right.problemCluster}`,
        targetModel: null,
        message: `路径 ${overlappingPaths.join(", ")} 上存在未关联 supersedes 的两条 active 规则（${left.id}、${right.id}），涉及${reason}。`,
        recommendation: "变更前先检查两条规则的前提假设是否冲突；如后者替代前者，请补录 supersedes 关联。",
      });
    }
  }

  // 4. Missing observed outcome on active entries
  for (const entry of activeEntries) {
    if (!entry.observedOutcome || !entry.observedOutcome.trim()) {
      findings.push({
        kind: "missing_observed_outcome",
        severity: "medium",
        entryIds: [entry.id],
        paths: [...entry.targetPaths],
        ruleKey: entry.ruleKey,
        problemCluster: entry.problemCluster,
        targetModel: null,
        message: `条目 ${entry.id}（${entry.problemCluster}）尚未填写实测变化（observedOutcome），仅停留在预期假设阶段。`,
        recommendation: `跑通验证命令后执行 outcome 补录实测结果（verify: ${entry.evalContext.verifyCommand ?? "请补充验收命令"}）。`,
      });
    }
  }

  // 5. Cross-model drift & needs_revalidation checks
  for (const entry of liveEntries) {
    const latestMap = latestValidationByModel(entry);
    if (targetModel && targetModelKey) {
      const latestForTarget = latestMap.get(targetModelKey);
      if (latestForTarget) {
        if (latestForTarget.status !== "pass") {
          findings.push({
            kind: "cross_model_drift",
            severity: "high",
            entryIds: [entry.id],
            paths: [...entry.targetPaths],
            ruleKey: entry.ruleKey,
            problemCluster: entry.problemCluster,
            targetModel,
            message: `条目 ${entry.id}（${entry.problemCluster}）在目标模型 ${targetModel} 上的最新复验状态为 ${latestForTarget.status}：${latestForTarget.observedOutcome}`,
            recommendation: `基于原故障用例「${entry.failureCase.title}」在 ${targetModel} 上复现并演化替代规则（supersedes: [${entry.id}]）。`,
          });
        }
      } else if (normalizeModelKey(entry.evalContext.model) !== targetModelKey || entry.status === "needs_revalidation") {
        findings.push({
          kind: "cross_model_drift",
          severity: "high",
          entryIds: [entry.id],
          paths: [...entry.targetPaths],
          ruleKey: entry.ruleKey,
          problemCluster: entry.problemCluster,
          targetModel,
          message:
            entry.status === "needs_revalidation"
              ? `条目 ${entry.id}（${entry.problemCluster}）处于 needs_revalidation 状态，尚未在目标模型 ${targetModel} 上通过复验。`
              : `条目 ${entry.id}（${entry.problemCluster}）仅在模型 ${entry.evalContext.model} 上验证过，尚未在目标模型 ${targetModel} 上复验。`,
          recommendation: `切到 ${targetModel} 后，先重跑该条目的故障用例「${entry.failureCase.title}」并提交 model validation 记录。`,
        });
      }
    } else if (entry.status === "needs_revalidation" || hasLatestValidationFailure(entry)) {
      const failingModels = [...latestMap.values()]
        .filter((v) => v.status !== "pass")
        .map((v) => `${v.model}(${v.status})`);
      findings.push({
        kind: "cross_model_drift",
        severity: "high",
        entryIds: [entry.id],
        paths: [...entry.targetPaths],
        ruleKey: entry.ruleKey,
        problemCluster: entry.problemCluster,
        targetModel: null,
        message: `条目 ${entry.id}（${entry.problemCluster}）存在未解决的跨模型退化/复验告警${failingModels.length ? `（退化模型：${failingModels.join(", ")}）` : ""}。`,
        recommendation: `复验故障用例「${entry.failureCase.title}」，修复后补录 pass 复验或使用新条目 supersedes。`,
      });
    }
  }

  return findings;
}

/**
 * Checks whether changed governed Skill/Harness paths in a diff are backed by SIM ledger entries.
 */
export function checkGovernedDiffCoverage(
  rawChangedPaths: readonly string[],
  entries: readonly EvolutionLedgerEntry[],
  options: { requiredEntryIds?: readonly string[]; includeTests?: boolean } = {},
): EvolutionDiffCheckResult {
  const normalizedAll: string[] = [];
  for (const raw of rawChangedPaths) {
    if (!raw || !raw.trim()) continue;
    normalizedAll.push(normalizeHarnessPath(raw));
  }
  const uniquePaths = [...new Set(normalizedAll)];
  const governedPaths: string[] = [];
  const ignoredPaths: string[] = [];

  for (const p of uniquePaths) {
    if (isGovernedHarnessPath(p, { includeTests: options.includeTests })) {
      governedPaths.push(p);
    } else {
      ignoredPaths.push(p);
    }
  }

  const requiredSet = options.requiredEntryIds ? new Set(options.requiredEntryIds) : null;
  const eligibleEntries = entries.filter((entry) => {
    if (entry.status !== "active" || hasLatestValidationFailure(entry)) return false;
    if (requiredSet) return requiredSet.has(entry.id);
    return true;
  });

  const coveredBy: Record<string, string[]> = {};
  const uncoveredPaths: string[] = [];

  for (const path of governedPaths) {
    const matches = eligibleEntries
      .filter((entry) => entry.targetPaths.some((tp) => pathCovers(tp, path)))
      .map((entry) => entry.id);
    if (matches.length > 0) {
      coveredBy[path] = matches;
    } else {
      uncoveredPaths.push(path);
    }
  }

  const ok = uncoveredPaths.length === 0;
  const message =
    governedPaths.length === 0
      ? "本次变更未涉及受治理的 Skill / Harness / AGENTS 规则文件。"
      : ok
        ? `已校验 ${governedPaths.length} 个受治理 Skill/Harness 文件，均已关联 SIM 演化原因账本条目。`
        : `有 ${uncoveredPaths.length} 个受治理文件缺少 SIM 演化原因账本记录：${uncoveredPaths.join(", ")}`;

  return {
    ok,
    governedPaths,
    ignoredPaths,
    uncoveredPaths,
    coveredBy,
    requiredNewEntryMode: Boolean(requiredSet),
    message,
  };
}

export function summarizeLedger(
  entries: readonly EvolutionLedgerEntry[],
  conflicts: readonly EvolutionConflictFinding[],
): EvolutionLedgerSummary {
  const byStatus: Record<EvolutionEntryStatus, number> = {
    active: 0,
    superseded: 0,
    reverted: 0,
    needs_revalidation: 0,
  };
  const byTargetKind: Record<EvolutionTargetKind, number> = {
    skill: 0,
    harness_script: 0,
    agents_rule: 0,
    hook: 0,
    prompt: 0,
    workflow: 0,
  };
  const models = new Set<string>();
  const clusters = new Set<string>();

  for (const entry of entries) {
    byStatus[entry.status] += 1;
    byTargetKind[entry.targetKind] += 1;
    models.add(entry.evalContext.model);
    for (const v of entry.modelValidations) models.add(v.model);
    clusters.add(entry.problemCluster);
  }

  return {
    total: entries.length,
    byStatus,
    byTargetKind,
    models: [...models].sort(),
    clusters: [...clusters].sort(),
    conflictCount: conflicts.length,
    highSeverityConflictCount: conflicts.filter((c) => c.severity === "high").length,
  };
}

function normalizeEntryObject(parsed: z.output<typeof storedEntrySchema>): EvolutionLedgerEntry {
  const failureCase: EvolutionFailureCase = {
    title: parsed.failureCase.title,
    failureTrace: parsed.failureCase.failureTrace,
    reproCommand: parsed.failureCase.reproCommand ?? null,
    exitCode: parsed.failureCase.exitCode ?? null,
    sourceRef: parsed.failureCase.sourceRef ?? null,
  };
  const evalContext: EvolutionEvalContext = {
    model: parsed.evalContext.model,
    provider: parsed.evalContext.provider ?? null,
    benchmarkOrSuite: parsed.evalContext.benchmarkOrSuite ?? null,
    verifyCommand: parsed.evalContext.verifyCommand ?? null,
    commitSha: parsed.evalContext.commitSha ?? null,
    verifiedAt: parsed.evalContext.verifiedAt ?? null,
  };
  const modelValidations: ModelValidationRecord[] = (parsed.modelValidations ?? []).map((v) => ({
    model: v.model,
    status: v.status,
    observedOutcome: v.observedOutcome,
    verifyCommand: v.verifyCommand ?? null,
    verifiedAt: v.verifiedAt,
  }));
  return {
    id: parsed.id,
    targetKind: parsed.targetKind,
    targetPaths: parsed.targetPaths,
    ruleKey: parsed.ruleKey ?? null,
    problemCluster: parsed.problemCluster,
    problemDescription: parsed.problemDescription,
    rationale: parsed.rationale,
    predictedOutcome: parsed.predictedOutcome,
    observedOutcome: parsed.observedOutcome ?? null,
    failureCase,
    evalContext,
    status: parsed.status,
    supersedes: parsed.supersedes,
    modelValidations,
    author: parsed.author ?? "agent",
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
  };
}

export function parseLedgerJsonl(raw: string): EvolutionLedgerEntry[] {
  const entries: EvolutionLedgerEntry[] = [];
  const seenIds = new Set<string>();
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      throw new ApiError(
        422,
        "evolution_ledger_corrupt",
        `账本文件第 ${i + 1} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const parsed = storedEntrySchema.safeParse(decoded);
    if (!parsed.success) {
      throw new ApiError(
        422,
        "evolution_ledger_corrupt",
        `账本文件第 ${i + 1} 行结构无效：${parsed.error.issues[0]?.message ?? "schema error"}`,
      );
    }
    if (seenIds.has(parsed.data.id)) {
      throw new ApiError(422, "evolution_ledger_corrupt", `账本文件第 ${i + 1} 行存在重复条目 ID：${parsed.data.id}`);
    }
    const entry = normalizeEntryObject(parsed.data);
    if (entry.supersedes.includes(entry.id)) {
      throw new ApiError(422, "evolution_ledger_corrupt", `账本文件第 ${i + 1} 行条目 ${entry.id} 不能 supersedes 自身。`);
    }
    if (entry.status === "active" && hasLatestValidationFailure(entry)) {
      throw new ApiError(
        422,
        "evolution_ledger_corrupt",
        `账本文件第 ${i + 1} 行条目 ${entry.id} 包含未解决的 fail/degraded 复验，不能标记为 active。`,
      );
    }
    seenIds.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

export function serializeLedgerJsonl(entries: readonly EvolutionLedgerEntry[]): string {
  if (entries.length === 0) return "";
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

export function loadLedgerFile(filePath: string): EvolutionLedgerEntry[] {
  if (!existsSync(filePath)) return [];
  return parseLedgerJsonl(readFileSync(filePath, "utf8"));
}

function writeTempLedgerFile(filePath: string, entries: readonly EvolutionLedgerEntry[]): string {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, serializeLedgerJsonl(entries), "utf8");
    return tmpPath;
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export function saveLedgerFile(filePath: string, entries: readonly EvolutionLedgerEntry[]): void {
  const tmpPath = writeTempLedgerFile(filePath, entries);
  try {
    renameSync(tmpPath, filePath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function withLedgerFileLock<T>(filePath: string, fn: () => T): T {
  mkdirSync(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, "wx");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "EEXIST") {
      throw new ApiError(409, "evolution_sync_conflict", "账本文件正在被其他同步进程占用，请稍后重试。");
    }
    throw error;
  }
  try {
    return fn();
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } finally {
      rmSync(lockPath, { force: true });
    }
  }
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

function sameCorePayload(
  existing: EvolutionLedgerEntry,
  next: EvolutionLedgerEntry,
  options: { explicitVerifiedAt?: boolean; includeCreatedAt?: boolean } = {},
): boolean {
  const sorted = (arr: readonly string[]) => JSON.stringify([...arr].sort());
  return (
    existing.targetKind === next.targetKind &&
    sorted(existing.targetPaths) === sorted(next.targetPaths) &&
    existing.ruleKey === next.ruleKey &&
    existing.problemCluster === next.problemCluster &&
    existing.problemDescription === next.problemDescription &&
    existing.rationale === next.rationale &&
    existing.predictedOutcome === next.predictedOutcome &&
    existing.observedOutcome === next.observedOutcome &&
    JSON.stringify(existing.failureCase) === JSON.stringify(next.failureCase) &&
    existing.evalContext.model === next.evalContext.model &&
    (existing.evalContext.provider ?? null) === (next.evalContext.provider ?? null) &&
    (existing.evalContext.benchmarkOrSuite ?? null) === (next.evalContext.benchmarkOrSuite ?? null) &&
    (existing.evalContext.verifyCommand ?? null) === (next.evalContext.verifyCommand ?? null) &&
    (existing.evalContext.commitSha ?? null) === (next.evalContext.commitSha ?? null) &&
    (!options.explicitVerifiedAt || (existing.evalContext.verifiedAt ?? null) === (next.evalContext.verifiedAt ?? null)) &&
    (!options.includeCreatedAt || existing.createdAt === next.createdAt) &&
    existing.status === next.status &&
    existing.author === next.author &&
    JSON.stringify(existing.modelValidations) === JSON.stringify(next.modelValidations) &&
    sorted(existing.supersedes) === sorted(next.supersedes)
  );
}

function readLedgerSnapshot(filePath: string): { hash: string | null; entries: EvolutionLedgerEntry[] } {
  if (!existsSync(filePath)) return { hash: null, entries: [] };
  const raw = readFileSync(filePath);
  const hash = createHash("sha256").update(raw).digest("hex");
  const entries = parseLedgerJsonl(raw.toString("utf8"));
  return { hash, entries };
}

function fileContentHash(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export interface EvolutionLedgerStoreOptions {
  ledgerFilePath?: string;
  now?: () => string;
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

export class EvolutionLedgerStore {
  private readonly ledgerFilePath: string;
  private readonly now: () => string;

  constructor(private readonly db: DatabaseSync, options: EvolutionLedgerStoreOptions = {}) {
    this.ledgerFilePath = resolve(options.ledgerFilePath ?? DEFAULT_LEDGER_RELATIVE_PATH);
    this.now = options.now ?? (() => new Date().toISOString());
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
      this.db.exec("ROLLBACK");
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
    const parsed = recordEntrySchema.safeParse(rawInput);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new ApiError(400, "evolution_ledger_input", first?.message ?? "演化账本条目格式不合法。");
    }
    const data = parsed.data;
    const now = this.now();
    const id = data.id ?? generateEntryId();

    if (data.supersedes.includes(id)) {
      throw new ApiError(400, "evolution_ledger_cycle", `条目 ${id} 不能 supersedes 自身。`);
    }

    const normalizedValidations: ModelValidationRecord[] = (data.modelValidations ?? []).map((v) => ({
      model: v.model,
      status: v.status,
      observedOutcome: v.observedOutcome,
      verifyCommand: v.verifyCommand ?? null,
      verifiedAt: v.verifiedAt,
    }));
    const hasFailingValidation = hasLatestValidationFailure({ modelValidations: normalizedValidations });
    if (hasFailingValidation && data.status === "active") {
      throw new ApiError(
        400,
        "evolution_status_invariant",
        "条目包含未解决的 fail/degraded 跨模型复验记录，不能以 active 状态入库（请使用 needs_revalidation 或补录 pass）。",
      );
    }
    const resolvedStatus: EvolutionEntryStatus =
      data.status ?? (hasFailingValidation ? "needs_revalidation" : "active");

    const entry: EvolutionLedgerEntry = {
      id,
      targetKind: data.targetKind,
      targetPaths: data.targetPaths,
      ruleKey: data.ruleKey ?? null,
      problemCluster: data.problemCluster,
      problemDescription: data.problemDescription,
      rationale: data.rationale,
      predictedOutcome: data.predictedOutcome,
      observedOutcome: data.observedOutcome ?? null,
      failureCase: {
        title: data.failureCase.title,
        failureTrace: data.failureCase.failureTrace,
        reproCommand: data.failureCase.reproCommand ?? null,
        exitCode: data.failureCase.exitCode ?? null,
        sourceRef: data.failureCase.sourceRef ?? null,
      },
      evalContext: {
        model: data.evalContext.model,
        provider: data.evalContext.provider ?? null,
        benchmarkOrSuite: data.evalContext.benchmarkOrSuite ?? null,
        verifyCommand: data.evalContext.verifyCommand ?? null,
        commitSha: data.evalContext.commitSha ?? null,
        verifiedAt: data.evalContext.verifiedAt ?? (data.observedOutcome ? now : null),
      },
      status: resolvedStatus,
      supersedes: data.supersedes,
      modelValidations: normalizedValidations,
      author: data.author ?? "agent",
      createdAt: data.createdAt ?? now,
      updatedAt: data.updatedAt ?? now,
    };

    const explicitVerifiedAt = data.evalContext.verifiedAt !== undefined && data.evalContext.verifiedAt !== null;

    return this.atomic(() => {
      const existing = this.findRaw(id);
      if (existing) {
        if (sameCorePayload(existing, entry, { explicitVerifiedAt })) {
          return { entry: existing, created: false };
        }
        throw new ApiError(409, "evolution_ledger_conflict", `条目 ID ${id} 已存在且内容不同。`);
      }

      if (entry.supersedes.length > 0) {
        const all = this.allEntries();
        const byId = new Map(all.map((e) => [e.id, e]));
        for (const depId of entry.supersedes) {
          if (!byId.has(depId)) {
            throw new ApiError(404, "evolution_supersedes_missing", `supersedes 引用的条目不存在：${depId}`);
          }
        }
        // Check cycle safety with hypothetical insertion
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
      if (!data.keepSupersededActive && isLiveEntry && entry.supersedes.length > 0) {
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
      const nextEvalContext: EvolutionEvalContext = {
        ...current.evalContext,
        commitSha: data.commitSha !== undefined ? data.commitSha : current.evalContext.commitSha ?? null,
        verifiedAt: data.verifiedAt ?? now,
      };
      const nextStatus: EvolutionEntryStatus = data.status ?? current.status;
      if (nextStatus === "active" && hasLatestValidationFailure(current)) {
        throw new ApiError(
          409,
          "evolution_validation_unresolved",
          `条目 ${id} 仍存在未解决的 fail/degraded 跨模型复验，无法直接置回 active（请先补录 pass 复验）。`,
        );
      }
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
    const { direction } = parsed.data;
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let exported = 0;
    let totalInStore = 0;

    withLedgerFileLock(this.ledgerFilePath, () => {
      let stagedTmpPath: string | null = null;
      let initialHash: string | null = null;
      try {
        this.atomic(() => {
          const snapshot = readLedgerSnapshot(this.ledgerFilePath);
          initialHash = snapshot.hash;
          const fileEntries = snapshot.entries;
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
            if (fileContentHash(this.ledgerFilePath) !== initialHash) {
              throw new ApiError(
                409,
                "evolution_sync_conflict",
                "同步写入前检测到账本 JSONL 文件在外部被并发修改，已回滚本次同步以防覆盖。",
              );
            }
            const ordered = [...all].sort(
              (a, b) => compareTimestamps(a.createdAt, b.createdAt) || a.id.localeCompare(b.id),
            );
            // Stage temp file BEFORE commit so write errors roll back DB without publishing uncommitted state.
            stagedTmpPath = writeTempLedgerFile(this.ledgerFilePath, ordered);
            exported = ordered.length;
          }
        });

        // Publish staged file atomically ONLY after DB transaction commits cleanly.
        if (stagedTmpPath) {
          if (fileContentHash(this.ledgerFilePath) !== initialHash) {
            throw new ApiError(
              409,
              "evolution_sync_conflict",
              "提交后检测到账本 JSONL 文件被外部修改，已中止覆盖写入。",
            );
          }
          renameSync(stagedTmpPath, this.ledgerFilePath);
          stagedTmpPath = null;
        }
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
