import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ResourcesDepartment } from "./domains/resources/index.ts";
import { OpcKernel } from "./kernel/index.ts";
import { DarkFactoryStore } from "./server/dark-factory.ts";
import {
  downgradeCloseoutWithoutVerify,
  HerdrDirectDispatchService,
} from "./server/herdr-direct-dispatch.ts";
import { ApiError } from "./server/logic.ts";
import { ProvidersStore } from "./server/providers.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";
import { UnifiedDispatchService } from "./server/unified-dispatch.ts";

test("closeout without a registered verify command cannot auto-merge", () => {
  const manual = downgradeCloseoutWithoutVerify(
    { closeoutMode: "auto_merge_push", protectedRepo: false, autoPush: true },
    "",
  );
  assert.equal(manual.closeoutMode, "manual");
  assert.equal(manual.autoPush, false);

  const protectedRepo = downgradeCloseoutWithoutVerify(
    { closeoutMode: "auto_merge", protectedRepo: true, autoPush: false },
    "  ",
  );
  assert.equal(protectedRepo.closeoutMode, "open_pr");

  const kept = downgradeCloseoutWithoutVerify(
    { closeoutMode: "auto_merge", protectedRepo: false, autoPush: false },
    "npm test",
  );
  assert.equal(kept.closeoutMode, "auto_merge");
});

test("freezeNonMainline rejects Herdr dispatch before any spawn and leaves the task open", async () => {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  kernel.registry.upsertMainline({
    id: "ml_dark_factory",
    name: "Agent 暗工厂与一人公司中枢",
    freezeNonMainline: true,
  });
  const providers = new ProvidersStore(db);
  const planning = new TaskPlanningStore(db, providers);
  const task = planning.createTask({
    project: "random-toy-repo",
    title: "非主线副作用",
    description: "不应创建工作区",
  });
  let execs = 0;
  const service = new HerdrDirectDispatchService({
    taskPlanning: planning,
    checkAdmission: (project, opts) => kernel.registry.checkAdmission(project, opts),
    execFn: async () => {
      execs += 1;
      return { stdout: "", stderr: "" };
    },
  });
  await assert.rejects(
    () => service.dispatchTask(task.id),
    (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "mainline_frozen",
  );
  assert.equal(execs, 0);
  assert.equal(planning.getTask(task.id).status, task.status);
  db.close();
});

test("ledger spend over the cap rejects a new attempt and files a CEO decision", async () => {
  const root = mkdtempSync(join(tmpdir(), "opc-p0-budget-"));
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  const providers = new ProvidersStore(db);
  providers.update({
    system: { maxConcurrentAgents: 1, agentLogDir: join(root, "logs"), protectedPaths: [] },
  });
  const factory = new DarkFactoryStore(db, providers, {
    worktreeBase: join(root, "wt"),
    defaultRepoRoot: root,
  });
  const names = new Set(
    (db.prepare("PRAGMA table_info(opc_agent_runs)").all() as Array<{ name?: string }>).map((col) => col.name),
  );
  if (!names.has("cost_source")) {
    db.exec("ALTER TABLE opc_agent_runs ADD COLUMN cost_source TEXT NOT NULL DEFAULT 'unknown'");
    names.add("cost_source");
  }
  const planning = new TaskPlanningStore(db, providers);
  const task = planning.createTask({
    project: "opc-os",
    title: "超预算再派发",
    verifyCommand: "true",
    metadata: { budgetUsd: 1 },
  });
  const row: Record<string, string | number> = {
    id: "run_ledger_old",
    task_id: task.id,
    task_title: "old",
    task_description: "",
    project: "opc-os",
    agent_id: "agent-1",
    agent_name: "agent",
    status: "completed",
    token_used: 10,
    cost_usd: 9,
    retry_count: 0,
    changed_files: "[]",
    protected_violations: "[]",
    auto_create_pr: 0,
    verify_command: "",
    reference_repos_json: "[]",
    cost_source: "ledger",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const cols = Object.keys(row).filter((key) => names.has(key));
  db.prepare(
    `INSERT INTO opc_agent_runs (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
  ).run(...cols.map((key) => row[key]));

  const unified = new UnifiedDispatchService({
    db,
    kernel,
    taskPlanning: planning,
    darkFactory: factory,
    resources: {} as ResourcesDepartment,
  });
  let spawns = 0;
  const original = factory.dispatch.bind(factory);
  factory.dispatch = ((raw, key) => {
    spawns += 1;
    return original(raw, key);
  }) as typeof factory.dispatch;

  await assert.rejects(
    () => unified.dispatchExistingTask(task.id),
    (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "budget_exceeded",
  );
  assert.equal(spawns, 0);
  const pending = kernel.decisions.list({ status: "pending", domain: "factory" });
  assert.ok(pending.some((packet) => packet.kind === "budget_cap"));
  await factory.dispose();
  db.close();
  rmSync(root, { recursive: true, force: true });
});
