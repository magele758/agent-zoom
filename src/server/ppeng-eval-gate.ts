import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { devNull, homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlanningTask } from "../task-planning-types.ts";
import {
  PPENG_CANONICAL_PROJECT, PPENG_CAPABILITY_PATH_PREFIXES, PPENG_PACKAGE_NAME,
  PPENG_PROJECT_ALIASES, PPENG_PROTECTED_FLOOR_FILES, PPENG_REPO_SLUGS,
  type PpengCapabilityArtifacts, type PpengCompareReportSummary, type PpengEvalGateResult,
  type PpengEvalSignal, type PpengFastEvalSummary, type PpengRulePluginSummary, type PpengTargetContext,
} from "../ppeng-eval-gate-types.ts";

const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const lower = (value?: string | null) => value?.trim().toLowerCase() ?? "";
const projectAliases = new Set<string>(PPENG_PROJECT_ALIASES);
const repoSlugs = new Set<string>(PPENG_REPO_SLUGS);
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME: homedir(), LANG: "C", GIT_OPTIONAL_LOCKS: "0",
  DOTENV_CONFIG_PATH: devNull,
};

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch { return null; }
}

function hasPpengPackage(repoPath: string): boolean {
  try {
    return JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")).name === PPENG_PACKAGE_NAME;
  } catch { return false; }
}

export function isPpengAgentCoreTarget(ctx: PpengTargetContext & { projectKey?: string | null }): boolean {
  if ([ctx.canonicalProject, ctx.project, ctx.projectKey].some(ref => projectAliases.has(lower(ref)) || repoSlugs.has(lower(ref))) ||
      repoSlugs.has(lower(ctx.repoFullName))) return true;
  if (!ctx.repoPath || !existsSync(ctx.repoPath)) return false;
  if (hasPpengPackage(ctx.repoPath)) return true;
  const remotes = git(ctx.repoPath, "config", "--local", "--get-regexp", "^remote\\..*\\.url$");
  return remotes?.split("\n").some(line => {
    const url = line.slice(line.indexOf(" ") + 1).trim();
    const match = /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)([^/]+\/[^/]+)\/?$/i.exec(url);
    return !!match && repoSlugs.has(lower(match[1]).replace(/\.git$/, ""));
  }) ?? false;
}

export function ppengTaskTarget(
  task: Pick<PlanningTask, "project" | "classification" | "externalSession"> & Partial<Pick<PlanningTask, "prUrl">>,
  repoPath?: string | null,
  ...reportedPrUrls: Array<string | null | undefined>
): PpengTargetContext {
  const pullRepo = (url?: string | null) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+(?:[/?#]|$)/i.exec(url ?? "")?.[1];
  const projects = [task.classification?.canonicalProject, task.externalSession?.canonicalProject];
  const repos = [task.classification?.repository, ...[task.prUrl, ...reportedPrUrls].map(pullRepo)];
  return {
    project: task.project,
    canonicalProject: projects.find(project => isPpengAgentCoreTarget({ project })) ?? projects.find(Boolean),
    repoFullName: repos.find(repo => repoSlugs.has(lower(repo))) ?? repos.find(Boolean),
    repoPath,
  };
}

export function buildPpengCapabilityPromptBlock(): string {
  return [
    "## ppeng-agent-core 能力不降级硬门禁",
    "- 在实际交付 worktree 运行 `node scripts/agent-eval/runner.mjs --mode fast --exit-on-fail --out <仓库外临时目录>`，并运行 `agent:eval:verify` 的等价命令 `node scripts/agent-eval/compare.mjs --config scripts/agent-eval/experiments/starter.json --simulation --trials 1 --out <另一仓库外临时目录>`。禁止将输出写入仓内 `doc/eval-results` 或读取 `.env`。",
    "- 能力路径必须有绑定清洁交付 SHA 的可信真实不降级证据；simulation、A/A、终端文本和回调自报均不能替代。不得擅改冻结底线。",
    "- 只有服务端能力门禁通过后才能 `git merge`、`hflow closeout --apply` 或回调 merged/completed。评估失败、降级或证据缺失时报告 `capability_eval_degraded`，不得谎报 `verifyPassed: true`。",
  ].join("\n");
}

export function isPpengDegradedVerdict(verdict: unknown): boolean {
  return typeof verdict === "string" && [
    "degraded", "regressed", "dropped", "blocked", "decline", "invalid", "inconclusive",
    "weakened_policy", "fail", "failed", "reject", "capability_eval_degraded",
  ].includes(lower(verdict));
}

function result(applies: boolean, touchesCapabilityPaths: boolean, signals: PpengEvalSignal[]): PpengEvalGateResult {
  const ok = signals.length === 0;
  return {
    applies, ok, touchesCapabilityPaths, signals,
    reason: ok ? (applies ? "能力评估门禁通过" : "不适用能力评估门禁") : `能力评估门禁未通过：${signals.join(", ")}`,
    httpStatus: ok ? 200 : 422, httpCode: ok ? "ok" : "capability_eval_degraded",
    deliveryState: ok ? null : "verify_failed", verifyPassed: ok ? null : false,
  };
}

const number = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const rate = (n: unknown): n is number => number(n) && n >= 0 && n <= 1;

export function classifyPpengCapabilityEvidence(a: PpengCapabilityArtifacts): PpengEvalGateResult {
  const paths = a.changedPaths.map(p => p.replace(/^\.\//, ""));
  const touches = !a.diffKnown || paths.some(p => PPENG_CAPABILITY_PATH_PREFIXES.some(prefix => p.startsWith(prefix)));
  const signals = new Set<PpengEvalSignal>();
  const fast = a.fastEval;
  if (fast?.timedOut) signals.add("fast_timeout");
  if (fast && (!fast.daemonOk || fast.exitCode === 2)) signals.add("daemon_missing");
  if (fast?.skippedCases) signals.add("fast_skipped");
  if (!fast || fast.exitCode !== 0 || fast.totalCases <= 0 || fast.failedCases !== 0 || fast.passedCases !== fast.totalCases) signals.add("fast_failed");
  if (a.wiringVerifyExitCode !== 0) signals.add("verify_wiring_failed");
  if (!a.allowFloorUpdate && paths.some(p => PPENG_PROTECTED_FLOOR_FILES.some(file => p === file))) signals.add("floor_tampered");
  if (a.rulePlugin && (!a.rulePlugin.passed || (a.rulePlugin.invoked && a.rulePlugin.exitCode !== 0) || a.rulePlugin.defects?.length)) signals.add("hflow_rule_blocked");
  if (isPpengDegradedVerdict(a.explicitCallbackVerdict)) signals.add("explicit_degraded_claim");
  if (a.floorCheck?.verdict === "dropped") signals.add("dropped");
  if (a.floorCheck?.verdict === "invalid") signals.add("invalid");

  const live = a.liveCompare;
  if (live) {
    switch (live.verdict) {
      case "regressed": case "blocked": case "dropped": case "invalid": case "inconclusive": signals.add(live.verdict); break;
    }
    if (live.invalid?.length) signals.add("invalid");
    if (live.regressions?.length) signals.add("regressed");
    if (live.blockers?.length) signals.add("blocked");
    if (live.policyWeakened) signals.add("weakened_policy");
    if (rate(live.baselinePassRate) && rate(live.candidatePassRate) && live.baselinePassRate - live.candidatePassRate > 0.05 + Number.EPSILON) signals.add("pass_rate_drop");
    if (live.categoryDrops?.some(({ drop }) => drop > 0.05 + Number.EPSILON)) signals.add("category_drop");
    if ((live.tokenRatio ?? 0) > 1.2 || (live.latencyRatio ?? 0) > 1.5) signals.add("budget_regression");
    if (!a.headSha || live.gitSha !== a.headSha || live.dirty !== false || live.evaluationKind !== "live" || live.control !== false ||
        live.promotionEligible !== true || !["improved", "non_inferior"].includes(live.verdict ?? "") ||
        !rate(live.baselinePassRate) || live.baselinePassRate < 0.8 || !rate(live.candidatePassRate) ||
        !live.categoryDrops?.length || !live.categoryDrops.every(({ drop }) => number(drop) && Math.abs(drop) <= 1) ||
        !number(live.tokenRatio) || live.tokenRatio < 0 || !number(live.latencyRatio) || live.latencyRatio < 0) {
      signals.add("live_capability_not_established");
    }
  }
  // The collector only marks a floor held after verifying a trusted, SHA-bound live pair.
  if (touches && !live && !(a.headSha && a.floorCheck?.verdict === "held" && a.rulePlugin?.invoked && a.rulePlugin.passed && a.rulePlugin.exitCode === 0)) {
    signals.add("missing_live_evidence");
  }
  if (!a.diffKnown) signals.add("invalid");
  return result(true, touches, [...signals]);
}

interface CommandResult { exitCode: number | null; stdout: string; timedOut?: boolean }
export type PpengGateExec = (command: string, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string;
}) => Promise<CommandResult>;

const runCommand: PpengGateExec = (command, args, { cwd, env, timeoutMs, input }) => new Promise(resolve => {
  const detached = process.platform !== "win32";
  const child = spawn(command, args, { cwd, env, detached, stdio: ["pipe", "pipe", "ignore"] });
  let stdout = "";
  let timedOut = false;
  const stop = () => {
    try { if (detached && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already exited */ }
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  child.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    if (stdout.length > 1_000_000) stop();
  });
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  child.on("error", () => { clearTimeout(timer); resolve({ exitCode: null, stdout, timedOut }); });
  child.on("close", exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, timedOut }); });
});

export interface EvaluatePpengGateOptions extends PpengTargetContext {
  baseSha?: string | null;
  targetSha?: string | null;
  closeoutRunId?: string | null;
  explicitCallbackVerdict?: string | null;
  /** Operator-only, never populated from callback payloads. */
  allowFloorUpdate?: boolean;
  exec?: PpengGateExec;
  hflowHome?: string;
}

export type PpengGateEvaluator = (opts: EvaluatePpengGateOptions) => Promise<PpengEvalGateResult>;

export async function checkPpengCapabilityGate(
  opts: EvaluatePpengGateOptions,
  evaluate: PpengGateEvaluator = evaluatePpengCapabilityGate,
): Promise<string | null> {
  if (!isPpengAgentCoreTarget(opts)) return null;
  try {
    const gate = await evaluate(opts);
    if (!gate.ok) return gate.reason;
    if (isPpengDegradedVerdict(opts.explicitCallbackVerdict)) return result(true, true, ["explicit_degraded_claim"]).reason;
    if (gate.applies && opts.repoPath && lstatSync(realpathSync(opts.repoPath)).isDirectory()) return null;
    return result(true, true, ["invalid"]).reason;
  } catch {
    return "能力评估门禁未通过：评估执行异常";
  }
}

/** Snapshot the checkout before launching hflow, which may advance the target branch. */
export function readPpengGateBaseSha(repoPath: string): string | null {
  const sha = git(repoPath, "rev-parse", "--verify", "HEAD^{commit}")?.trim();
  return sha && shaPattern.test(sha) ? sha : null;
}

function hflowCloseoutTarget(ledgerPath: string, runId: string, repoPath: string) {
  const ledger = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const run = ledger.prepare("SELECT repo_path, base_sha, summary FROM runs WHERE run_id = ?").get(runId);
    if (!run || typeof run.repo_path !== "string" || typeof run.summary !== "string" ||
        realpathSync(run.repo_path) !== repoPath) return null;
    const summary = JSON.parse(run.summary);
    const sha = summary?.verified_sha || summary?.subject_sha;
    if (typeof summary?.work_dir !== "string" || !isAbsolute(summary.work_dir) || typeof sha !== "string" || !shaPattern.test(sha)) return null;
    const cwd = realpathSync(summary.work_dir);
    const commonDir = (path: string) => git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")?.trim();
    const repoGitDir = commonDir(repoPath);
    const workGitDir = commonDir(cwd);
    if (!workGitDir || !repoGitDir || realpathSync(workGitDir) !== realpathSync(repoGitDir)) return null;
    return { cwd, sha, base: typeof run.base_sha === "string" ? run.base_sha : null };
  } finally {
    ledger.close();
  }
}

function hflowGatePaths(home?: string) {
  const hflowHome = resolve(home ?? process.env.HFLOW_HOME ?? join(homedir(), ".herdr", "hflow"));
  const ledgerPath = (home ? null : process.env.HFLOW_LEDGER_DB) || join(hflowHome, "ledger.db");
  return { hflowHome, ledgerPath };
}

/** Read the verified delivery identity from the same ledger the gate trusts. */
export function readPpengGateCloseoutTarget(repoPath: string, runId: string) {
  try {
    return hflowCloseoutTarget(hflowGatePaths().ledgerPath, runId, realpathSync(repoPath));
  } catch {
    return null;
  }
}

function snapshot(cwd: string, baseSha?: string | null, targetSha?: string | null) {
  const top = git(cwd, "rev-parse", "--show-toplevel")?.trim();
  if (!top || realpathSync(top) !== cwd) return null;
  const head = git(cwd, "rev-parse", "--verify", "HEAD^{commit}")?.trim();
  if (!head || !shaPattern.test(head) || (targetSha !== undefined && targetSha !== head)) return null;
  const base = baseSha ?? git(cwd, "merge-base", head, "refs/heads/main")?.trim();
  if (!base || !shaPattern.test(base) || (baseSha == null && base === head)) return null;
  if (git(cwd, "merge-base", "--is-ancestor", base, head) === null) return null;
  const args = ["--name-only", "--no-renames", "-z"];
  const committed = git(cwd, "diff", ...args, base, head, "--");
  const staged = git(cwd, "diff", "--cached", ...args, head, "--");
  const unstaged = git(cwd, "diff", ...args, "--");
  const untracked = git(cwd, "ls-files", "--others", "--exclude-standard", "-z", "--");
  if (committed === null || staged === null || unstaged === null || untracked === null) return null;
  const dirty = [staged, unstaged, untracked].some(Boolean);
  const paths = [...new Set([committed, staged, unstaged, untracked].flatMap(s => s.split("\0").filter(Boolean)))].sort();
  return { head, base, dirty, paths };
}

function fastSummary(run: CommandResult, dir: string): PpengFastEvalSummary {
  const s: PpengFastEvalSummary = { exitCode: run.exitCode, timedOut: run.timedOut, daemonOk: run.exitCode === 0 || /\[eval\] daemon ready\b/.test(run.stdout), totalCases: 0, passedCases: 0, failedCases: 0, skippedCases: 0, failedCaseIds: [] };
  const files = readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  if (files.length !== 1) return s;
  const ids = new Set<string>();
  for (const line of readRegular(join(dir, files[0])).split("\n").filter(line => line.trim())) {
    const row = JSON.parse(line);
    const id = row?.case_id;
    s.totalCases++;
    if (typeof id !== "string" || !id || ids.has(id) || !["pass", "fail", "skip"].includes(row.status)) s.failedCases++;
    else if (row.status === "skip") s.skippedCases++;
    else if (row.status === "pass") s.passedCases++;
    else { s.failedCases++; s.failedCaseIds!.push(id); }
    ids.add(id);
  }
  return s;
}

function readRegular(path: string): string {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > 32_000_000 || realpathSync(path) !== path) throw new Error("Not a regular evidence file");
  return readFileSync(path, "utf8");
}

const isWithin = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

function bundle(dir: string, head: string, variant: "candidate" | "baseline") {
  const manifestText = readRegular(join(dir, "manifest.json"));
  const reportText = readRegular(join(dir, "report.json"));
  const index = JSON.parse(readRegular(join(dir, "evidence-index.json")));
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  if (index?.["manifest.json"] !== digest(manifestText) || index?.["report.json"] !== digest(reportText)) throw new Error("Evidence digest mismatch");
  const manifest = JSON.parse(manifestText);
  const report = JSON.parse(reportText);
  const identity = manifest?.identities?.[variant];
  if (manifest?.simulation !== false || identity?.gitSha !== head || identity?.dirty !== false || report?.evaluationKind !== "live") throw new Error("Evidence identity mismatch");
  return { manifest, report, identity };
}

function compareSummary(dir: string, head: string): PpengCompareReportSummary {
  const { manifest, report, identity } = bundle(dir, head, "candidate");
  const p = report.policy;
  const minimum = { minCases: 30, minTrials: 3, minBaselinePassRate: 0.8 };
  const maximum = { nonInferiorityMargin: 0.05, maxCategoryDrop: 0.05, maxTokenRatio: 1.2, maxLatencyRatio: 1.5 };
  const categories = Object.entries((report.byCategory ?? {}) as Record<string, { baselinePassRate: number; candidatePassRate: number } | null>);
  const findings = [report.regressions, report.blockers, report.invalid];
  const tasks = manifest.tasks;
  return {
    evaluationKind: report.evaluationKind, verdict: report.verdict, promotionEligible: report.promotionEligible,
    control: report.control, gitSha: identity.gitSha, dirty: identity.dirty,
    baselinePassRate: report.summary?.baselinePassRate, candidatePassRate: report.summary?.candidatePassRate,
    categoryDrops: categories.map(([category, m]) => ({ category, drop: rate(m?.baselinePassRate) && rate(m?.candidatePassRate) ? m.baselinePassRate - m.candidatePassRate : NaN })),
    tokenRatio: report.metrics?.tokens?.available === true ? report.metrics.tokens.ratio : null,
    latencyRatio: report.metrics?.durationMs?.available === true ? report.metrics.durationMs.ratio : null,
    regressions: report.regressions, blockers: report.blockers,
    invalid: findings.every(Array.isArray) ? report.invalid : ["missing findings"],
    policyWeakened: p?.requireUsage !== true || Object.entries(minimum).some(([k, v]) => !number(p?.[k]) || p[k] < v) ||
      Object.entries(maximum).some(([k, v]) => !number(p?.[k]) || p[k] < 0 || p[k] > v) ||
      !Number.isInteger(manifest.trials) || manifest.trials < 3 || !Array.isArray(tasks) ||
      new Set(tasks.filter(t => typeof t?.id === "string" && t.id).map(t => t.id)).size < 30 ||
      new Set(categories.map(([name]) => name)).size === 0 || tasks.some(t => !categories.some(([name]) => name === t?.category)),
  };
}

function externalEvidence(hflowHome: string, cwd: string, head: string): string | null {
  const dir = join(hflowHome, "rule-evidence", PPENG_CANONICAL_PROJECT, head);
  return existsSync(dir) && realpathSync(dir) === dir && !isWithin(cwd, dir) ? dir : null;
}

export async function evaluatePpengCapabilityGate(opts: EvaluatePpengGateOptions): Promise<PpengEvalGateResult> {
  if (!isPpengAgentCoreTarget(opts)) return result(false, false, []);
  const artifacts: PpengCapabilityArtifacts = { changedPaths: [], diffKnown: false, explicitCallbackVerdict: opts.explicitCallbackVerdict, allowFloorUpdate: opts.allowFloorUpdate };
  let out: string | undefined;
  try {
    if (isPpengDegradedVerdict(opts.explicitCallbackVerdict)) return result(true, true, ["explicit_degraded_claim"]);
    if (!opts.repoPath) return result(true, true, ["invalid"]);
    const repoPath = realpathSync(opts.repoPath);
    if (!isPpengAgentCoreTarget({ repoPath })) return result(true, true, ["invalid"]);
    const { hflowHome, ledgerPath } = hflowGatePaths(opts.hflowHome);
    // A pending hflow run can land a worktree that differs from the dispatch checkout.
    const closeout = opts.closeoutRunId ? hflowCloseoutTarget(ledgerPath, opts.closeoutRunId, repoPath) : null;
    if (opts.closeoutRunId && (!closeout || (opts.targetSha !== undefined && opts.targetSha !== closeout.sha))) {
      return result(true, true, ["invalid", "missing_live_evidence"]);
    }
    const cwd = closeout?.cwd ?? repoPath;
    const initial = snapshot(cwd, opts.baseSha ?? closeout?.base, closeout?.sha ?? opts.targetSha);
    if (!initial) return result(true, true, ["invalid", "missing_live_evidence"]);
    Object.assign(artifacts, { changedPaths: initial.paths, diffKnown: true, headSha: initial.head });
    const touches = PPENG_CAPABILITY_PATH_PREFIXES.some(prefix => initial.paths.some(p => p.startsWith(prefix)));
    if (!opts.allowFloorUpdate && initial.paths.some(p => PPENG_PROTECTED_FLOOR_FILES.some(f => f === p))) return result(true, touches, ["floor_tampered"]);
    if (touches && initial.dirty) return result(true, true, ["live_capability_not_established"]);
    const temp = realpathSync(tmpdir());
    if (temp === cwd || isWithin(cwd, temp)) return result(true, touches, ["invalid"]);
    out = mkdtempSync(join(temp, "opc-ppeng-eval-"));
    const fastOut = join(out, "fast");
    const verifyOut = join(out, "verify");
    mkdirSync(fastOut);
    mkdirSync(verifyOut);
    const exec = opts.exec ?? runCommand;
    const deadline = Date.now() + 300_000;
    const run = (command: string, args: string[], input?: string) => exec(command, args, {
      cwd, env: { ...env, TMPDIR: out, HFLOW_HOME: hflowHome, ...(opts.allowFloorUpdate ? { PPENG_ALLOW_FLOOR_UPDATE: "1" } : {}) },
      timeoutMs: Math.max(1, deadline - Date.now()), input,
    });
    const fast = await run(process.execPath, ["scripts/agent-eval/runner.mjs", "--mode", "fast", "--exit-on-fail", "--out", fastOut]);
    artifacts.fastEval = fastSummary(fast, fastOut);
    const wiring = await run(process.execPath, ["scripts/agent-eval/compare.mjs", "--config", "scripts/agent-eval/experiments/starter.json", "--simulation", "--trials", "1", "--out", verifyOut]);
    artifacts.wiringVerifyExitCode = wiring.timedOut ? null : wiring.exitCode;
    const root = externalEvidence(hflowHome, cwd, initial.head);
    const plugin = join(hflowHome, "rules", PPENG_CANONICAL_PROJECT, "check.py");
    if (existsSync(plugin)) {
      const checked = await run("python3", ["-I", plugin], JSON.stringify({ stage: "closeout", apply: 1, produce: 0,
        repo_root: repoPath, work_dir: cwd, base_sha: initial.base, target_sha: initial.head,
      }));
      let payload;
      try { payload = JSON.parse(checked.stdout); } catch { payload = null; }
      const rule: PpengRulePluginSummary = {
        invoked: true, exitCode: checked.exitCode,
        passed: !checked.timedOut && checked.exitCode === 0 && payload?.passed === true && (payload.status === "pass" || (!touches && payload.status === "skip")),
        defects: payload?.defects,
      };
      artifacts.rulePlugin = rule;
      const reports = payload?.artifacts;
      if (touches && root && rule.passed && Array.isArray(reports) && reports.length === 2) {
        try {
          const kinds = reports.map(path => {
            if (typeof path !== "string" || !isWithin(root, path) || realpathSync(path) !== path || !path.endsWith("/report.json")) throw new Error("Untrusted floor report");
            const dir = resolve(path, "..");
            bundle(dir, initial.head, "baseline");
            return dir.slice(root.length + 1);
          });
          if (!opts.allowFloorUpdate && kinds.some(k => k.includes("session-regression")) && kinds.some(k => k.includes("session-capability"))) artifacts.floorCheck = { verdict: "held" };
        } catch { /* a local or malformed pair does not establish a trusted floor */ }
      }
    }
    if (touches && root && !artifacts.floorCheck) {
      for (const dir of readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort().reverse()) {
        try {
          artifacts.liveCompare = compareSummary(join(root, dir), initial.head);
          break;
        } catch { /* skip non-paired bundles */ }
      }
    }
    if (JSON.stringify(snapshot(cwd, initial.base, initial.head)) !== JSON.stringify(initial)) return result(true, touches, ["invalid"]);
    return classifyPpengCapabilityEvidence(artifacts);
  } catch {
    return result(true, !artifacts.diffKnown || artifacts.changedPaths.some(p => PPENG_CAPABILITY_PATH_PREFIXES.some(prefix => p.startsWith(prefix))), ["invalid"]);
  } finally {
    if (out) rmSync(out, { recursive: true, force: true });
  }
}
