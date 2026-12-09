import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { FleetNodeSummary, PipelineConcurrencySnapshot } from "./execution-pipeline-types.ts";
import type { HerdrChildWorkerView, HflowModelSlotStatus, HflowModelStackSnapshot } from "./hflow-v3-fusion-types.ts";
import { DEFAULT_QUEUE_LOAD_FEEDER_CONFIG } from "./queue-load-feeder-types.ts";
import {
  buildCodingAgentLaunch,
  findCodingAgentAdapter,
} from "./server/coding-agent-adapters.ts";
import {
  HflowV3LedgerService,
  normalizeCanonicalHostAlias,
} from "./server/hflow-v3-ledger.ts";
import { buildMachineLoadSnapshots, probeLocalMachineLoad } from "./server/machine-load-probe.ts";

const CLOCK = 1_700_000_000_000;
const MIB = 1024 * 1024;

function sha256(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function worker(input: Partial<HerdrChildWorkerView>): HerdrChildWorkerView {
  return {
    address: "term",
    name: "term",
    parent: null,
    runId: null,
    attemptId: null,
    taskId: null,
    state: "live",
    rawStatus: null,
    hidden: false,
    ...input,
  };
}

function openLedger(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, "ledger.db"));
  db.exec(`
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY, request_id TEXT, spec TEXT NOT NULL DEFAULT '{}',
      repo_path TEXT NOT NULL DEFAULT '', base_sha TEXT NOT NULL DEFAULT '',
      resolved_mode TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE attempts (
      attempt_id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, runner TEXT, role TEXT,
      host TEXT, work_dir TEXT, branch TEXT, terminal_id TEXT, status TEXT,
      subject_sha TEXT, error TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE verdicts (
      verdict_id TEXT PRIMARY KEY, run_id TEXT, subject_sha TEXT, kind TEXT, path TEXT, data TEXT
    );
    CREATE TABLE deliveries (
      delivery_id TEXT PRIMARY KEY, run_id TEXT, repo_path TEXT, subject_sha TEXT,
      status TEXT, target TEXT, pr_url TEXT, data TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE next_checkpoints (checkpoint_id TEXT PRIMARY KEY, run_id TEXT, path TEXT, data TEXT);
    CREATE TABLE events (run_id TEXT, seq INTEGER, type TEXT, envelope TEXT);
    CREATE TABLE manifests (manifest_id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, path TEXT, data TEXT);
    CREATE TABLE runner_health (runner_id TEXT, host_id TEXT, data TEXT);
    CREATE TABLE runner_telemetry (
      runner_id TEXT, cli TEXT, model_id TEXT, ok INTEGER, recorded_at REAL
    );
  `);
  return db;
}

function serviceFor(dir: string, execFn?: ConstructorExec, now = () => CLOCK): HflowV3LedgerService {
  return new HflowV3LedgerService({
    hflowHome: dir,
    ledgerPath: join(dir, "ledger.db"),
    configPath: join(dir, "config.json"),
    rulesDir: join(dir, "rules"),
    now,
    execFn,
  });
}

type ConstructorExec = NonNullable<ConstructorParameters<typeof HflowV3LedgerService>[0]>["execFn"];

function linuxLoad(availableMb: number) {
  return probeLocalMachineLoad({
    platform: "linux",
    loadavg: () => [1, 0, 0],
    cpus: () => Array.from({ length: 8 }),
    totalmem: () => 16_384 * MIB,
    freemem: () => 256 * MIB,
    readFileFn: () => `MemAvailable: ${availableMb * 1024} kB\n`,
    now: () => new Date("2026-12-09T00:00:00.000Z"),
  });
}

function fleetNode(hostAlias: string, input: Partial<FleetNodeSummary> = {}): FleetNodeSummary {
  return {
    id: hostAlias,
    hostAlias,
    ip: null,
    os: "linux",
    online: true,
    isLocal: false,
    executorKind: "herdr",
    load1: 1,
    ncpu: 8,
    memFreeMb: 4096,
    gpus: [],
    availableClis: [],
    activeHflowJobs: 0,
    ...input,
  };
}

test("normalizeCanonicalHostAlias folds local, Win4090, and H20 aliases", () => {
  assert.equal(normalizeCanonicalHostAlias(null), "local");
  assert.equal(normalizeCanonicalHostAlias(" localhost "), "local");
  assert.equal(normalizeCanonicalHostAlias("MyMac"), "local");
  assert.equal(normalizeCanonicalHostAlias("4090"), "Win4090");
  assert.equal(normalizeCanonicalHostAlias("h20-direct"), "H20");
  assert.equal(normalizeCanonicalHostAlias("ubuntu1"), "ubuntu1");
});

test("resolveRunForTask walks explicit, terminal, task, then repo in that order", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-resolve-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const repoLink = join(dir, "repo-link");
  symlinkSync(repo, repoLink);
  const repoPath = repo;
  const db = openLedger(dir);
  const insertRun = db.prepare(`
    INSERT INTO runs (run_id, request_id, spec, repo_path, base_sha, resolved_mode, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'abc', 'decompose', 'running', ?, ?)
  `);
  insertRun.run("run-task-old", "task-1", "{}", repoPath, "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z");
  insertRun.run("run-task-new", null, JSON.stringify({ taskId: "task-1" }), repoPath, "2026-12-08T00:00:00.000Z", "2026-12-08T00:00:00.000Z");
  insertRun.run("run-snake", null, JSON.stringify({ task_id: "task-snake" }), repoPath, "2026-12-07T00:00:00.000Z", "2026-12-07T00:00:00.000Z");
  insertRun.run("run-req", "task-2", "{}", repoPath, "2026-12-03T00:00:00.000Z", "2026-12-03T00:00:00.000Z");
  insertRun.run("run-repo-old", null, "{}", repoPath, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
  insertRun.run("run-repo", null, "{}", repoPath, "2026-12-09T00:00:00.000Z", "2026-12-09T00:00:00.000Z");
  db.prepare(`
    INSERT INTO attempts (attempt_id, run_id, task_id, runner, role, host, work_dir, branch, terminal_id, status, subject_sha, error, created_at, updated_at)
    VALUES ('att-old', 'run-term-old', 'task-x', 'grok', 'worker', 'local', ?, 'main', 'term-1', 'ended', '', '', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
           ('att-new', 'run-term', 'task-x', 'grok', 'worker', 'local', ?, 'main', 'term-1', 'running', '', '', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
  `).run(repoPath, repoPath);
  db.close();

  const ledger = serviceFor(dir, async () => { throw new Error("unused"); });
  const live = [worker({ address: "child", parent: "term-1", runId: "run-live" })];
  assert.equal(ledger.resolveRunForTask({
    explicitRunId: " run-explicit ",
    herdrTerminal: "term-1",
    taskId: "task-1",
    repoPath: repoLink,
    dispatchedAt: "2026-12-05T00:00:00.000Z",
    liveTerminals: live,
  }), "run-explicit");
  assert.equal(ledger.resolveRunForTask({
    herdrTerminal: "term-1",
    taskId: "task-1",
    liveTerminals: live,
  }), "run-live");
  assert.equal(ledger.resolveRunForTask({
    herdrTerminal: "term-1",
    taskId: "task-1",
    liveTerminals: [worker({ parent: "other", runId: "run-decoy" }), worker({ parent: "term-1", runId: "  " })],
  }), "run-term");
  assert.equal(ledger.resolveRunForTask({ taskId: "task-1" }), "run-task-new");
  assert.equal(ledger.resolveRunForTask({ taskId: "task-snake" }), "run-snake");
  assert.equal(ledger.resolveRunForTask({ taskId: "task-2" }), "run-req");
  assert.equal(ledger.resolveRunForTask({
    repoPath: repoLink,
    dispatchedAt: "2026-12-05T00:00:00.000Z",
  }), "run-repo");
  assert.equal(ledger.resolveRunForTask({
    repoPath: repoLink,
    dispatchedAt: "2026-12-10T00:00:00.000Z",
  }), null);
  assert.equal(ledger.resolveRunForTask({}), null);
});

test("missing or corrupt ledgers degrade without creating a database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = new HflowV3LedgerService({
    hflowHome: dir,
    ledgerPath: join(dir, "absent", "ledger.db"),
    now: () => CLOCK,
  });
  assert.equal(missing.getHflowHome(), dir);
  assert.equal(missing.resolveRunForTask({ explicitRunId: "run-only" }), "run-only");
  assert.equal(missing.readRunSummary("run-only"), null);
  assert.deepEqual(missing.listOpenHumanDeliveries(), []);
  assert.equal(existsSync(join(dir, "absent")), false);

  writeFileSync(join(dir, "ledger.db"), "this is not sqlite");
  const broken = serviceFor(dir, async () => { throw new Error("unused"); });
  assert.equal(broken.readRunSummary("run-any"), null);
  assert.equal(broken.readLatestDeliveryForRun("run-any"), null);
  assert.equal(broken.readUiVerifyForRun("run-any"), null);
  assert.equal(broken.resolveValidatedVideoForRun("run-any"), null);
});

test("run summary projects attempts, verdicts, delivery, checkpoints, and the race winner", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openLedger(dir);
  db.prepare(`
    INSERT INTO runs (run_id, request_id, spec, repo_path, base_sha, resolved_mode, status, created_at, updated_at)
    VALUES ('run-proj', 'req-1', ?, '/repo', 'base', 'race', 'selected', '2026-12-08T00:00:00.000Z', '2026-12-08T01:00:00.000Z')
  `).run(JSON.stringify({ task_id: "task-proj" }));
  db.prepare(`
    INSERT INTO attempts (attempt_id, run_id, task_id, runner, role, host, work_dir, branch, terminal_id, status, subject_sha, error, created_at, updated_at)
    VALUES ('att-1', 'run-proj', 'task-proj', 'grok', 'candidate', 'local', '/repo', 'hf/att-1', 'term-a', 'done', 'sha-1', '', '2026-12-08T00:10:00.000Z', '2026-12-08T00:20:00.000Z')
  `).run();
  db.prepare(`
    INSERT INTO verdicts (verdict_id, run_id, subject_sha, kind, path, data)
    VALUES ('vrd-1', 'run-proj', 'sha-1', 'independent_audit', '', ?)
  `).run(JSON.stringify({
    decision: "pass",
    auditor_runner: "codex",
    model_family: "openai",
    score: 0.91,
    summary: "通过",
    defects: [],
    findings: [{ severity: "info", summary: "无阻断", timestamp_sec: 1 }],
    evidence_refs: [],
    created_at: "2026-12-08T00:30:00.000Z",
  }));
  db.prepare(`
    INSERT INTO deliveries (delivery_id, run_id, repo_path, subject_sha, status, target, pr_url, data, created_at, updated_at)
    VALUES ('del-old', 'run-proj', '/repo', 'sha-1', 'delivered', 'open_pr', '', ?, '2026-12-08T00:40:00.000Z', '2026-12-08T00:40:00.000Z'),
           ('del-human', 'run-proj', '/repo', 'sha-1', 'needs_human', 'open_pr', 'https://example.test/pull/7', ?, '2026-12-08T00:50:00.000Z', '2026-12-08T00:50:00.000Z')
  `).run(
    JSON.stringify({ delivery_id: "del-old", run_id: "run-proj", status: "delivered", autonomy: "judge", target: "open_pr", summary: "已交付" }),
    JSON.stringify({
      delivery_id: "del-human",
      run_id: "run-proj",
      status: "needs_human",
      autonomy: "strict",
      target: "open_pr",
      target_branch: "main",
      decision: "hold",
      confidence: 0.42,
      judge_runner: "codex",
      rule_pack: "demo-app",
      summary: "需要人工确认",
      inbox_notified: true,
      inbox_message_id: "msg-1",
      escalation: { prompt: "是否合并？", reasons: ["冲突"], options: [{ label: "合并", detail: "走主分支" }], recommended: "合并" },
    }),
  );
  db.prepare("INSERT INTO next_checkpoints (checkpoint_id, run_id, path, data) VALUES ('next-1', 'run-proj', '', ?)").run(JSON.stringify({
    checkpoint_id: "next-1",
    round: 2,
    snapshot_sha: "snap-2",
    next_instructions: "继续修测试",
    verify_passed: true,
    created_at: "2026-12-08T00:25:00.000Z",
  }));
  db.prepare("INSERT INTO events (run_id, seq, type, envelope) VALUES ('run-proj', 4, 'selection.decided', ?), ('run-proj', 5, 'race_winner_selected', ?)").run(
    JSON.stringify({ type: "selection.decided", payload: { outcome: "no_best" } }),
    JSON.stringify({
      type: "race_winner_selected",
      payload: { attempt_id: "att-1", runner: "grok", outcome: "Best", score: 0.91, summary: "唯一通过" },
    }),
  );
  db.close();

  const summary = serviceFor(dir).readRunSummary("run-proj");
  assert.ok(summary);
  assert.equal(summary?.taskId, "task-proj");
  assert.equal(summary?.attempts[0]?.terminalId, "term-a");
  assert.equal(summary?.verdicts[0]?.decision, "pass");
  assert.equal(summary?.verdicts[0]?.findings[0]?.timestampSec, 1);
  assert.equal(summary?.delivery?.deliveryId, "del-human");
  assert.equal(summary?.delivery?.status, "needs_human");
  assert.equal(summary?.delivery?.prUrl, "https://example.test/pull/7");
  assert.equal(summary?.delivery?.escalation?.recommended, "合并");
  assert.equal(summary?.nextCheckpoints[0]?.summary, "继续修测试");
  assert.equal(summary?.nextCheckpoints[0]?.verifyPassed, true);
  assert.equal(summary?.raceWinner?.attemptId, "att-1");
  assert.equal(summary?.raceWinner?.outcome, "Best");
  assert.equal(summary?.raceWinner?.score, 0.91);
  const open = serviceFor(dir).listOpenHumanDeliveries();
  assert.deepEqual(open.map((item) => item.deliveryId), ["del-human"]);
});

test("ui_visual normalizes timestamps, waived and blocked states, and validates videos", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-video-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clips = join(dir, "clips");
  const secret = join(dir, "secret");
  mkdirSync(clips);
  mkdirSync(secret);
  const goodBody = "good-video-bytes";
  const good = join(clips, "review.mp4");
  const alias = join(clips, "alias.mp4");
  const webm = join(clips, "review.webm");
  const outside = join(secret, "hidden.mp4");
  const escaped = join(clips, "escaped.mp4");
  writeFileSync(good, goodBody);
  writeFileSync(webm, "webm-bytes");
  writeFileSync(outside, "secret-bytes");
  symlinkSync(good, alias);
  symlinkSync(outside, escaped);
  const goodSha = sha256(goodBody);
  const webmSha = sha256("webm-bytes");

  const db = openLedger(dir);
  const addVerdict = db.prepare("INSERT INTO verdicts (verdict_id, run_id, subject_sha, kind, path, data) VALUES (?, ?, 'sha', 'ui_visual', '', ?)");
  const addManifest = db.prepare("INSERT INTO manifests (manifest_id, run_id, task_id, path, data) VALUES (?, ?, 'task', '', ?)");
  addVerdict.run("vrd-block", "run-block", JSON.stringify({
    decision: "fail",
    auditor_runner: "codex",
    p0_count: 1,
    created_at: "2026-12-09T00:00:00.000Z",
    findings: [
      { severity: "P0", summary: "按钮重叠", timestamp_sec: 2.5, suggested_fix: "拉开间距" },
      { severity: "p1", summary: "提示偏晚", t_ms: 1500 },
    ],
    video_path: good,
    video_sha256: goodSha,
    duration_ms: 4000,
    evidence_refs: ["artifact:man-block"],
  }));
  addManifest.run("man-block", "run-block", JSON.stringify({
    entries: [{ kind: "ui_video", uri: good, sha256: goodSha, media_type: "video/mp4" }],
  }));
  addVerdict.run("vrd-waive", "run-waive", JSON.stringify({
    decision: "pass",
    auditor_runner: "human",
    reason: "字体差异可接受",
    created_at: "2026-12-09T01:00:00.000Z",
    findings: [],
    video_path: webm,
    video_sha256: webmSha,
  }));
  addVerdict.run("vrd-badsha", "run-badsha", JSON.stringify({
    decision: "pass",
    auditor_runner: "codex",
    created_at: "2026-12-09T02:00:00.000Z",
    video_path: good,
    video_sha256: "deadbeef",
  }));
  addManifest.run("man-alias", "run-alias", JSON.stringify({
    entries: [{ kind: "ui_video", uri: alias, sha256: goodSha }],
  }));
  addVerdict.run("vrd-alias", "run-alias", JSON.stringify({
    decision: "pass",
    auditor_runner: "codex",
    created_at: "2026-12-09T03:00:00.000Z",
    findings: [],
  }));
  addManifest.run("man-escape", "run-escape", JSON.stringify({
    entries: [{ kind: "ui_video", uri: escaped, sha256: sha256("secret-bytes") }],
  }));
  addVerdict.run("vrd-escape", "run-escape", JSON.stringify({
    decision: "pass",
    auditor_runner: "codex",
    created_at: "2026-12-09T04:00:00.000Z",
    video_path: escaped,
    video_sha256: sha256("secret-bytes"),
    findings: [],
  }));
  addManifest.run("man-other", "run-other", JSON.stringify({
    entries: [{ kind: "ui_video", uri: good, sha256: goodSha }],
  }));
  db.close();

  const ledger = serviceFor(dir);
  const blocked = ledger.readUiVerifyForRun("run-block");
  assert.equal(blocked?.state, "blocked");
  assert.equal(blocked?.blocked, true);
  assert.equal(blocked?.p0Count, 1);
  assert.equal(blocked?.findings[0]?.timestampSec, 2.5);
  assert.equal(blocked?.findings[1]?.timestampSec, 1.5);
  assert.equal(blocked?.videoAvailable, true);
  assert.equal(blocked?.manifestId, "man-block");
  assert.equal(blocked?.durationMs, 4000);
  const media = ledger.resolveValidatedVideoForRun("run-block");
  assert.equal(media?.mimeType, "video/mp4");
  assert.equal(media?.sha256, goodSha);
  assert.equal(media?.sizeBytes, Buffer.byteLength(goodBody));

  const waived = ledger.readUiVerifyForRun("run-waive");
  assert.equal(waived?.state, "waived");
  assert.equal(waived?.blocked, false);
  assert.equal(waived?.waivedBy, "human");
  assert.equal(waived?.waiveReason, "字体差异可接受");
  const webmMedia = ledger.resolveValidatedVideoForRun("run-waive");
  assert.equal(webmMedia?.mimeType, "video/webm");
  assert.equal(webmMedia?.sha256, webmSha);

  assert.equal(ledger.resolveValidatedVideoForRun("run-badsha"), null);
  const aliased = ledger.resolveValidatedVideoForRun("run-alias");
  assert.equal(aliased?.sha256, goodSha);
  assert.equal(ledger.resolveValidatedVideoForRun("run-escape"), null);
  assert.equal(ledger.readUiVerifyForRun("run-escape")?.videoAvailable, false);
  assert.equal(ledger.resolveValidatedVideoForRun("run-missing"), null);
  assert.equal(ledger.resolveValidatedVideoForRun("run-block")?.filePath.endsWith("review.mp4"), true);
  assert.notEqual(ledger.resolveValidatedVideoForRun("run-other")?.filePath, undefined);
});

test("model stack applies quota blocks, telemetry degradation, cache, and config fallback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    git_hub_host: "hub-a",
    default_max_concurrent: 9,
    machine_concurrency: { local: 4, H20: 8 },
    model_stack: { disabled_slots: ["cursor-hidden"] },
    executors: { grok: { extra_args: ["--reasoning-effort", "xhigh"] } },
  }));
  const db = openLedger(dir);
  db.prepare("INSERT INTO runner_health (runner_id, host_id, data) VALUES (?, 'local', ?)").run(
    "claude-high",
    JSON.stringify({ status: "blocked", failure_domain: "quota_exhausted", reason: "quota_exhausted", retry_after: 0 }),
  );
  db.prepare("INSERT INTO runner_health (runner_id, host_id, data) VALUES (?, 'local', ?)").run(
    "agy-mid",
    JSON.stringify({ status: "blocked", failure_domain: "rate_limit", reason: "cooling", retry_after: CLOCK / 1000 - 50 }),
  );
  const telemetry = db.prepare("INSERT INTO runner_telemetry (runner_id, cli, model_id, ok, recorded_at) VALUES (?, 'cursor-agent', 'claude-opus', ?, ?)");
  for (const ok of [0, 0, 0, 0, 1]) telemetry.run("cursor-high", ok, CLOCK / 1000 - 20);
  db.close();

  const shown = {
    catalog_present: true,
    catalog_updated_at: "2026-12-09T00:00:00Z",
    slots: [
      { slot: "cursor-auto", cli: "cursor-agent", tier: "mid", effective_model: "auto", model_family: "cursor", quota_bucket: "cursor", pinned: false },
      { slot: "composer-fast", cli: "cursor-agent", tier: "low", effective_model: "composer-2", model_family: "cursor", quota_bucket: "cursor", pinned: false },
      { slot: "cursor-mid", cli: "cursor-agent", tier: "mid", effective_model: "grok-4.7", model_family: "grok", quota_bucket: "cursor", pinned: true },
      { slot: "cursor-high", cli: "cursor-agent", tier: "high", effective_model: "claude-opus", model_family: "anthropic", quota_bucket: "cursor", pinned: false },
      { slot: "cursor-hidden", cli: "cursor-agent", tier: "low", effective_model: "hidden", model_family: "grok", quota_bucket: "cursor", pinned: false },
      { slot: "claude-high", cli: "claude", tier: "high", effective_model: "claude-opus", model_family: "anthropic", quota_bucket: "anthropic", pinned: true },
      { slot: "claude-low", cli: "claude", tier: "low", effective_model: "claude-haiku", model_family: "anthropic", quota_bucket: "anthropic", pinned: false },
      { slot: "agy-mid", cli: "agy", tier: "mid", effective_model: "gemini-3-pro", model_family: "gemini", quota_bucket: "google", pinned: false },
      { slot: "grok", cli: "grok", tier: "high", effective_model: "grok-4", model_family: "grok", quota_bucket: "xai", pinned: false },
    ],
  };
  let calls = 0;
  let now = CLOCK;
  const ledger = serviceFor(dir, async () => {
    calls += 1;
    return { stdout: JSON.stringify(shown), stderr: "" };
  }, () => now);

  const first = await ledger.readModelStackSnapshot();
  const second = await ledger.readModelStackSnapshot();
  assert.equal(calls, 1);
  assert.equal(second.catalogUpdatedAt, first.catalogUpdatedAt);
  assert.equal(first.gitHubHost, "hub-a");
  assert.equal(first.defaultMaxConcurrent, 9);
  assert.equal(first.machineConcurrency.H20, 8);
  assert.deepEqual(first.disabledSlots, ["cursor-hidden"]);
  assert.equal(first.slots.some((slot) => slot.slot === "cursor-hidden"), false);
  const high = first.slots.find((slot) => slot.slot === "cursor-high");
  assert.equal(high?.degraded, true);
  assert.equal(high?.sampleCount, 5);
  assert.ok((high?.reliability ?? 1) < 0.45);
  const blocked = first.slots.find((slot) => slot.slot === "claude-high");
  assert.equal(blocked?.healthStatus, "blocked");
  assert.equal(blocked?.failureDomain, "quota_exhausted");
  const cooled = first.slots.find((slot) => slot.slot === "agy-mid");
  assert.equal(cooled?.healthStatus, "healthy");
  const grok = first.slots.find((slot) => slot.slot === "grok");
  assert.deepEqual(grok?.extraArgs, ["--reasoning-effort", "xhigh"]);
  assert.equal(ledger.pickSlotForCli("cursor-agent", first)?.slot, "cursor-mid");
  assert.equal(ledger.pickSlotForCli("claude", first)?.slot, "claude-low");
  assert.equal(ledger.pickSlotForCli("agy", first)?.slot, "agy-mid");
  assert.equal(ledger.readGitHubHost(), "hub-a");

  now += 16_000;
  await ledger.readModelStackSnapshot();
  assert.equal(calls, 2);
  await ledger.readModelStackSnapshot(true);
  assert.equal(calls, 3);

  const onlyUnsafe: HflowModelStackSnapshot = {
    ...first,
    slots: first.slots.filter((slot) => slot.slot === "cursor-auto" || slot.slot === "composer-fast"),
  };
  assert.equal(ledger.pickSlotForCli("cursor-agent", onlyUnsafe), null);
  const manual: HflowModelSlotStatus = {
    slot: "cursor-sonnet",
    cli: "cursor-agent",
    tier: "mid",
    effectiveModel: "sonnet",
    modelFamily: "anthropic",
    quotaBucket: "cursor",
    pinned: false,
    reliability: 0.2,
    sampleCount: 1,
    degraded: false,
    healthStatus: "healthy",
    failureDomain: null,
    retryAfter: null,
    reason: null,
    extraArgs: [],
  };
  const midDegraded: HflowModelSlotStatus = { ...manual, slot: "cursor-mid", effectiveModel: "grok-4.7", degraded: true, reliability: 0.99 };
  assert.equal(ledger.pickSlotForCli("cursor-agent", { ...first, slots: [midDegraded, manual] })?.slot, "cursor-sonnet");
});

test("config.json model_stack is used when hflow models show fails", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-fallback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    git_hub_host: "ubuntu2",
    default_max_concurrent: 8,
    machine_concurrency: { Win4090: 3 },
    executors: { grok: { extra_args: ["--reasoning-effort", "xhigh"] } },
    model_stack: {
      pins: { grok: "grok-4" },
      slots: {
        grok: { cli: "grok", tier: "high", family: "grok", quota_bucket: "xai" },
        "cursor-mid": { cli: "cursor-agent", tier: "mid", family: "grok", model: "grok-4.7" },
      },
    },
  }));
  const ledger = serviceFor(dir, async () => { throw new Error("hflow unavailable"); });
  const stack = await ledger.readModelStackSnapshot(true);
  assert.equal(stack.catalogPresent, true);
  assert.equal(stack.gitHubHost, "ubuntu2");
  assert.equal(stack.defaultMaxConcurrent, 8);
  assert.equal(stack.machineConcurrency.Win4090, 3);
  const grok = stack.slots.find((slot) => slot.slot === "grok");
  assert.equal(grok?.effectiveModel, "grok-4");
  assert.equal(grok?.pinned, true);
  assert.deepEqual(grok?.extraArgs, ["--reasoning-effort", "xhigh"]);
  assert.equal(ledger.pickSlotForCli("cursor-agent", stack)?.effectiveModel, "grok-4.7");
});

test("repo rule packs match repo names and the lowest priority wins", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hflow-ledger-rules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeRule = (pack: string, body: unknown) => {
    const folder = join(dir, "rules", pack);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "rule.json"), JSON.stringify(body));
  };
  writeRule("late", {
    title: "较晚",
    priority: 50,
    match: { repo_names: ["agent-chatroom"] },
    default_verify_command: "npm test late",
    delivery: { autonomy: "manual", target: "open_pr", target_branch: "main", ship_steps: ["late"], required_gates: ["tests"] },
  });
  writeRule("early", {
    title: "优先包",
    priority: 5,
    match: { repo_names: ["agent-chatroom"] },
    default_verify_command: "npm test",
    delivery: {
      autonomy: "strict",
      target: "pr_auto_merge",
      target_branch: "release",
      ship_steps: ["hflow deliver"],
      required_gates: ["ui_visual", "audit"],
    },
  });
  writeRule("off", {
    title: "关闭",
    enabled: false,
    priority: 1,
    match: { repo_names: ["agent-chatroom"] },
    delivery: { autonomy: "judge", target: "local_commit" },
  });
  const ledger = serviceFor(dir);
  const matched = ledger.readRepoRuleDelivery("/tmp/work/agent-chatroom");
  assert.equal(matched?.packId, "early");
  assert.equal(matched?.autonomy, "strict");
  assert.equal(matched?.target, "pr_auto_merge");
  assert.equal(matched?.targetBranch, "release");
  assert.deepEqual(matched?.shipSteps, ["hflow deliver"]);
  assert.deepEqual(matched?.requiredGates, ["ui_visual", "audit"]);
  assert.equal(matched?.defaultVerifyCommand, "npm test");
  assert.equal(ledger.readRepoRuleDelivery("agent-chatroom")?.packId, "early");
  assert.equal(ledger.readRepoRuleDelivery("other-repo"), null);
});

test("activeHflowJobs reduces insert slots and host aliases share one machine", () => {
  const config = {
    ...DEFAULT_QUEUE_LOAD_FEEDER_CONFIG,
    maxQueuedPerMachine: 8,
    allowedMachines: ["local", "4090", "worker-a"],
  };
  const concurrency: PipelineConcurrencySnapshot = {
    settings: { defaultMaxConcurrent: 6, perMachineLimits: {}, updatedAt: "2026-12-09T00:00:00.000Z" },
    totalActive: 2,
    totalQueued: 0,
    machines: [
      { machine: "local", limit: 6, activeCount: 1, queuedCount: 0, availableSlots: 5, isCustomLimit: false },
      { machine: "4090", limit: 4, activeCount: 1, queuedCount: 0, availableSlots: 3, isCustomLimit: false },
      { machine: "worker-a", limit: 2, activeCount: 0, queuedCount: 0, availableSlots: 2, isCustomLimit: false },
    ],
  };
  const baseNodes = [
    fleetNode("mymac", { isLocal: true, os: "darwin", activeHflowJobs: 0 }),
    fleetNode("Win4090", { os: "win32", activeHflowJobs: 0 }),
    fleetNode("worker-a", { activeHflowJobs: 0 }),
  ];
  const idle = buildMachineLoadSnapshots({ config, local: linuxLoad(8192), fleetNodes: baseNodes, concurrency });
  const busy = buildMachineLoadSnapshots({
    config,
    local: linuxLoad(8192),
    fleetNodes: [
      fleetNode("mymac", { isLocal: true, os: "darwin", activeHflowJobs: 5 }),
      fleetNode("Win4090", { os: "win32", activeHflowJobs: 4 }),
      fleetNode("worker-a", { activeHflowJobs: 0 }),
    ],
    concurrency,
  });
  const idleByName = new Map(idle.map((snapshot) => [snapshot.machine, snapshot]));
  const busyByName = new Map(busy.map((snapshot) => [snapshot.machine, snapshot]));
  assert.equal(idleByName.get("local")?.availableInsertSlots, 5);
  assert.equal(busyByName.get("local")?.activeCount, 1);
  assert.equal(busyByName.get("local")?.availableInsertSlots, 1);
  assert.equal(idleByName.get("Win4090")?.availableInsertSlots, 3);
  assert.equal(busyByName.get("Win4090")?.activeCount, 1);
  assert.equal(busyByName.get("Win4090")?.availableConcurrencySlots, 0);
  assert.equal(busyByName.get("Win4090")?.availableInsertSlots, 0);
  assert.equal(busyByName.get("worker-a")?.availableInsertSlots, 2);
  assert.equal(busy.some((snapshot) => snapshot.machine.toLowerCase() === "4090"), false);
});

test("launch args stay byte-identical until a concrete model or extra flag is requested", () => {
  const cwd = "/tmp/repo";
  for (const command of ["grok", "cursor-agent", "omp", "codex", "agy", "pi", "gemini", "opencode"]) {
    const spec = findCodingAgentAdapter(command);
    assert.ok(spec);
    const launched = buildCodingAgentLaunch(spec, "hello", cwd);
    assert.deepEqual(launched.cliArgs, spec.buildInteractiveArgs("hello", cwd));
  }
  const claude = findCodingAgentAdapter("claude");
  assert.ok(claude);
  const plainClaude = buildCodingAgentLaunch(claude, "hello", cwd, { sessionId: "sid-1" });
  assert.deepEqual(plainClaude.cliArgs, ["-p", "--dangerously-skip-permissions", "--session-id", "sid-1", "hello"]);
  const modeled = buildCodingAgentLaunch(claude, "hello", cwd, { sessionId: "sid-1", modelId: " auto " });
  assert.deepEqual(modeled.cliArgs, plainClaude.cliArgs);
  const extraOnly = buildCodingAgentLaunch(claude, "hello", cwd, {
    sessionId: "sid-1",
    modelId: "auto",
    extraArgs: ["--effort", "low"],
  });
  assert.deepEqual(extraOnly.cliArgs, [
    "-p",
    "--dangerously-skip-permissions",
    "--session-id",
    "sid-1",
    "--effort",
    "low",
    "hello",
  ]);
  const withModel = buildCodingAgentLaunch(claude, "hello", cwd, {
    sessionId: "sid-1",
    modelId: "opus",
    extraArgs: ["--effort", "low", "--model", "other", "--effort"],
  });
  assert.deepEqual(withModel.cliArgs, [
    "-p",
    "--dangerously-skip-permissions",
    "--session-id",
    "sid-1",
    "--effort",
    "low",
    "--model",
    "opus",
    "hello",
  ]);
  const grok = findCodingAgentAdapter("grok");
  assert.ok(grok);
  assert.deepEqual(buildCodingAgentLaunch(grok, "hello", cwd, {
    modelId: "grok-4",
    extraArgs: ["--reasoning-effort", "xhigh", "--always-approve"],
  }).cliArgs, [
    "--always-approve",
    "--permission-mode",
    "bypassPermissions",
    "--sandbox",
    "disabled",
    "--no-plan",
    "--cwd",
    cwd,
    "--reasoning-effort",
    "xhigh",
    "--model",
    "grok-4",
    "hello",
  ]);
  const agy = findCodingAgentAdapter("agy");
  assert.ok(agy);
  const agyArgs = agy.buildInteractiveArgs("hello", cwd, { modelId: "gemini-3-pro", extraArgs: ["--model", "other"] });
  assert.equal(agyArgs.at(-2), "-i");
  assert.equal(agyArgs.at(-1), "hello");
  assert.deepEqual(agyArgs.filter((arg) => arg === "--model"), ["--model"]);
  assert.equal(agyArgs[agyArgs.indexOf("--model") + 1], "gemini-3-pro");
});
