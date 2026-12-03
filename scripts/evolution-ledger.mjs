#!/usr/bin/env node
/**
 * Local Skill / Harness Evolution Reason Ledger CLI (Google SIM 4-Tuple).
 *
 * Tracks every evolution of `scripts/`, `skills/`, `hooks/`, and `AGENTS.md` with:
 *   1. Problem description & cluster
 *   2. Modification rationale & underlying assumption
 *   3. Predicted outcome
 *   4. Observed outcome (measured delta)
 *   + Concrete triggering failureCase & model evalContext
 *
 * Prevents silent cross-model drift and conflicting rules across model switches.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, parse as parsePath, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_LEDGER_RELATIVE_PATH = "docs/harness/evolution-ledger.jsonl";
export const MAX_MODEL_VALIDATIONS = 500;
export const TARGET_KINDS = ["skill", "harness_script", "agents_rule", "hook", "prompt", "workflow"];
export const ENTRY_STATUSES = ["active", "superseded", "reverted", "needs_revalidation"];
export const VALIDATION_STATUSES = ["pass", "fail", "degraded"];

const ENTRY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;
const RULE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,119}$/;
const CLUSTER_RE = /^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff._:/ -]{1,119}$/;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/i;
const ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const MIN_LEDGER_TIMESTAMP_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_LEDGER_TIMESTAMP_MS = Date.parse("9999-12-31T23:59:59.999Z");

export function nextMonotonicTimestamp(prevUpdatedAt, candidateNow) {
  const prevMs = Date.parse(prevUpdatedAt);
  const nowMs = Date.parse(candidateNow);
  if (Number.isFinite(prevMs) && (!Number.isFinite(nowMs) || nowMs <= prevMs)) {
    const bumpedMs = prevMs + 1;
    if (bumpedMs > MAX_LEDGER_TIMESTAMP_MS) {
      throw new Error(`时间戳已达到受支持上限（${prevUpdatedAt}），无法继续单调递增 updatedAt`);
    }
    const bumpedIso = new Date(bumpedMs).toISOString();
    if (!isValidIsoTimestamp(bumpedIso)) {
      throw new Error(`单调递增后的时间戳超出受支持 ISO-8601 格式：${bumpedIso}`);
    }
    return bumpedIso;
  }
  if (!isValidIsoTimestamp(candidateNow)) {
    throw new Error(`无效的 ISO-8601 时间戳：${candidateNow}`);
  }
  return candidateNow;
}

function daysInGregorianMonth(year, month) {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month];
}

export function isValidIsoTimestamp(raw) {
  const m = ISO_8601_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const maxDay = daysInGregorianMonth(year, month);
  if (day < 1 || day > maxDay) return false;
  if (m[8]) {
    const tzHour = Number(m[9]);
    const tzMin = Number(m[10]);
    if (tzHour > 23 || tzMin > 59) return false;
  }
  const parsedMs = Date.parse(raw);
  return Number.isFinite(parsedMs) && parsedMs >= MIN_LEDGER_TIMESTAMP_MS && parsedMs <= MAX_LEDGER_TIMESTAMP_MS;
}

export const USAGE = `opc-os Skill / Harness 演化原因账本（Google SIM 四元组 CLI）

用法:
  node scripts/evolution-ledger.mjs <command> [options]

子命令:
  record      记录一条 Skill / Harness / AGENTS 规则演化四元组及触发故障用例
              必填: --target-kind, --path (可重复), --cluster, --problem, --rationale,
                    --predicted, --failure-title, --failure-trace, --model
              可选: --id, --rule-key, --observed, --repro, --exit-code, --source-ref,
                    --provider, --suite, --verify, --commit, --supersedes (可重复),
                    --keep-superseded-active, --author, --json-input <file|->
  outcome     为已有条目补录实测变化（SIM #4 observedOutcome）
              用法: outcome <id> --observed <实测变化> [--commit <sha>] [--status <status>]
  validate    记录换模型后的跨模型复验结果（fail/degraded 自动置 needs_revalidation）
              用法: validate <id> --model <model> --status <pass|fail|degraded> --observed <实测变化> [--verify <cmd>]
  query|list  修改规则/脚本前检索历史演化原因
              选项: [--path <p>] [--rule-key <k>] [--cluster <c>] [--model <m>] [--status <s>]
                    [--target-kind <k>] [--q <关键词>] [--target-model <model>]
  show        查看单条记录及其 supersedes / supersededBy 演化链
              用法: show <id>
  conflicts   检测并行规则冲突、未验证假设及跨模型漂移
              选项: [--target-model <model>] [--path <p>] [--strict] [--fail-on-medium]
              注: --strict 发现 high 级问题时返回退出码 2（适合作为门禁拦截）
  check-diff  校验 Git 变更中的受治理 Skill/Harness/AGENTS 文件是否同步登记了账本条目
              选项: [--staged | --base <ref> | --paths <p1,p2>] [--allow-existing] [--include-tests] [--strict]
              注: --strict 发现未登记受治理变更时返回退出码 2
  help        显示本帮助

通用选项:
  --file <path>   指定账本 JSONL 文件路径（默认 <repo>/docs/harness/evolution-ledger.jsonl）
  --json          输出结构化 JSON`;

export function normalizeHarnessPath(raw) {
  if (typeof raw !== "string") throw new Error("目标路径必须为字符串");
  if (!raw || !raw.trim() || /[\0\r\n]/.test(raw)) throw new Error("目标路径不能为空或包含非法字符");
  const slashed = raw.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-zA-Z]:\//.test(slashed) || isAbsolute(raw)) {
    throw new Error(`目标路径必须为仓库相对路径：${raw}`);
  }
  const stripped = slashed.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (!stripped || !stripped.trim()) throw new Error(`无效的目标路径：${raw}`);
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`目标路径不能包含目录穿越段：${raw}`);
  }
  return stripped;
}

function normalizeKey(value) {
  return String(value).trim().toLowerCase();
}

function normalizeModelKey(model) {
  return String(model).trim().toLowerCase().replace(/\s+/g, " ");
}

function isTestFilePath(normalizedPath) {
  return /(?:^|\/)(?:__tests__\/.*\.(?:[cm]?[jt]sx?|py|sh|go|rs)|.*\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|sh|go|rs))$/i.test(
    normalizedPath,
  );
}

export function isGovernedHarnessPath(rawPath, options = {}) {
  let normalized;
  try {
    normalized = normalizeHarnessPath(rawPath);
  } catch {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (lower === DEFAULT_LEDGER_RELATIVE_PATH || lower === "docs/harness/evolution_ledger.md") {
    return false;
  }
  if (!options.includeTests && isTestFilePath(normalized)) return false;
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

export function pathsOverlap(a, b) {
  const na = normalizeHarnessPath(a);
  const nb = normalizeHarnessPath(b);
  return na === nb || na.startsWith(nb + "/") || nb.startsWith(na + "/");
}

function pathCovers(entryTargetPath, changedPath) {
  const target = normalizeHarnessPath(entryTargetPath);
  const changed = normalizeHarnessPath(changedPath);
  return target === changed || changed.startsWith(target + "/");
}

function optionalText(value, max, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`${label} 必须为字符串`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new Error(`${label} 长度不能超过 ${max}`);
  return trimmed;
}

function requiredText(value, max, label) {
  const out = optionalText(value, max, label);
  if (!out) throw new Error(`${label} 不能为空`);
  return out;
}

function optionalIsoTimestamp(value, label) {
  const out = optionalText(value, 64, label);
  if (out && !isValidIsoTimestamp(out)) throw new Error(`${label} 需为严格 ISO-8601 时间戳（含时区）`);
  return out;
}

function requiredIsoTimestamp(value, label) {
  const out = requiredText(value, 64, label);
  if (!isValidIsoTimestamp(out)) throw new Error(`${label} 需为严格 ISO-8601 时间戳（含时区）`);
  return out;
}

export function compareTimestamps(a, b) {
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (Number.isFinite(pa) && Number.isFinite(pb)) {
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

const ALLOWED_ENTRY_KEYS = new Set([
  "id",
  "targetKind",
  "targetPaths",
  "ruleKey",
  "problemCluster",
  "problemDescription",
  "rationale",
  "predictedOutcome",
  "observedOutcome",
  "failureCase",
  "evalContext",
  "status",
  "supersedes",
  "modelValidations",
  "author",
  "createdAt",
  "updatedAt",
]);
const ALLOWED_FAILURE_CASE_KEYS = new Set(["title", "failureTrace", "reproCommand", "exitCode", "sourceRef"]);
const ALLOWED_EVAL_CONTEXT_KEYS = new Set([
  "model",
  "provider",
  "benchmarkOrSuite",
  "verifyCommand",
  "commitSha",
  "verifiedAt",
]);
const ALLOWED_VALIDATION_KEYS = new Set(["model", "status", "observedOutcome", "verifyCommand", "verifiedAt"]);

function assertAllowedKeys(obj, allowed, label, extraAllowed = []) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key) && !extraAllowed.includes(key)) {
      throw new Error(`${label} 包含未定义字段：${key}`);
    }
  }
}

export function validateEntry(raw, { requireTimestamps = false, requireId = false } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("条目必须为 JSON 对象");
  }
  assertAllowedKeys(raw, ALLOWED_ENTRY_KEYS, "条目", requireTimestamps ? [] : ["keepSupersededActive"]);
  const now = new Date().toISOString();
  if (requireId && (raw.id === undefined || raw.id === null || (typeof raw.id === "string" && !raw.id.trim()))) {
    throw new Error("持久化账本条目缺少必填字段：id");
  }
  const id = raw.id !== undefined ? requiredText(raw.id, 80, "id") : `evl_${randomBytes(6).toString("hex")}`;
  if (!ENTRY_ID_RE.test(id)) throw new Error(`无效条目 ID：${id}`);

  const targetKind = requiredText(raw.targetKind, 40, "targetKind");
  if (!TARGET_KINDS.includes(targetKind)) {
    throw new Error(`targetKind 仅支持：${TARGET_KINDS.join(", ")}`);
  }

  if (!Array.isArray(raw.targetPaths) || raw.targetPaths.length === 0) {
    throw new Error("至少需要一个 targetPaths 仓库相对路径");
  }
  if (raw.targetPaths.length > 24) {
    throw new Error("targetPaths 最多允许 24 个路径");
  }
  const targetPaths = [
    ...new Set(
      raw.targetPaths.map((p) => {
        if (typeof p === "string" && p.length > 260) throw new Error("targetPaths 单条路径长度不能超过 260");
        return normalizeHarnessPath(p);
      }),
    ),
  ];

  let ruleKey = null;
  if (raw.ruleKey !== undefined && raw.ruleKey !== null) {
    if (typeof raw.ruleKey !== "string") throw new Error("ruleKey 必须为字符串");
    const trimmedRule = raw.ruleKey.trim();
    if (!trimmedRule || !RULE_KEY_RE.test(trimmedRule)) throw new Error(`无效的 ruleKey：${raw.ruleKey}`);
    ruleKey = trimmedRule;
  }

  const problemCluster = requiredText(raw.problemCluster, 120, "problemCluster");
  if (!CLUSTER_RE.test(problemCluster)) throw new Error(`无效的 problemCluster：${problemCluster}`);

  const problemDescription = requiredText(raw.problemDescription, 2000, "problemDescription");
  const rationale = requiredText(raw.rationale, 2000, "rationale");
  const predictedOutcome = requiredText(raw.predictedOutcome, 2000, "predictedOutcome");
  const observedOutcome = optionalText(raw.observedOutcome, 2000, "observedOutcome");

  if (!raw.failureCase || typeof raw.failureCase !== "object" || Array.isArray(raw.failureCase)) {
    throw new Error("failureCase（触发改动的具体故障用例）不能为空");
  }
  assertAllowedKeys(raw.failureCase, ALLOWED_FAILURE_CASE_KEYS, "failureCase");
  let exitCode = null;
  if (raw.failureCase.exitCode !== undefined && raw.failureCase.exitCode !== null) {
    if (typeof raw.failureCase.exitCode !== "number" || !Number.isInteger(raw.failureCase.exitCode)) {
      throw new Error("failureCase.exitCode 必须为整数");
    }
    if (raw.failureCase.exitCode < -255 || raw.failureCase.exitCode > 65535) {
      throw new Error("failureCase.exitCode 必须为整数");
    }
    exitCode = raw.failureCase.exitCode;
  }
  const failureCase = {
    title: requiredText(raw.failureCase.title, 200, "failureCase.title"),
    failureTrace: requiredText(raw.failureCase.failureTrace, 4000, "failureCase.failureTrace"),
    reproCommand: optionalText(raw.failureCase.reproCommand, 500, "failureCase.reproCommand"),
    exitCode,
    sourceRef: optionalText(raw.failureCase.sourceRef, 300, "failureCase.sourceRef"),
  };

  if (!raw.evalContext || typeof raw.evalContext !== "object" || Array.isArray(raw.evalContext)) {
    throw new Error("evalContext（评测模型与上下文）不能为空");
  }
  assertAllowedKeys(raw.evalContext, ALLOWED_EVAL_CONTEXT_KEYS, "evalContext");
  let commitSha = null;
  if (raw.evalContext.commitSha !== undefined && raw.evalContext.commitSha !== null) {
    if (typeof raw.evalContext.commitSha !== "string") throw new Error("evalContext.commitSha 必须为字符串");
    const trimmedCommit = raw.evalContext.commitSha.trim();
    if (!trimmedCommit || !COMMIT_SHA_RE.test(trimmedCommit)) {
      throw new Error("evalContext.commitSha 需为 7-40 位十六进制 SHA");
    }
    commitSha = trimmedCommit;
  }
  const parsedVerifiedAt = optionalIsoTimestamp(raw.evalContext.verifiedAt, "evalContext.verifiedAt");
  const evalContext = {
    model: requiredText(raw.evalContext.model, 120, "evalContext.model"),
    provider: optionalText(raw.evalContext.provider, 80, "evalContext.provider"),
    benchmarkOrSuite: optionalText(raw.evalContext.benchmarkOrSuite, 200, "evalContext.benchmarkOrSuite"),
    verifyCommand: optionalText(raw.evalContext.verifyCommand, 500, "evalContext.verifyCommand"),
    commitSha,
    verifiedAt: requireTimestamps ? parsedVerifiedAt : parsedVerifiedAt ?? (observedOutcome ? now : null),
  };

  const supersedesRaw = raw.supersedes ?? [];
  if (!Array.isArray(supersedesRaw)) throw new Error("supersedes 必须为数组");
  if (supersedesRaw.length > 20) throw new Error("supersedes 最多允许 20 个历史条目");
  const supersedes = [...new Set(supersedesRaw.map((item) => requiredText(item, 80, "supersedes item")))];
  for (const dep of supersedes) {
    if (!ENTRY_ID_RE.test(dep)) throw new Error(`supersedes 包含无效条目 ID：${dep}`);
    if (dep === id) throw new Error(`条目 ${id} 不能 supersedes 自身`);
  }

  const validationsRaw = raw.modelValidations ?? [];
  if (!Array.isArray(validationsRaw)) throw new Error("modelValidations 必须为数组");
  if (validationsRaw.length > MAX_MODEL_VALIDATIONS) {
    throw new Error(`modelValidations 最多允许 ${MAX_MODEL_VALIDATIONS} 条记录`);
  }
  const modelValidations = validationsRaw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`modelValidations[${idx}] 必须为对象`);
    }
    assertAllowedKeys(item, ALLOWED_VALIDATION_KEYS, `modelValidations[${idx}]`);
    const vStatus = requiredText(item.status, 20, `modelValidations[${idx}].status`);
    if (!VALIDATION_STATUSES.includes(vStatus)) {
      throw new Error(`modelValidations[${idx}].status 仅支持：${VALIDATION_STATUSES.join(", ")}`);
    }
    return {
      model: requiredText(item.model, 120, `modelValidations[${idx}].model`),
      status: vStatus,
      observedOutcome: requiredText(item.observedOutcome, 2000, `modelValidations[${idx}].observedOutcome`),
      verifyCommand: optionalText(item.verifyCommand, 500, `modelValidations[${idx}].verifyCommand`),
      verifiedAt: requiredIsoTimestamp(item.verifiedAt, `modelValidations[${idx}].verifiedAt`),
    };
  });

  const hasFailingValidation = hasLatestValidationFailure({ modelValidations });
  let status;
  if (raw.status !== undefined) {
    status = requiredText(raw.status, 40, "status");
    if (!ENTRY_STATUSES.includes(status)) {
      throw new Error(`status 仅支持：${ENTRY_STATUSES.join(", ")}`);
    }
    if (hasFailingValidation && status === "active") {
      throw new Error("条目包含未解决的 fail/degraded 跨模型复验记录，不能以 active 状态入库或落盘");
    }
  } else {
    status = hasFailingValidation ? "needs_revalidation" : "active";
  }

  const createdAt = requireTimestamps
    ? requiredIsoTimestamp(raw.createdAt, "createdAt")
    : optionalIsoTimestamp(raw.createdAt, "createdAt") ?? now;
  const updatedAt = requireTimestamps
    ? requiredIsoTimestamp(raw.updatedAt, "updatedAt")
    : optionalIsoTimestamp(raw.updatedAt, "updatedAt") ?? now;
  const author = raw.author === undefined ? "agent" : requiredText(raw.author, 120, "author");

  return {
    id,
    targetKind,
    targetPaths,
    ruleKey,
    problemCluster,
    problemDescription,
    rationale,
    predictedOutcome,
    observedOutcome,
    failureCase,
    evalContext,
    status,
    supersedes,
    modelValidations,
    author,
    createdAt,
    updatedAt,
  };
}

export function parseLedgerJsonl(raw) {
  const entries = [];
  const seen = new Set();
  const lines = String(raw).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`账本第 ${i + 1} 行 JSON 解析失败：${error.message}`);
    }
    const entry = validateEntry(parsed, { requireTimestamps: true, requireId: true });
    if (seen.has(entry.id)) throw new Error(`账本第 ${i + 1} 行存在重复条目 ID：${entry.id}`);
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

export function serializeLedgerJsonl(entries) {
  if (!entries.length) return "";
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

export function loadLedgerFile(filePath) {
  if (!existsSync(filePath)) return [];
  return parseLedgerJsonl(readFileSync(filePath, "utf8"));
}

export function fileContentHash(filePath) {
  if (!existsSync(filePath)) return null;
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function readLedgerSnapshot(filePath) {
  if (!existsSync(filePath)) return { exists: false, hash: null, rawBytes: null, entries: [] };
  const raw = readFileSync(filePath);
  const hash = createHash("sha256").update(raw).digest("hex");
  const entries = parseLedgerJsonl(raw.toString("utf8"));
  return { exists: true, hash, rawBytes: raw, entries };
}

export function writeTempLedgerFile(filePath, entries) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, serializeLedgerJsonl(entries), "utf8");
    return tmp;
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function saveLedgerFile(filePath, entries) {
  const tmp = writeTempLedgerFile(filePath, entries);
  try {
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function withLedgerFileLock(filePath, fn) {
  mkdirSync(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  let fd;
  try {
    fd = openSync(lockPath, "wx");
  } catch (error) {
    if (error && error.code === "EEXIST") {
      const lockErr = new Error("账本文件正在被其他进程写入或同步，请稍后重试。");
      lockErr.code = "LEDGER_LOCKED";
      throw lockErr;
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

export function buildSupersedesClosure(byId) {
  const closure = new Map();
  for (const id of byId.keys()) {
    const visited = new Set();
    const stack = [...(byId.get(id)?.supersedes ?? [])];
    while (stack.length) {
      const curr = stack.pop();
      if (visited.has(curr)) continue;
      visited.add(curr);
      const next = byId.get(curr);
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

function hasSupersedesLink(closure, a, b) {
  return Boolean(closure.get(a)?.has(b) || closure.get(b)?.has(a));
}

const VALIDATION_SEVERITY_RANK = { pass: 0, degraded: 1, fail: 2 };

function compareValidationTie(a, b) {
  const rankDiff = (VALIDATION_SEVERITY_RANK[a.status] ?? 0) - (VALIDATION_SEVERITY_RANK[b.status] ?? 0);
  if (rankDiff !== 0) return rankDiff;
  const ka = JSON.stringify([a.status, a.model, a.observedOutcome, a.verifyCommand ?? null]);
  const kb = JSON.stringify([b.status, b.model, b.observedOutcome, b.verifyCommand ?? null]);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

export function latestValidationByModel(entry) {
  const latest = new Map();
  for (const rec of entry.modelValidations) {
    const key = normalizeModelKey(rec.model);
    const prev = latest.get(key);
    if (!prev) {
      latest.set(key, rec);
      continue;
    }
    const cmp = compareTimestamps(rec.verifiedAt, prev.verifiedAt);
    if (cmp > 0 || (cmp === 0 && compareValidationTie(rec, prev) > 0)) {
      latest.set(key, rec);
    }
  }
  return latest;
}

export function hasLatestValidationFailure(entry) {
  for (const rec of latestValidationByModel(entry).values()) {
    if (rec.status !== "pass") return true;
  }
  return false;
}

export function analyzeConflicts(entries, options = {}) {
  const findings = [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const closure = buildSupersedesClosure(byId);
  const filterPath = options.path?.trim() ? normalizeHarnessPath(options.path) : null;
  const targetModel = options.targetModel?.trim() || null;
  const targetModelKey = targetModel ? normalizeModelKey(targetModel) : null;

  const matchesPath = (entry) => !filterPath || entry.targetPaths.some((p) => pathsOverlap(p, filterPath));

  for (const entry of entries) {
    if (!matchesPath(entry)) continue;
    const missing = entry.supersedes.filter((dep) => !byId.has(dep));
    if (missing.length) {
      findings.push({
        kind: "broken_supersedes_ref",
        severity: "high",
        entryIds: [entry.id, ...missing],
        paths: [...entry.targetPaths],
        ruleKey: entry.ruleKey,
        problemCluster: entry.problemCluster,
        targetModel: null,
        message: `条目 ${entry.id} 引用了不存在的 supersedes 历史条目：${missing.join(", ")}`,
        recommendation: "修正 supersedes 字段为已存在的条目 ID，或补齐历史账本记录。",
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

  const activeEntries = entries.filter((e) => e.status === "active" && matchesPath(e));
  const liveEntries = entries.filter(
    (e) => (e.status === "active" || e.status === "needs_revalidation") && matchesPath(e),
  );

  const byRuleKey = new Map();
  for (const entry of liveEntries) {
    if (!entry.ruleKey) continue;
    const key = normalizeKey(entry.ruleKey);
    const list = byRuleKey.get(key) ?? [];
    list.push(entry);
    byRuleKey.set(key, list);
  }
  const reportedPairs = new Set();
  for (const group of byRuleKey.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        reportedPairs.add([group[i].id, group[j].id].sort().join("::"));
      }
    }
    findings.push({
      kind: "rule_key_conflict",
      severity: "high",
      entryIds: group.map((e) => e.id),
      paths: [...new Set(group.flatMap((e) => e.targetPaths))],
      ruleKey: group[0].ruleKey,
      problemCluster: group[0].problemCluster,
      targetModel: null,
      message: `规则 ${group[0].ruleKey} 存在 ${group.length} 条同时生效的条目：${group.map((e) => e.id).join(", ")}`,
      recommendation: "核对这些规则是否存在互相覆盖或矛盾，确保被替代条目状态已转为 superseded/reverted。",
    });
  }

  for (let i = 0; i < activeEntries.length; i += 1) {
    for (let j = i + 1; j < activeEntries.length; j += 1) {
      const left = activeEntries[i];
      const right = activeEntries[j];
      const pairKey = [left.id, right.id].sort().join("::");
      if (reportedPairs.has(pairKey) || hasSupersedesLink(closure, left.id, right.id)) continue;
      const overlappingPaths = left.targetPaths.filter((lp) => right.targetPaths.some((rp) => pathsOverlap(lp, rp)));
      if (!overlappingPaths.length) continue;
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
        recommendation: "变更前先核对两条规则的前提假设是否冲突；如后者替代前者，请补录 supersedes。",
      });
    }
  }

  for (const entry of activeEntries) {
    if (!entry.observedOutcome?.trim()) {
      findings.push({
        kind: "missing_observed_outcome",
        severity: "medium",
        entryIds: [entry.id],
        paths: [...entry.targetPaths],
        ruleKey: entry.ruleKey,
        problemCluster: entry.problemCluster,
        targetModel: null,
        message: `条目 ${entry.id}（${entry.problemCluster}）尚未填写实测变化（observedOutcome）。`,
        recommendation: `跑通验证命令后执行 outcome 补录实测结果（verify: ${entry.evalContext.verifyCommand ?? "请补充验收命令"}）。`,
      });
    }
  }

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
            recommendation: `基于原故障用例「${entry.failureCase.title}」在 ${targetModel} 上复现并演化替代规则。`,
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
          recommendation: `切到 ${targetModel} 后，重跑故障用例「${entry.failureCase.title}」并用 validate 子命令登记复验。`,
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
        recommendation: `复验故障用例「${entry.failureCase.title}」，修复后登记 pass 或用新条目 supersedes。`,
      });
    }
  }

  return findings;
}

export function checkDiffCoverage(changedPaths, entries, options = {}) {
  const uniquePaths = [
    ...new Set(changedPaths.filter((p) => typeof p === "string" && p.trim().length > 0).map((p) => normalizeHarnessPath(p))),
  ];
  const governedPaths = [];
  const ignoredPaths = [];
  for (const p of uniquePaths) {
    if (isGovernedHarnessPath(p, { includeTests: options.includeTests })) governedPaths.push(p);
    else ignoredPaths.push(p);
  }

  const requiredSet = options.requiredEntryIds ? new Set(options.requiredEntryIds) : null;
  const eligible = entries.filter((entry) => {
    if (entry.status !== "active" || hasLatestValidationFailure(entry)) return false;
    if (requiredSet) return requiredSet.has(entry.id);
    return true;
  });

  const coveredBy = {};
  const uncoveredPaths = [];
  for (const p of governedPaths) {
    const hits = eligible.filter((e) => e.targetPaths.some((tp) => pathCovers(tp, p))).map((e) => e.id);
    if (hits.length) coveredBy[p] = hits;
    else uncoveredPaths.push(p);
  }

  const ok = uncoveredPaths.length === 0;
  const message = !governedPaths.length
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

export function summarizeLedger(entries, conflicts) {
  const byStatus = { active: 0, superseded: 0, reverted: 0, needs_revalidation: 0 };
  const byTargetKind = { skill: 0, harness_script: 0, agents_rule: 0, hook: 0, prompt: 0, workflow: 0 };
  const models = new Set();
  const clusters = new Set();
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

export function sameCorePayload(a, b, options = {}) {
  const opts = typeof options === "boolean" ? { explicitVerifiedAt: options } : options;
  const sorted = (arr) => JSON.stringify([...arr].sort());
  return (
    a.targetKind === b.targetKind &&
    sorted(a.targetPaths) === sorted(b.targetPaths) &&
    a.ruleKey === b.ruleKey &&
    a.problemCluster === b.problemCluster &&
    a.problemDescription === b.problemDescription &&
    a.rationale === b.rationale &&
    a.predictedOutcome === b.predictedOutcome &&
    a.observedOutcome === b.observedOutcome &&
    JSON.stringify(a.failureCase) === JSON.stringify(b.failureCase) &&
    a.evalContext.model === b.evalContext.model &&
    (a.evalContext.provider ?? null) === (b.evalContext.provider ?? null) &&
    (a.evalContext.benchmarkOrSuite ?? null) === (b.evalContext.benchmarkOrSuite ?? null) &&
    (a.evalContext.verifyCommand ?? null) === (b.evalContext.verifyCommand ?? null) &&
    (a.evalContext.commitSha ?? null) === (b.evalContext.commitSha ?? null) &&
    (!opts.explicitVerifiedAt || (a.evalContext.verifiedAt ?? null) === (b.evalContext.verifiedAt ?? null)) &&
    (!opts.includeCreatedAt || a.createdAt === b.createdAt) &&
    a.status === b.status &&
    a.author === b.author &&
    JSON.stringify(a.modelValidations) === JSON.stringify(b.modelValidations) &&
    sorted(a.supersedes) === sorted(b.supersedes)
  );
}

function detectRepoRoot(cwd = process.cwd()) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return resolve(cwd);
  }
}

function readGitNullDelimited(repoRoot, gitArgs) {
  const out = execFileSync("git", ["-c", "core.quotepath=false", ...gitArgs], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return out.split("\0").filter((s) => s.length > 0);
}

function hasGitHead(repoRoot) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function resolveMergeBase(repoRoot, baseRef) {
  let resolvedBase;
  try {
    resolvedBase = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error(`无效的 --base Git 提交引用：${baseRef}`);
  }
  if (!hasGitHead(repoRoot)) {
    throw new Error(`当前仓库尚无 HEAD 提交，无法计算与 ${baseRef} 的 merge-base（请改用 --staged）`);
  }
  try {
    const mb = execFileSync("git", ["merge-base", resolvedBase, "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!mb) {
      throw new Error("empty merge-base");
    }
    return mb;
  } catch {
    throw new Error(
      `无法解析 ${baseRef} 与 HEAD 的共同祖先（merge-base）；若为浅克隆（shallow clone），请先确保 CI 拉取完整历史（fetch-depth: 0）。`,
    );
  }
}

function readGitBlob(repoRoot, spec) {
  try {
    execFileSync("git", ["cat-file", "-e", spec], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    return "";
  }
  return execFileSync("git", ["show", spec], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function substantiveFingerprint(entry) {
  const {
    createdAt: _c,
    updatedAt: _u,
    author: _a,
    evalContext,
    targetPaths,
    supersedes,
    modelValidations,
    ...rest
  } = entry;
  const { verifiedAt: _v, ...restEval } = evalContext;
  const normalizedValidations = modelValidations
    .map(({ verifiedAt: _mv, ...v }) => JSON.stringify(v))
    .sort();
  const latestPerModel = [...latestValidationByModel(entry).entries()]
    .sort(([ka], [kb]) => (ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([k, v]) => [k, v.status, v.observedOutcome, v.verifyCommand]);
  return JSON.stringify({
    ...rest,
    targetPaths: [...targetPaths].sort(),
    supersedes: [...supersedes].sort(),
    evalContext: restEval,
    modelValidations: normalizedValidations,
    latestPerModel,
  });
}

function diffAddedOrUpdatedEntryIds(beforeEntries, afterEntries) {
  const beforeMap = new Map(beforeEntries.map((e) => [e.id, substantiveFingerprint(e)]));
  const changed = [];
  for (const entry of afterEntries) {
    const prev = beforeMap.get(entry.id);
    if (!prev || prev !== substantiveFingerprint(entry)) {
      changed.push(entry.id);
    }
  }
  return changed;
}

function formatEntryHuman(entry) {
  const lines = [
    `[${entry.id}] (${entry.status} · ${entry.targetKind}) cluster=${entry.problemCluster}${entry.ruleKey ? ` rule=${entry.ruleKey}` : ""}`,
    `  paths: ${entry.targetPaths.join(", ")}`,
    `  1) 问题描述: ${entry.problemDescription}`,
    `  2) 修改动机: ${entry.rationale}`,
    `  3) 预期结果: ${entry.predictedOutcome}`,
    `  4) 实测变化: ${entry.observedOutcome ?? "(待补录 outcome)"}`,
    `  故障用例: ${entry.failureCase.title}${entry.failureCase.exitCode !== null ? ` [exit=${entry.failureCase.exitCode}]` : ""}`,
    `  评测模型: ${entry.evalContext.model}${entry.modelValidations.length ? ` | 跨模型复验: ${entry.modelValidations.map((v) => `${v.model}:${v.status}`).join(", ")}` : ""}`,
  ];
  if (entry.supersedes.length) lines.push(`  supersedes: ${entry.supersedes.join(", ")}`);
  return lines.join("\n");
}

function parsePathOption(value, flagName = "--path") {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${flagName} 不能为空白路径`);
    }
    out.push(item);
  }
  return out;
}

function parseListOption(value, flagName = "--list") {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${flagName} 不能为空白值`);
    }
    for (const seg of item.split(",")) {
      const trimmed = seg.trim();
      if (!trimmed) throw new Error(`${flagName} 包含空项`);
      out.push(trimmed);
    }
  }
  return out;
}

function rejectBlankFlags(values, flagNames) {
  for (const name of flagNames) {
    const val = values[name];
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      if (val.some((item) => typeof item !== "string" || !item.trim())) {
        throw new Error(`--${name} 不能为空白值`);
      }
    } else if (typeof val === "string" && !val.trim()) {
      throw new Error(`--${name} 不能为空白值`);
    }
  }
}

export function runCli(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  const [command = "help", ...rest] = argv;

  if (command === "help" || command === "-h" || command === "--help") {
    stdout(USAGE + "\n");
    return 0;
  }

  const repoRoot = detectRepoRoot(cwd);
  const emit = (payload, humanText, exitCode = 0, asJson = false) => {
    stdout(asJson ? JSON.stringify(payload, null, 2) + "\n" : humanText + "\n");
    return exitCode;
  };

  const resolveCliLedgerFile = (rawFile) => {
    if (rawFile !== undefined && !rawFile.trim()) {
      throw new Error("--file 路径不能为空");
    }
    return resolve(cwd, rawFile ?? resolve(repoRoot, DEFAULT_LEDGER_RELATIVE_PATH));
  };

  try {
    if (command === "record") {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
          "json-input": { type: "string" },
          id: { type: "string" },
          "target-kind": { type: "string" },
          path: { type: "string", multiple: true },
          "rule-key": { type: "string" },
          cluster: { type: "string" },
          problem: { type: "string" },
          rationale: { type: "string" },
          predicted: { type: "string" },
          observed: { type: "string" },
          "failure-title": { type: "string" },
          "failure-trace": { type: "string" },
          repro: { type: "string" },
          "exit-code": { type: "string" },
          "source-ref": { type: "string" },
          model: { type: "string" },
          provider: { type: "string" },
          suite: { type: "string" },
          verify: { type: "string" },
          commit: { type: "string" },
          supersedes: { type: "string", multiple: true },
          "keep-superseded-active": { type: "boolean", default: false },
          author: { type: "string" },
        },
      });
      const RECORD_FIELD_FLAGS = [
        "id",
        "target-kind",
        "path",
        "rule-key",
        "cluster",
        "problem",
        "rationale",
        "predicted",
        "observed",
        "failure-title",
        "failure-trace",
        "repro",
        "exit-code",
        "source-ref",
        "model",
        "provider",
        "suite",
        "verify",
        "commit",
        "supersedes",
        "author",
      ];
      rejectBlankFlags(values, ["file", "json-input", ...RECORD_FIELD_FLAGS]);
      const ledgerFile = resolveCliLedgerFile(values.file);
      let rawInput;
      if (values["json-input"] !== undefined) {
        const mixedFlag = [...RECORD_FIELD_FLAGS, "keep-superseded-active"].find((name) => {
          const v = values[name];
          if (name === "keep-superseded-active") return v === true;
          return Array.isArray(v) ? v.length > 0 : v !== undefined;
        });
        if (mixedFlag) {
          throw new Error(`--json-input 不能与单字段选项 --${mixedFlag} 混用`);
        }
        const rawText =
          values["json-input"] === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(cwd, values["json-input"]), "utf8");
        rawInput = JSON.parse(rawText);
        if (
          rawInput &&
          typeof rawInput === "object" &&
          !Array.isArray(rawInput) &&
          rawInput.keepSupersededActive !== undefined &&
          typeof rawInput.keepSupersededActive !== "boolean"
        ) {
          throw new Error("keepSupersededActive 必须为布尔值");
        }
      } else {
        let parsedExitCode = null;
        if (values["exit-code"] !== undefined) {
          const trimmedExit = values["exit-code"].trim();
          if (!/^-?\d+$/.test(trimmedExit)) {
            throw new Error("failureCase.exitCode 必须为整数");
          }
          parsedExitCode = Number(trimmedExit);
        }
        rawInput = {
          ...(values.id !== undefined ? { id: values.id } : {}),
          targetKind: values["target-kind"],
          targetPaths: parsePathOption(values.path, "--path"),
          ruleKey: values["rule-key"] ?? null,
          problemCluster: values.cluster,
          problemDescription: values.problem,
          rationale: values.rationale,
          predictedOutcome: values.predicted,
          observedOutcome: values.observed ?? null,
          failureCase: {
            title: values["failure-title"],
            failureTrace: values["failure-trace"],
            reproCommand: values.repro ?? null,
            exitCode: parsedExitCode,
            sourceRef: values["source-ref"] ?? null,
          },
          evalContext: {
            model: values.model,
            provider: values.provider ?? null,
            benchmarkOrSuite: values.suite ?? null,
            verifyCommand: values.verify ?? null,
            commitSha: values.commit ?? null,
          },
          supersedes: parseListOption(values.supersedes, "--supersedes"),
          author: values.author ?? "agent",
        };
      }

      const explicitVerifiedAt = Boolean(rawInput?.evalContext?.verifiedAt);
      const entry = validateEntry(rawInput);
      const outcome = withLedgerFileLock(ledgerFile, () => {
        const entries = loadLedgerFile(ledgerFile);
        const byId = new Map(entries.map((item) => [item.id, item]));
        const existing = byId.get(entry.id);
        if (existing) {
          if (sameCorePayload(existing, entry, { explicitVerifiedAt })) {
            return { entry: existing, created: false };
          }
          throw new Error(`条目 ID ${entry.id} 已存在且内容不同`);
        }

        for (const depId of entry.supersedes) {
          if (!byId.has(depId)) throw new Error(`supersedes 引用的条目不存在：${depId}`);
        }
        byId.set(entry.id, entry);
        if (buildSupersedesClosure(byId).get(entry.id)?.has(entry.id)) {
          throw new Error(`条目 ${entry.id} 的 supersedes 关系形成环路`);
        }

        const wallNow = new Date().toISOString();
        const keepActive = Boolean(values["keep-superseded-active"] || rawInput.keepSupersededActive);
        const isLiveEntry = entry.status === "active" || entry.status === "needs_revalidation";
        const updated = entries.map((item) => {
          if (
            !keepActive &&
            isLiveEntry &&
            entry.supersedes.includes(item.id) &&
            (item.status === "active" || item.status === "needs_revalidation")
          ) {
            return { ...item, status: "superseded", updatedAt: nextMonotonicTimestamp(item.updatedAt, wallNow) };
          }
          return item;
        });
        updated.push(entry);
        saveLedgerFile(ledgerFile, updated);
        return { entry, created: true };
      });
      if (!outcome.created) {
        return emit(
          { entry: outcome.entry, created: false, filePath: ledgerFile },
          `已存在相同演化条目（幂等跳过）：${outcome.entry.id}`,
          0,
          values.json,
        );
      }
      return emit(
        { entry: outcome.entry, created: true, filePath: ledgerFile },
        `已记录 SIM 演化原因条目 ${outcome.entry.id} -> ${ledgerFile}\n${formatEntryHuman(outcome.entry)}`,
        0,
        values.json,
      );
    }

    if (command === "outcome") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
          observed: { type: "string" },
          commit: { type: "string" },
          status: { type: "string" },
        },
      });
      const id = positionals[0];
      if (!id || !id.trim() || positionals.length !== 1) {
        throw new Error("用法: outcome <id> --observed <实测变化> [--commit <sha>] [--status <status>]");
      }
      rejectBlankFlags(values, ["file", "observed", "commit", "status"]);
      const observedOutcome = requiredText(values.observed, 2000, "observed");
      const commitSha = optionalText(values.commit, 40, "commit");
      if (commitSha && !COMMIT_SHA_RE.test(commitSha)) throw new Error("commit 需为 7-40 位十六进制 SHA");
      if (values.status !== undefined && !ENTRY_STATUSES.includes(values.status)) {
        throw new Error(`status 仅支持：${ENTRY_STATUSES.join(", ")}`);
      }
      const ledgerFile = resolveCliLedgerFile(values.file);
      const next = withLedgerFileLock(ledgerFile, () => {
        const entries = loadLedgerFile(ledgerFile);
        const idx = entries.findIndex((item) => item.id === id);
        if (idx < 0) throw new Error(`找不到演化账本条目：${id}`);
        const now = new Date().toISOString();
        const current = entries[idx];
        const nextStatus = values.status ?? current.status;
        if (nextStatus === "active" && hasLatestValidationFailure(current)) {
          throw new Error(`条目 ${id} 仍存在未解决的 fail/degraded 跨模型复验，无法直接置回 active`);
        }
        const updatedEntry = {
          ...current,
          observedOutcome,
          evalContext: {
            ...current.evalContext,
            commitSha: commitSha ?? current.evalContext.commitSha,
            verifiedAt: now,
          },
          status: nextStatus,
          updatedAt: nextMonotonicTimestamp(current.updatedAt, now),
        };
        entries[idx] = updatedEntry;
        saveLedgerFile(ledgerFile, entries);
        return updatedEntry;
      });
      return emit(
        { entry: next, filePath: ledgerFile },
        `已更新 ${next.id} 实测变化：\n${formatEntryHuman(next)}`,
        0,
        values.json,
      );
    }

    if (command === "validate") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
          model: { type: "string" },
          status: { type: "string" },
          observed: { type: "string" },
          verify: { type: "string" },
        },
      });
      const id = positionals[0];
      if (!id || !id.trim() || positionals.length !== 1) {
        throw new Error("用法: validate <id> --model <model> --status <pass|fail|degraded> --observed <实测变化>");
      }
      rejectBlankFlags(values, ["file", "model", "status", "observed", "verify"]);
      const model = requiredText(values.model, 120, "model");
      const vStatus = requiredText(values.status, 20, "status");
      if (!VALIDATION_STATUSES.includes(vStatus)) {
        throw new Error(`status 仅支持：${VALIDATION_STATUSES.join(", ")}`);
      }
      const observedOutcome = requiredText(values.observed, 2000, "observed");
      const verifyCommand = optionalText(values.verify, 500, "verify");
      const ledgerFile = resolveCliLedgerFile(values.file);
      const { next, record } = withLedgerFileLock(ledgerFile, () => {
        const entries = loadLedgerFile(ledgerFile);
        const idx = entries.findIndex((item) => item.id === id);
        if (idx < 0) throw new Error(`找不到演化账本条目：${id}`);

        const now = new Date().toISOString();
        const current = entries[idx];
        if (current.status !== "active" && current.status !== "needs_revalidation") {
          throw new Error(`条目 ${id} 当前状态为 ${current.status}，无法直接追加跨模型复验`);
        }
        const validationRecord = { model, status: vStatus, observedOutcome, verifyCommand, verifiedAt: now };
        const nextValidations = [...current.modelValidations, validationRecord];
        if (nextValidations.length > MAX_MODEL_VALIDATIONS) {
          throw new Error(`单条目 modelValidations 最多保留 ${MAX_MODEL_VALIDATIONS} 条，请创建新演化条目 supersedes 本条目`);
        }
        const latestMap = latestValidationByModel({ modelValidations: nextValidations });
        const nextStatus = [...latestMap.values()].some((v) => v.status !== "pass") ? "needs_revalidation" : "active";
        const updatedEntry = {
          ...current,
          modelValidations: nextValidations,
          status: nextStatus,
          updatedAt: nextMonotonicTimestamp(current.updatedAt, now),
        };
        entries[idx] = updatedEntry;
        saveLedgerFile(ledgerFile, entries);
        return { next: updatedEntry, record: validationRecord };
      });
      return emit(
        { entry: next, validation: record, filePath: ledgerFile },
        `已登记跨模型复验（${model}: ${vStatus} -> 条目状态 ${next.status}）：\n${formatEntryHuman(next)}`,
        0,
        values.json,
      );
    }

    if (command === "list" || command === "query") {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
          path: { type: "string" },
          "rule-key": { type: "string" },
          cluster: { type: "string" },
          model: { type: "string" },
          status: { type: "string" },
          "target-kind": { type: "string" },
          q: { type: "string" },
          "target-model": { type: "string" },
        },
      });
      rejectBlankFlags(values, [
        "file",
        "path",
        "rule-key",
        "cluster",
        "model",
        "status",
        "target-kind",
        "q",
        "target-model",
      ]);
      const ledgerFile = resolveCliLedgerFile(values.file);
      if (values.status !== undefined && !ENTRY_STATUSES.includes(values.status)) {
        throw new Error(`无效的 --status 过滤值：${values.status}（支持：${ENTRY_STATUSES.join(", ")}）`);
      }
      if (values["target-kind"] !== undefined && !TARGET_KINDS.includes(values["target-kind"])) {
        throw new Error(`无效的 --target-kind 过滤值：${values["target-kind"]}（支持：${TARGET_KINDS.join(", ")}）`);
      }
      const all = loadLedgerFile(ledgerFile);
      const filterPath = values.path !== undefined ? normalizeHarnessPath(values.path) : null;
      const filterRule = values["rule-key"]?.trim() ? normalizeKey(values["rule-key"]) : null;
      const filterCluster = values.cluster?.trim() ? normalizeKey(values.cluster) : null;
      const filterModel = values.model?.trim() ? normalizeModelKey(values.model) : null;
      const q = values.q?.trim().toLowerCase() || null;

      const filtered = all.filter((entry) => {
        if (filterPath && !entry.targetPaths.some((p) => pathsOverlap(p, filterPath))) return false;
        if (filterRule && (!entry.ruleKey || normalizeKey(entry.ruleKey) !== filterRule)) return false;
        if (filterCluster && normalizeKey(entry.problemCluster) !== filterCluster) return false;
        if (filterModel) {
          const primaryMatch = normalizeModelKey(entry.evalContext.model) === filterModel;
          const valMatch = entry.modelValidations.some((v) => normalizeModelKey(v.model) === filterModel);
          if (!primaryMatch && !valMatch) return false;
        }
        if (values.status && entry.status !== values.status) return false;
        if (values["target-kind"] && entry.targetKind !== values["target-kind"]) return false;
        if (q) {
          const hay = [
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
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const ordered = [...filtered].sort(
        (a, b) => compareTimestamps(b.createdAt, a.createdAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0),
      );
      const conflicts = analyzeConflicts(all, { targetModel: values["target-model"], path: filterPath ?? undefined });
      const payload = { entries: ordered, total: ordered.length, conflicts, filePath: ledgerFile };
      const human =
        ordered.length === 0
          ? `未命中演化原因账本记录（账本文件：${ledgerFile}）。`
          : `命中 ${ordered.length} 条演化原因记录（冲突/漂移提示：${conflicts.length}）：\n\n` +
            ordered.map(formatEntryHuman).join("\n\n");
      return emit(payload, human, 0, values.json);
    }

    if (command === "show") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
        },
      });
      const id = positionals[0];
      if (!id || !id.trim() || positionals.length !== 1) throw new Error("用法: show <id>");
      rejectBlankFlags(values, ["file"]);
      const ledgerFile = resolveCliLedgerFile(values.file);
      const all = loadLedgerFile(ledgerFile);
      const byId = new Map(all.map((item) => [item.id, item]));
      const entry = byId.get(id);
      if (!entry) throw new Error(`找不到演化账本条目：${id}`);
      const supersedesEntries = entry.supersedes.map((dep) => byId.get(dep)).filter(Boolean);
      const supersededBy = all.filter((item) => item.supersedes.includes(id));
      const payload = { entry, supersedesEntries, supersededBy };
      const human = [
        formatEntryHuman(entry),
        supersedesEntries.length ? `取代上游: ${supersedesEntries.map((e) => e.id).join(", ")}` : null,
        supersededBy.length ? `已被取代: ${supersededBy.map((e) => e.id).join(", ")}` : null,
      ]
        .filter(Boolean)
        .join("\n");
      return emit(payload, human, 0, values.json);
    }

    if (command === "conflicts") {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
          "target-model": { type: "string" },
          path: { type: "string" },
          strict: { type: "boolean", default: false },
          "fail-on-medium": { type: "boolean", default: false },
        },
      });
      rejectBlankFlags(values, ["file", "target-model", "path"]);
      const ledgerFile = resolveCliLedgerFile(values.file);
      const all = loadLedgerFile(ledgerFile);
      const conflicts = analyzeConflicts(all, { targetModel: values["target-model"], path: values.path });
      const highCount = conflicts.filter((c) => c.severity === "high").length;
      const blocking = values.strict && (highCount > 0 || (values["fail-on-medium"] && conflicts.length > 0));
      const payload = {
        ok: !blocking,
        conflicts,
        conflictCount: conflicts.length,
        highSeverityConflictCount: highCount,
        filePath: ledgerFile,
      };
      const human =
        conflicts.length === 0
          ? `未检测到规则冲突或跨模型漂移（已扫描 ${all.length} 条账本记录）。`
          : `检测到 ${conflicts.length} 项问题（高危 ${highCount}）：\n` +
            conflicts
              .map((c, i) => `${i + 1}. [${c.severity.toUpperCase()}][${c.kind}] ${c.message}\n   建议: ${c.recommendation}`)
              .join("\n");
      return emit(payload, human, blocking ? 2 : 0, values.json);
    }

    if (command === "check-diff") {
      const { values } = parseArgs({
        args: rest,
        allowPositionals: false,
        options: {
          file: { type: "string" },
          json: { type: "boolean", default: false },
          staged: { type: "boolean", default: false },
          base: { type: "string" },
          paths: { type: "string" },
          path: { type: "string", multiple: true },
          "allow-existing": { type: "boolean", default: false },
          "include-tests": { type: "boolean", default: false },
          strict: { type: "boolean", default: false },
        },
      });
      const resolveRepoRelativePath = (rootDir, workDir, rawFilePath) => {
        const canonicalRepoRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
        if (!rawFilePath) {
          return {
            ledgerFile: resolve(canonicalRepoRoot, DEFAULT_LEDGER_RELATIVE_PATH),
            ledgerRelPath: DEFAULT_LEDGER_RELATIVE_PATH,
            ledgerInRepo: true,
          };
        }
        const absPath = isAbsolute(rawFilePath) ? resolve(rawFilePath) : resolve(workDir, rawFilePath);
        const { root } = parsePath(absPath);
        const parts = absPath
          .slice(root.length)
          .split(/[\\/]+/)
          .filter(Boolean);
        let prefix = root;
        for (let i = 0; i < parts.length; i += 1) {
          prefix = resolve(prefix, parts[i]);
          if (existsSync(prefix) && realpathSync(prefix) === canonicalRepoRoot) {
            const relParts = parts.slice(i + 1);
            const relPath = relParts.join("/");
            return {
              ledgerFile: resolve(canonicalRepoRoot, relPath),
              ledgerRelPath: relPath,
              ledgerInRepo: relParts.length > 0 && !relParts.includes(".."),
            };
          }
        }
        const fallbackRel = relative(canonicalRepoRoot, absPath).replaceAll("\\", "/");
        return {
          ledgerFile: absPath,
          ledgerRelPath: fallbackRel,
          ledgerInRepo: Boolean(fallbackRel) && !fallbackRel.startsWith("..") && !isAbsolute(fallbackRel),
        };
      };
      rejectBlankFlags(values, ["file", "base", "paths", "path"]);
      const { ledgerFile, ledgerRelPath, ledgerInRepo } = resolveRepoRelativePath(repoRoot, cwd, values.file);
      const hasBaseFlag = values.base !== undefined;
      const hasExplicitPathsFlag = values.paths !== undefined || (values.path !== undefined && values.path.length > 0);
      const explicitPaths = [...parseListOption(values.paths, "--paths"), ...parsePathOption(values.path, "--path")];
      if (hasExplicitPathsFlag && explicitPaths.length === 0) {
        throw new Error("--paths/--path 至少需要提供一个非空路径");
      }
      const modeCount = Number(Boolean(values.staged)) + Number(hasBaseFlag) + Number(hasExplicitPathsFlag);
      if (modeCount > 1) throw new Error("--staged、--base、--paths/--path 不能同时混用");

      const mergeCoverageResults = (a, b) => {
        const governedPaths = [...new Set([...a.governedPaths, ...b.governedPaths])];
        const ignoredPaths = [...new Set([...a.ignoredPaths, ...b.ignoredPaths])];
        const coveredBy = { ...a.coveredBy };
        for (const [p, ids] of Object.entries(b.coveredBy)) {
          coveredBy[p] = [...new Set([...(coveredBy[p] ?? []), ...ids])];
        }
        const uncoveredPaths = [...new Set([...a.uncoveredPaths, ...b.uncoveredPaths])];
        const ok = uncoveredPaths.length === 0;
        const message = !governedPaths.length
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
          requiredNewEntryMode: Boolean(a.requiredNewEntryMode || b.requiredNewEntryMode),
          message,
        };
      };

      let result;

      if (values.staged) {
        if (!ledgerInRepo && !values["allow-existing"]) {
          throw new Error("使用 --staged 校验新增条目时，账本 --file 必须位于当前 Git 仓库内（或显式传 --allow-existing）");
        }
        const changedPaths = readGitNullDelimited(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"]);
        const entries = ledgerInRepo
          ? (() => {
              const stagedLedgerText = readGitBlob(repoRoot, `:0:${ledgerRelPath}`);
              return stagedLedgerText ? parseLedgerJsonl(stagedLedgerText) : [];
            })()
          : loadLedgerFile(ledgerFile);
        let requiredEntryIds;
        if (!values["allow-existing"]) {
          const headLedgerText = ledgerInRepo ? readGitBlob(repoRoot, `HEAD:${ledgerRelPath}`) : "";
          const headEntries = headLedgerText ? parseLedgerJsonl(headLedgerText) : [];
          requiredEntryIds = diffAddedOrUpdatedEntryIds(headEntries, entries);
        }
        result = checkDiffCoverage(changedPaths, entries, {
          requiredEntryIds,
          includeTests: values["include-tests"],
        });
      } else if (hasBaseFlag || !hasExplicitPathsFlag) {
        const trimmedBase = hasBaseFlag ? values.base.trim() : null;
        if (trimmedBase && trimmedBase.startsWith("-")) {
          throw new Error(`无效的 --base Git 引用：${trimmedBase}`);
        }
        const baseRef = trimmedBase
          ? resolveMergeBase(repoRoot, trimmedBase)
          : hasGitHead(repoRoot)
            ? "HEAD"
            : null;
        if (!ledgerInRepo && !values["allow-existing"]) {
          throw new Error(
            hasBaseFlag
              ? "使用 --base 校验新增条目时，账本 --file 必须位于当前 Git 仓库内（或显式传 --allow-existing）"
              : "默认按 HEAD 校验新增条目时，账本 --file 必须位于当前 Git 仓库内（或显式传 --allow-existing）",
          );
        }
        const stagedPaths = baseRef
          ? readGitNullDelimited(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z", baseRef, "--"])
          : readGitNullDelimited(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"]);
        const unstagedPaths = readGitNullDelimited(repoRoot, ["diff", "--no-renames", "--name-only", "-z", "--"]);
        const untrackedPaths = readGitNullDelimited(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
        const worktreePaths = [...unstagedPaths, ...untrackedPaths];

        const baseLedgerText = baseRef && ledgerInRepo ? readGitBlob(repoRoot, `${baseRef}:${ledgerRelPath}`) : "";
        const baseEntries = baseLedgerText ? parseLedgerJsonl(baseLedgerText) : [];

        // Validate staged paths (base -> index) against the index ledger and unstaged/untracked paths
        // (index -> worktree) against the working-tree ledger, each diffed against baseEntries.
        const stagedEntries = ledgerInRepo
          ? (() => {
              const stagedLedgerText = readGitBlob(repoRoot, `:0:${ledgerRelPath}`);
              return stagedLedgerText ? parseLedgerJsonl(stagedLedgerText) : [];
            })()
          : loadLedgerFile(ledgerFile);
        const stagedRequiredIds = values["allow-existing"]
          ? undefined
          : diffAddedOrUpdatedEntryIds(baseEntries, stagedEntries);
        const stagedRes = checkDiffCoverage(stagedPaths, stagedEntries, {
          requiredEntryIds: stagedRequiredIds,
          includeTests: values["include-tests"],
        });

        if (worktreePaths.length === 0) {
          result = stagedRes;
        } else {
          const worktreeEntries = loadLedgerFile(ledgerFile);
          const worktreeRequiredIds = values["allow-existing"]
            ? undefined
            : diffAddedOrUpdatedEntryIds(baseEntries, worktreeEntries);
          const worktreeRes = checkDiffCoverage(worktreePaths, worktreeEntries, {
            requiredEntryIds: worktreeRequiredIds,
            includeTests: values["include-tests"],
          });
          result = mergeCoverageResults(stagedRes, worktreeRes);
        }
      } else {
        const entries = loadLedgerFile(ledgerFile);
        result = checkDiffCoverage(explicitPaths, entries, {
          includeTests: values["include-tests"],
        });
      }
      const exitCode = values.strict && !result.ok ? 2 : 0;
      const lines = [result.message];
      if (result.uncoveredPaths.length) {
        lines.push(
          "请先使用以下命令补录 SIM 四元组演化原因与具体故障用例：",
          `  node scripts/evolution-ledger.mjs record --target-kind harness_script --path ${result.uncoveredPaths[0]} --cluster <cluster> --problem <问题描述> --rationale <修改动机> --predicted <预期结果> --failure-title <故障用例> --failure-trace <故障证据> --model <模型>`,
        );
      }
      return emit({ ...result, filePath: ledgerFile }, lines.join("\n"), exitCode, values.json);
    }

    throw new Error(`未知子命令：${command}\n\n${USAGE}`);
  } catch (error) {
    stderr(`错误：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runCli(process.argv.slice(2));
}
