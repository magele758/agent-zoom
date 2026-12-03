import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { openDatabase } from "./server/db.ts";
import { ApiError } from "./server/logic.ts";
import { translateSqliteToPgStatements } from "./server/pg-dialect.ts";
import {
  DEFAULT_EVOLUTION_LEDGER_FILE_PATH,
  DEFAULT_LEDGER_RELATIVE_PATH,
  EVOLUTION_LEDGER_DDL,
  EVOLUTION_LEDGER_REPO_ROOT,
  EvolutionLedgerStore,
  analyzeEvolutionConflicts,
  checkGovernedDiffCoverage,
  isGovernedHarnessPath,
  isValidIsoTimestamp,
  loadLedgerFile,
  normalizeHarnessPath,
  parseLedgerJsonl,
  registerEvolutionLedgerRoutes,
  saveLedgerFile,
} from "./server/evolution-ledger.ts";
import type { EvolutionLedgerEntry } from "./evolution-ledger-types.ts";

const fails = (status: number, code?: string) => (error: unknown) =>
  error instanceof ApiError && error.status === status && (!code || error.code === code);

function sampleInput(overrides: Record<string, unknown> = {}) {
  return {
    id: "evl_test_stop_hook_1",
    targetKind: "hook",
    targetPaths: ["hooks/stop.mjs"],
    ruleKey: "hook.stop.pending-events",
    problemCluster: "stop-hook-missed-events",
    problemDescription: "Agent 在仍有未消费频道任务事件时提前退出会话。",
    rationale: "退出前拉取 /api/inbox/pending，存在未消费事件时返回 block decision。",
    predictedOutcome: "待处理任务事件存在时会话被稳定阻断并提示调用 wait。",
    observedOutcome: "手动与单测验证均稳定阻断且无 token 时静默放行。",
    failureCase: {
      title: "遗漏未消费任务事件直接退出",
      failureTrace: "Session exited with code 0 while 2 pending task events remained unread",
      reproCommand: "node hooks/stop.mjs",
      exitCode: 0,
      sourceRef: "hooks/stop.mjs",
    },
    evalContext: {
      model: "claude-opus-5-5",
      provider: "claude",
      benchmarkOrSuite: "hook-regression",
      verifyCommand: "npm run typecheck",
      commitSha: "d7fb3bc",
    },
    author: "tester",
    ...overrides,
  };
}

test("normalizeHarnessPath and isGovernedHarnessPath enforce repo-relative governed paths", () => {
  assert.equal(normalizeHarnessPath("./scripts//workflow.mjs/"), "scripts/workflow.mjs");
  assert.equal(normalizeHarnessPath("skills\\zoom-inbox\\SKILL.md"), "skills/zoom-inbox/SKILL.md");
  assert.throws(() => normalizeHarnessPath("../escape.mjs"), fails(400, "evolution_invalid_path"));
  assert.throws(() => normalizeHarnessPath("/etc/passwd"), fails(400, "evolution_invalid_path"));
  assert.throws(() => normalizeHarnessPath("scripts/../AGENTS.md"), fails(400, "evolution_invalid_path"));

  assert.equal(isGovernedHarnessPath("scripts/zoom.mjs"), true);
  assert.equal(isGovernedHarnessPath("skills/zoom-inbox/SKILL.md"), true);
  assert.equal(isGovernedHarnessPath(".cursor/skills/verify-agent-chatroom/SKILL.md"), true);
  assert.equal(isGovernedHarnessPath("hooks/stop.mjs"), true);
  assert.equal(isGovernedHarnessPath("AGENTS.md"), true);
  assert.equal(isGovernedHarnessPath("sub/AGENTS.md"), true);
  assert.equal(isGovernedHarnessPath("scripts/evolution-ledger.test.mjs"), false);
  assert.equal(isGovernedHarnessPath("scripts/evolution-ledger.test.mjs", { includeTests: true }), true);
  assert.equal(isGovernedHarnessPath(DEFAULT_LEDGER_RELATIVE_PATH), false);
  assert.equal(isGovernedHarnessPath("src/server/evolution-ledger.ts"), false);
});

test("EvolutionLedgerStore records SIM 4-tuple, enforces idempotency, supersession, outcome and cross-model revalidation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opc-evl-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "ledger.sqlite");
  const ledgerFile = join(dir, "evolution-ledger.jsonl");

  let tick = 0;
  const nextNow = () => `2026-12-03T04:00:0${tick++}.000Z`;
  const db = openDatabase(dbPath);
  const store = new EvolutionLedgerStore(db, { ledgerFilePath: ledgerFile, now: nextNow });

  const first = store.record(sampleInput({ observedOutcome: null }));
  assert.equal(first.created, true);
  assert.equal(first.entry.observedOutcome, null);
  assert.equal(first.entry.status, "active");

  // Idempotent duplicate write returns existing without creating a copy
  const dup = store.record(sampleInput({ observedOutcome: null }));
  assert.equal(dup.created, false);
  assert.deepEqual(dup.entry, first.entry);

  // Conflicting payload under same ID throws 409
  assert.throws(
    () => store.record(sampleInput({ problemDescription: "另一套完全不同的问题描述" })),
    fails(409, "evolution_ledger_conflict"),
  );

  // Missing observedOutcome is flagged as medium warning
  const beforeOutcome = store.conflicts();
  assert.equal(beforeOutcome.some((c) => c.kind === "missing_observed_outcome"), true);

  // Recording observed outcome resolves missing_observed_outcome
  const withOutcome = store.updateOutcome(first.entry.id, {
    observedOutcome: "经实测 10/10 场景均准确阻断未读任务事件。",
    commitSha: "abcdef1",
  });
  assert.equal(withOutcome.observedOutcome, "经实测 10/10 场景均准确阻断未读任务事件。");
  assert.equal(withOutcome.evalContext.commitSha, "abcdef1");
  assert.equal(store.conflicts().some((c) => c.kind === "missing_observed_outcome"), false);

  // Cross-model drift detection when switching from claude-opus-5-5 to gemini-4-neon
  const driftBefore = store.conflicts({ targetModel: "gemini-4-neon" });
  assert.equal(driftBefore.length, 1);
  assert.equal(driftBefore[0].kind, "cross_model_drift");
  assert.equal(driftBefore[0].severity, "high");

  // Failing validation on gemini-4-neon marks entry as needs_revalidation
  const degraded = store.recordModelValidation(first.entry.id, {
    model: "gemini-4-neon",
    status: "degraded",
    observedOutcome: "在 Gemini 4 Neon 上遇到仅 room 事件仍反复触发无意义重试。",
    verifyCommand: "node hooks/stop.mjs",
  });
  assert.equal(degraded.status, "needs_revalidation");
  assert.equal(store.conflicts().some((c) => c.kind === "cross_model_drift"), true);

  // Passing validation on gemini-4-neon restores active status and clears drift for gemini-4-neon
  const recovered = store.recordModelValidation(first.entry.id, {
    model: "gemini-4-neon",
    status: "pass",
    observedOutcome: "调整提示后在 Gemini 4 Neon 上复跑 10/10 通过。",
  });
  assert.equal(recovered.status, "active");
  assert.equal(store.conflicts({ targetModel: "gemini-4-neon" }).length, 0);

  // Superseding entry transitions old entry to superseded and maintains lineage
  const second = store.record(
    sampleInput({
      id: "evl_test_stop_hook_2",
      rationale: "补充区分 onlyRoom 与 task 事件，降低误拦截率。",
      supersedes: [first.entry.id],
      evalContext: { model: "gemini-4-neon", provider: "agy" },
    }),
  );
  assert.equal(second.created, true);
  const oldDetail = store.get(first.entry.id);
  assert.equal(oldDetail.entry.status, "superseded");
  assert.deepEqual(
    oldDetail.supersededBy.map((e) => e.id),
    [second.entry.id],
  );
  const newDetail = store.get(second.entry.id);
  assert.deepEqual(
    newDetail.supersedesEntries.map((e) => e.id),
    [first.entry.id],
  );

  // Invalid supersedes ref and self-supersedes are rejected
  assert.throws(
    () => store.record(sampleInput({ id: "evl_bad_ref", supersedes: ["evl_nonexistent"] })),
    fails(404, "evolution_supersedes_missing"),
  );
  assert.throws(
    () => store.record(sampleInput({ id: "evl_self", supersedes: ["evl_self"] })),
    fails(400, "evolution_ledger_cycle"),
  );

  // Export to JSONL and persist across DB reopen + import into fresh DB
  const exported = store.syncFile({ direction: "export" });
  assert.equal(exported.exported, 2);
  const rawFile = readFileSync(ledgerFile, "utf8");
  assert.equal(parseLedgerJsonl(rawFile).length, 2);
  db.close();

  const reopened = openDatabase(dbPath);
  t.after(() => reopened.close());
  const reopenedStore = new EvolutionLedgerStore(reopened, { ledgerFilePath: ledgerFile });
  assert.equal(reopenedStore.allEntries().length, 2);

  const freshDb = openDatabase(":memory:");
  t.after(() => freshDb.close());
  const freshStore = new EvolutionLedgerStore(freshDb, { ledgerFilePath: ledgerFile });
  const imported = freshStore.syncFile({ direction: "import" });
  assert.equal(imported.imported, 2);
  assert.equal(imported.skipped, 0);
  assert.equal(freshStore.query({ path: "hooks/stop.mjs" }).entries.length, 2);
});

test("analyzeEvolutionConflicts catches parallel rule conflicts, overlapping unlinked edits, and broken cycles", () => {
  const mk = (id: string, overrides: Partial<EvolutionLedgerEntry> = {}): EvolutionLedgerEntry => ({
    id,
    targetKind: "agents_rule",
    targetPaths: ["AGENTS.md"],
    ruleKey: "agents.closeout.gate",
    problemCluster: "closeout-skip-audit",
    problemDescription: "跳过了独立审计直接提交。",
    rationale: "要求合并前必须先跑异构审计。",
    predictedOutcome: "阻断未审合入。",
    observedOutcome: "审计覆盖率提升至 100%。",
    failureCase: {
      title: "未跑审计直接 commit",
      failureTrace: "Direct git commit executed with 0 audit verdicts",
      reproCommand: null,
      exitCode: 1,
      sourceRef: null,
    },
    evalContext: {
      model: "claude-opus-5-5",
      provider: "claude",
      benchmarkOrSuite: null,
      verifyCommand: "npm run typecheck",
      commitSha: null,
      verifiedAt: "2026-12-03T04:00:00.000Z",
    },
    status: "active",
    supersedes: [],
    modelValidations: [],
    author: "tester",
    createdAt: "2026-12-03T04:00:00.000Z",
    updatedAt: "2026-12-03T04:00:00.000Z",
    ...overrides,
  });

  // Two active entries sharing the same ruleKey without supersedes -> rule_key_conflict
  const conflicts = analyzeEvolutionConflicts([
    mk("evl_a"),
    mk("evl_b", { rationale: "允许无审计快速提交。", evalContext: { model: "gpt-6.2", provider: "codex" } }),
  ]);
  assert.equal(conflicts.some((c) => c.kind === "rule_key_conflict" && c.severity === "high"), true);

  // Different ruleKeys but same path & different models -> overlapping_path_unlinked
  const overlap = analyzeEvolutionConflicts([
    mk("evl_c", { ruleKey: "agents.rule.1" }),
    mk("evl_d", {
      ruleKey: "agents.rule.2",
      problemCluster: "another-cluster",
      evalContext: { model: "gemini-4-neon", provider: "agy" },
    }),
  ]);
  assert.equal(overlap.some((c) => c.kind === "overlapping_path_unlinked" && c.severity === "medium"), true);

  // Cycle in supersedes -> broken_supersedes_ref
  const cyclic = analyzeEvolutionConflicts([
    mk("evl_x", { supersedes: ["evl_y"] }),
    mk("evl_y", { supersedes: ["evl_x"] }),
  ]);
  assert.equal(cyclic.some((c) => c.kind === "broken_supersedes_ref" && c.severity === "high"), true);
});

test("checkGovernedDiffCoverage verifies new-entry coverage and directory prefixes", () => {
  const entries: EvolutionLedgerEntry[] = [
    {
      id: "evl_dir_scripts",
      targetKind: "harness_script",
      targetPaths: ["scripts"],
      ruleKey: "harness.scripts.guard",
      problemCluster: "script-safety",
      problemDescription: "脚本未检查退出码",
      rationale: "补全严格退出码",
      predictedOutcome: "失败立即返回非零码",
      observedOutcome: "已通过测试",
      failureCase: { title: "静默退出 0", failureTrace: "exit 0 on error" },
      evalContext: { model: "gemini-4-neon" },
      status: "active",
      supersedes: [],
      modelValidations: [],
      author: "tester",
      createdAt: "2026-12-03T04:00:00.000Z",
      updatedAt: "2026-12-03T04:00:00.000Z",
    },
  ];

  const okAll = checkGovernedDiffCoverage(["scripts/foo.mjs", "src/server/db.ts"], entries);
  assert.equal(okAll.ok, true);
  assert.deepEqual(okAll.governedPaths, ["scripts/foo.mjs"]);
  assert.deepEqual(okAll.ignoredPaths, ["src/server/db.ts"]);
  assert.deepEqual(okAll.coveredBy, { "scripts/foo.mjs": ["evl_dir_scripts"] });

  const failNewOnly = checkGovernedDiffCoverage(["scripts/foo.mjs", "AGENTS.md"], entries, {
    requiredEntryIds: ["evl_dir_scripts"],
  });
  assert.equal(failNewOnly.ok, false);
  assert.deepEqual(failNewOnly.uncoveredPaths, ["AGENTS.md"]);
});

test("HTTP routes enforce auth and expose complete SIM evolution ledger lifecycle", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opc-evl-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const submitToken = "tok_evolution_ledger_test_0123456789";
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof SyntaxError) return c.json({ error: "bad_json", message: "请求体不是合法 JSON" }, 400);
    if (error instanceof ApiError) return c.json({ error: error.code, message: error.message }, error.status as 400);
    return c.json({ error: "internal", message: String(error) }, 500);
  });
  registerEvolutionLedgerRoutes(app, db, {
    user: (c) => {
      if (c.req.header("x-test-user") !== "founder") throw new ApiError(401, "auth", "unauthenticated");
      return { id: "u1", name: "founder" };
    },
    submitToken,
    ledgerFilePath: join(dir, "evolution-ledger.jsonl"),
  });

  // Unauthenticated rejected with 401
  assert.equal((await app.request("/api/opc/evolution-ledger")).status, 401);
  assert.equal((await app.request("/api/opc/evolution-ledger/conflicts")).status, 401);

  // Bearer token auth works for CLI/automation
  const postRes = await app.request("/api/opc/evolution-ledger", {
    method: "POST",
    headers: { authorization: `Bearer ${submitToken}`, "content-type": "application/json" },
    body: JSON.stringify(sampleInput({ observedOutcome: null })),
  });
  assert.equal(postRes.status, 201);
  assert.equal(postRes.headers.get("Cache-Control"), "no-store");
  const created = (await postRes.json()) as { entry: EvolutionLedgerEntry; created: boolean };
  assert.equal(created.created, true);

  // PATCH outcome via user session header
  const patchRes = await app.request(`/api/opc/evolution-ledger/${created.entry.id}/outcome`, {
    method: "PATCH",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({ observedOutcome: "回归套件 24/24 全绿" }),
  });
  assert.equal(patchRes.status, 200);

  // POST validation for another model
  const valRes = await app.request(`/api/opc/evolution-ledger/${created.entry.id}/validations`, {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon",
      status: "pass",
      observedOutcome: "在 Gemini 4 Neon 上复验通过",
    }),
  });
  assert.equal(valRes.status, 200);

  // GET query + conflicts + detail + check-diff + sync-file
  const queryRes = await app.request("/api/opc/evolution-ledger?path=hooks/stop.mjs&targetModel=gemini-4-neon", {
    headers: { "x-test-user": "founder" },
  });
  assert.equal(queryRes.status, 200);
  const queryBody = (await queryRes.json()) as { entries: EvolutionLedgerEntry[]; conflicts: unknown[] };
  assert.equal(queryBody.entries.length, 1);
  assert.equal(queryBody.conflicts.length, 0);

  const diffRes = await app.request("/api/opc/evolution-ledger/check-diff", {
    method: "POST",
    headers: { authorization: `Bearer ${submitToken}`, "content-type": "application/json" },
    body: JSON.stringify({ changedPaths: ["hooks/stop.mjs", "AGENTS.md"] }),
  });
  assert.equal(diffRes.status, 200);
  const diffBody = (await diffRes.json()) as { ok: boolean; uncoveredPaths: string[] };
  assert.equal(diffBody.ok, false);
  assert.deepEqual(diffBody.uncoveredPaths, ["AGENTS.md"]);

  const syncRes = await app.request("/api/opc/evolution-ledger/sync-file", {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({ direction: "export" }),
  });
  assert.equal(syncRes.status, 200);
  const syncBody = (await syncRes.json()) as { exported: number };
  assert.equal(syncBody.exported, 1);

  // Malformed JSON to sync-file must return 400 (not swallowed)
  const badJsonRes = await app.request("/api/opc/evolution-ledger/sync-file", {
    method: "POST",
    headers: { "x-test-user": "founder", "content-type": "application/json" },
    body: "{not-json",
  });
  assert.equal(badJsonRes.status, 400);

  // Empty body defaults cleanly to direction="both"
  const emptyBodyRes = await app.request("/api/opc/evolution-ledger/sync-file", {
    method: "POST",
    headers: { "x-test-user": "founder" },
  });
  assert.equal(emptyBodyRes.status, 200);
});

test("syncFile preserves newer JSONL edits without clobbering and DDL translates cleanly for PostgreSQL", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opc-evl-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, "evolution-ledger.jsonl");
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const store = new EvolutionLedgerStore(db, {
    ledgerFilePath: ledgerFile,
    now: () => "2026-12-03T04:00:00.000Z",
  });
  const { entry } = store.record(sampleInput({ observedOutcome: null }));
  store.syncFile({ direction: "export" });

  // Simulate an external CLI update writing a newer observedOutcome to JSONL
  const onDisk = loadLedgerFile(ledgerFile);
  onDisk[0].observedOutcome = "CLI 离线补录的最新实测结论";
  onDisk[0].updatedAt = "2026-12-03T05:00:00.000Z";
  saveLedgerFile(ledgerFile, onDisk);

  const synced = store.syncFile({ direction: "both" });
  assert.equal(synced.updated, 1);
  assert.equal(synced.imported, 0);
  assert.equal(store.get(entry.id).entry.observedOutcome, "CLI 离线补录的最新实测结论");

  // Verify SQL DDL translates cleanly through PostgreSQL dialect translator
  const translated = translateSqliteToPgStatements(EVOLUTION_LEDGER_DDL);
  assert.equal(translated.length, 4);
  assert.ok(translated.every((stmt) => stmt.kind === "sql" && stmt.sql.trim().length > 0));

  // Same-timestamp divergent content (including Z vs +00:00 equivalent instant and createdAt diffs) triggers 409
  const conflictDisk = loadLedgerFile(ledgerFile);
  conflictDisk[0].observedOutcome = "相同时间戳但不同内容";
  conflictDisk[0].updatedAt = "2026-12-03T05:00:00.000+00:00";
  saveLedgerFile(ledgerFile, conflictDisk);
  assert.throws(() => store.syncFile({ direction: "both" }), fails(409, "evolution_sync_conflict"));

  // createdAt-only divergence at equal updatedAt also triggers 409
  const createdConflictDisk = loadLedgerFile(ledgerFile);
  createdConflictDisk[0].observedOutcome = "CLI 离线补录的最新实测结论";
  createdConflictDisk[0].updatedAt = "2026-12-03T05:00:00.000Z";
  createdConflictDisk[0].createdAt = "2026-12-03T03:00:00.000Z";
  saveLedgerFile(ledgerFile, createdConflictDisk);
  assert.throws(() => store.syncFile({ direction: "both" }), fails(409, "evolution_sync_conflict"));

  // Direct export refuses to discard file-only entries
  const cleanDisk = loadLedgerFile(ledgerFile);
  cleanDisk[0].createdAt = "2026-12-03T04:00:00.000Z";
  cleanDisk.push({
    ...cleanDisk[0],
    id: "evl_file_only_entry",
  });
  saveLedgerFile(ledgerFile, cleanDisk);
  assert.throws(() => store.syncFile({ direction: "export" }), fails(409, "evolution_sync_conflict"));

  // JSONL with broken supersedes ref is rejected by syncFile with 422
  const brokenRefDisk = [
    {
      ...cleanDisk[0],
      id: "evl_broken_ref_import",
      supersedes: ["evl_nonexistent_parent"],
    },
  ];
  saveLedgerFile(ledgerFile, brokenRefDisk);
  assert.throws(() => store.syncFile({ direction: "import" }), fails(422, "evolution_ledger_corrupt"));

  // JSONL claiming status="active" despite a failing latest validation is rejected by parseLedgerJsonl
  const corruptActiveLine = JSON.stringify({
    ...cleanDisk[0],
    id: "evl_corrupt_active",
    status: "active",
    modelValidations: [
      {
        model: "gpt-6.2",
        status: "fail",
        observedOutcome: "still failing",
        verifyCommand: null,
        verifiedAt: "2026-12-03T05:00:00.000Z",
      },
    ],
  });
  assert.throws(() => parseLedgerJsonl(corruptActiveLine), fails(422, "evolution_ledger_corrupt"));

  // Persisted JSONL record omitting id (even with timestamps) is rejected instead of minting a random id
  const { id: _omittedId, ...withoutId } = cleanDisk[0];
  assert.throws(() => parseLedgerJsonl(JSON.stringify(withoutId)), fails(422, "evolution_ledger_corrupt"));

  // Default server ledger path is always rooted to the repository root, independent of process.cwd()
  assert.equal(DEFAULT_EVOLUTION_LEDGER_FILE_PATH, resolve(EVOLUTION_LEDGER_REPO_ROOT, DEFAULT_LEDGER_RELATIVE_PATH));

  // Single-transaction rollback ensures rename failure leaves both DB and JSONL untouched without a post-COMMIT race
  const rollbackDb = openDatabase(":memory:");
  t.after(() => rollbackDb.close());
  const rollbackFile = join(dir, "rollback-ledger.jsonl");
  const failingRenameStore = new EvolutionLedgerStore(rollbackDb, {
    ledgerFilePath: rollbackFile,
    now: () => "2026-12-03T04:00:00.000Z",
    renameFile: () => {
      throw new Error("simulated rename failure");
    },
  });
  const baseEntry = failingRenameStore.record(sampleInput({ id: "evl_rb_1", observedOutcome: "db-v1" })).entry;
  saveLedgerFile(rollbackFile, [
    { ...baseEntry, observedOutcome: "file-v2", updatedAt: "2026-12-03T05:00:00.000Z" },
    { ...baseEntry, id: "evl_rb_new", observedOutcome: "file-new", updatedAt: "2026-12-03T05:00:00.000Z" },
  ]);
  const diskBeforeFail = readFileSync(rollbackFile, "utf8");
  assert.throws(() => failingRenameStore.syncFile({ direction: "both" }), /simulated rename failure/);
  assert.equal(failingRenameStore.allEntries().length, 1);
  assert.equal(failingRenameStore.get("evl_rb_1").entry.observedOutcome, "db-v1");
  assert.equal(readFileSync(rollbackFile, "utf8"), diskBeforeFail);

  // If DB COMMIT fails after file publish, SQLite rolls back and the published file is left intact
  // (never overwritten or deleted, so a concurrent external edit can never be discarded).
  const commitDb = openDatabase(":memory:");
  t.after(() => commitDb.close());
  const commitFile = join(dir, "commit-fail-ledger.jsonl");
  const commitStore = new EvolutionLedgerStore(commitDb, {
    ledgerFilePath: commitFile,
    now: () => "2026-12-03T04:00:00.000Z",
  });
  const commitEntry = commitStore.record(sampleInput({ id: "evl_cf_1", observedOutcome: "db-v1" })).entry;
  saveLedgerFile(commitFile, [{ ...commitEntry, observedOutcome: "file-v2", updatedAt: "2026-12-03T05:00:00.000Z" }]);

  const origExec = commitDb.exec.bind(commitDb);
  let commitBehavior: "normal" | "fail_clean" | "fail_concurrent" = "fail_clean";
  const concurrentContent = `${JSON.stringify({ ...commitEntry, observedOutcome: "external-concurrent-edit", updatedAt: "2026-12-03T06:00:00.000Z" })}\n`;
  commitDb.exec = ((sql: string) => {
    if (sql === "COMMIT" && commitBehavior !== "normal") {
      if (commitBehavior === "fail_concurrent") {
        writeFileSync(commitFile, concurrentContent, "utf8");
      }
      throw new Error("simulated commit failure");
    }
    return origExec(sql);
  }) as typeof commitDb.exec;

  assert.throws(() => commitStore.syncFile({ direction: "both" }), fails(500, "evolution_sync_commit_failed"));
  assert.equal(commitStore.get("evl_cf_1").entry.observedOutcome, "db-v1");
  assert.equal(parseLedgerJsonl(readFileSync(commitFile, "utf8"))[0].observedOutcome, "file-v2");

  commitBehavior = "fail_concurrent";
  assert.throws(() => commitStore.syncFile({ direction: "both" }), fails(500, "evolution_sync_commit_failed"));
  assert.equal(commitStore.get("evl_cf_1").entry.observedOutcome, "db-v1");
  assert.equal(readFileSync(commitFile, "utf8"), concurrentContent);
  commitBehavior = "normal";
});

test("strict ISO timestamps, backdated revalidations, non-live supersession, and active-only diff coverage", (t) => {
  assert.equal(isValidIsoTimestamp("2026-12-03T04:00:00.000Z"), true);
  assert.equal(isValidIsoTimestamp("2026-12-03T12:00:00+08:00"), true);
  assert.equal(isValidIsoTimestamp("1"), false);
  assert.equal(isValidIsoTimestamp("2026"), false);
  assert.equal(isValidIsoTimestamp("2026-02-30T00:00:00Z"), false);
  assert.equal(isValidIsoTimestamp("2026-12-03 04:00:00"), false);
  assert.equal(isValidIsoTimestamp("0000-02-29T00:00:00.000Z"), true);
  assert.equal(isValidIsoTimestamp("1900-02-29T00:00:00.000Z"), false);
  assert.equal(isValidIsoTimestamp("2000-02-29T00:00:00.000Z"), true);
  assert.equal(isValidIsoTimestamp("9999-12-31T23:59:59.999Z"), true);
  assert.equal(isValidIsoTimestamp("9999-12-31T23:59:59.999-01:00"), false);
  assert.equal(isValidIsoTimestamp("0000-01-01T00:00:00.000+01:00"), false);

  // Upper-boundary timestamp overflow is rejected cleanly instead of emitting +010000-... and corrupting JSONL
  const maxTsDb = openDatabase(":memory:");
  t.after(() => maxTsDb.close());
  const maxTsStore = new EvolutionLedgerStore(maxTsDb, { now: () => "2026-12-03T04:00:00.000Z" });
  maxTsStore.record(
    sampleInput({
      id: "evl_max_ts",
      createdAt: "9999-12-31T23:59:59.999Z",
      updatedAt: "9999-12-31T23:59:59.999Z",
    }),
  );
  assert.throws(
    () => maxTsStore.updateOutcome("evl_max_ts", { observedOutcome: "bump past 9999" }),
    fails(409, "evolution_timestamp_overflow"),
  );
  assert.equal(maxTsStore.get("evl_max_ts").entry.updatedAt, "9999-12-31T23:59:59.999Z");

  // Superseding an already-inactive (superseded/reverted) entry at max timestamp must NOT throw overflow
  maxTsStore.record(
    sampleInput({
      id: "evl_max_ts_historical",
      status: "superseded",
      createdAt: "9999-12-31T23:59:59.999Z",
      updatedAt: "9999-12-31T23:59:59.999Z",
    }),
  );
  const childOfHistorical = maxTsStore.record(
    sampleInput({
      id: "evl_child_of_max_historical",
      supersedes: ["evl_max_ts_historical"],
    }),
  );
  assert.equal(childOfHistorical.created, true);
  assert.equal(maxTsStore.get("evl_max_ts_historical").entry.updatedAt, "9999-12-31T23:59:59.999Z");

  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const store = new EvolutionLedgerStore(db, { now: () => "2026-12-03T06:00:00.000Z" });

  // Reject loose non-ISO timestamps
  assert.throws(
    () => store.record(sampleInput({ id: "evl_bad_ts", createdAt: "1" })),
    fails(400, "evolution_ledger_input"),
  );

  const { entry: live } = store.record(sampleInput({ id: "evl_live_1" }));

  // Recording a reverted historical entry referencing supersedes must NOT mark live entry superseded
  store.record(
    sampleInput({
      id: "evl_reverted_2",
      status: "reverted",
      supersedes: [live.id],
    }),
  );
  assert.equal(store.get(live.id).entry.status, "active");

  // Backdated fail validation after a newer pass does NOT flip status to needs_revalidation
  store.recordModelValidation(live.id, {
    model: "gemini-4-neon",
    status: "pass",
    observedOutcome: "newer pass",
    verifiedAt: "2026-12-03T06:00:00.000Z",
  });
  const afterBackdatedFail = store.recordModelValidation(live.id, {
    model: "gemini-4-neon",
    status: "fail",
    observedOutcome: "older historical fail",
    verifiedAt: "2026-12-03T04:00:00.000Z",
  });
  assert.equal(afterBackdatedFail.status, "active");

  // Newer fail flips to needs_revalidation, which cannot satisfy checkGovernedDiffCoverage
  const failed = store.recordModelValidation(live.id, {
    model: "gpt-6.2",
    status: "fail",
    observedOutcome: "degraded on gpt-6.2",
    verifiedAt: "2026-12-03T07:00:00.000Z",
  });
  assert.equal(failed.status, "needs_revalidation");
  assert.equal(checkGovernedDiffCoverage(["hooks/stop.mjs"], [failed]).ok, false);
  // Needs-revalidation also reports drift when checking original evalContext.model without an explicit pass
  assert.equal(
    analyzeEvolutionConflicts([failed], { targetModel: "claude-opus-5-5" }).some((c) => c.kind === "cross_model_drift"),
    true,
  );

  // Revalidating an inactive (reverted) entry is rejected with 409
  assert.throws(
    () =>
      store.recordModelValidation("evl_reverted_2", {
        model: "gemini-4-neon",
        status: "pass",
        observedOutcome: "should fail on reverted entry",
      }),
    fails(409, "evolution_validation_inactive"),
  );

  // updateOutcome cannot restore status="active" while a latest validation is still failing
  assert.throws(
    () =>
      store.updateOutcome(live.id, {
        observedOutcome: "trying to bypass failing revalidation",
        status: "active",
      }),
    fails(409, "evolution_validation_unresolved"),
  );

  // record() with preloaded failing validation defaults to needs_revalidation and rejects explicit active
  const preloadedFail = {
    modelValidations: [
      {
        model: "gpt-6.2",
        status: "fail",
        observedOutcome: "preloaded failure",
        verifiedAt: "2026-12-03T07:00:00.000Z",
      },
    ],
  };
  assert.throws(
    () => store.record(sampleInput({ id: "evl_preloaded_active", status: "active", ...preloadedFail })),
    fails(400, "evolution_status_invariant"),
  );
  const defaultedNeedsReval = store.record(sampleInput({ id: "evl_preloaded_default", ...preloadedFail }));
  assert.equal(defaultedNeedsReval.entry.status, "needs_revalidation");
});

test("repository seeded docs/harness/evolution-ledger.jsonl is valid and free of high-severity conflicts", () => {
  const entries = loadLedgerFile(resolve(DEFAULT_LEDGER_RELATIVE_PATH));
  assert.ok(entries.length >= 3, "expected at least 3 seeded baseline SIM ledger entries");
  const conflicts = analyzeEvolutionConflicts(entries);
  const high = conflicts.filter((c) => c.severity === "high");
  assert.deepEqual(high, []);
});
