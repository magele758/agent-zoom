import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import type { FleetNodeSummary, PipelineConcurrencySnapshot } from "./execution-pipeline-types.ts";
import {
  DEFAULT_QUEUE_LOAD_FEEDER_CONFIG,
  type QueueLoadFeederConfig,
  type QueueLoadFeederStatusView,
  type QueueLoadFeederTickResult,
} from "./queue-load-feeder-types.ts";
import { buildMachineLoadSnapshots, probeLocalMachineLoad } from "./server/machine-load-probe.ts";
import { isWithinFeederWindow, QueueLoadAutoFeederService, registerQueueLoadFeederRoutes } from "./server/queue-load-feeder.ts";
import type { PlanningTask } from "./task-planning-types.ts";

const MIB = 1024 * 1024;
const CLOCK = "2026-12-03T15:00:00.000Z";
const BASE = "/api/opc/pipeline/queue-feeder";
const DRY_RUN = { trigger: "manual", dryRun: true } as const;
const LIVE_RUN = { trigger: "manual", dryRun: false } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function linuxLoad(availableMb: number, load1 = 1) {
  return probeLocalMachineLoad({
    platform: "linux",
    loadavg: () => [load1, 0, 0],
    cpus: () => Array.from({ length: 8 }),
    totalmem: () => 16_384 * MIB,
    freemem: () => 256 * MIB,
    readFileFn: (file) => {
      assert.equal(file, "/proc/meminfo");
      return `MemTotal: 16777216 kB\nMemFree: 262144 kB\nMemAvailable: ${availableMb * 1024} kB\n`;
    },
    now: () => new Date(CLOCK),
  });
}

function concurrency(activeCount = 0, queuedCount = 0): PipelineConcurrencySnapshot {
  return {
    settings: { defaultMaxConcurrent: 6, perMachineLimits: {}, updatedAt: CLOCK },
    totalActive: activeCount,
    totalQueued: queuedCount,
    machines: [{ machine: "local", limit: 6, activeCount, queuedCount, availableSlots: 6 - activeCount, isCustomLimit: false }],
  };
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
    load1: 3,
    ncpu: 8,
    memFreeMb: 4096,
    gpus: [],
    availableClis: ["codex"],
    activeHflowJobs: 0,
    ...input,
  };
}

function task(
  id: string,
  repoPath: string,
  input: Partial<PlanningTask> = {},
  pipeline: Record<string, unknown> = {},
): PlanningTask {
  const { metadata, ...fields } = input;
  return {
    id,
    project: `fixture/${id}`,
    parentId: null,
    title: `修复 ${id} 的错误提示`,
    description: "补齐失败响应的错误信息",
    type: "task",
    status: "todo",
    priority: 5,
    tags: [],
    dueAt: null,
    assigneeType: "human",
    assigneeId: null,
    assigneeName: null,
    pomodoroCount: 0,
    energyLevel: null,
    sourceRef: null,
    latestRunId: null,
    prUrl: null,
    tokenUsed: 0,
    costUsd: 0,
    dependsOn: [],
    snoozedUntil: null,
    verifyCommand: "npm test",
    mainlineId: null,
    assetId: null,
    createdAt: CLOCK,
    updatedAt: CLOCK,
    completedAt: null,
    ...fields,
    metadata: {
      pipeline: { resolvedRepoPath: repoPath, complexity: "simple", ...pipeline },
      triage: { status: "verified" },
      ...metadata,
    },
  };
}

function fixture(t: TestContext, overrides: Partial<ConstructorParameters<typeof QueueLoadAutoFeederService>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opc-queue-feeder-"));
  const db = new DatabaseSync(":memory:");
  const tasks: PlanningTask[] = [];
  const calls: Array<{ taskId: string; herdrFlow: { isolation: "worktree" | "auto"; host: string } }> = [];
  const dependencies: ConstructorParameters<typeof QueueLoadAutoFeederService>[0] = {
    db,
    listTasks: () => tasks,
    getMachineSnapshots: (config) => buildMachineLoadSnapshots({ config, local: linuxLoad(8192), fleetNodes: [], concurrency: concurrency() }),
    dispatchTask: (taskId, { herdrFlow }) => {
      calls.push({ taskId, herdrFlow });
      const selected = tasks.find((item) => item.id === taskId);
      if (selected) selected.status = "in_progress";
      return { queued: true, dispatch: { status: "queued" } };
    },
    now: () => new Date(CLOCK),
    ...overrides,
  };
  const service = new QueueLoadAutoFeederService(dependencies);
  t.after(() => {
    service.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    db,
    tasks,
    calls,
    service,
    reopen: () => new QueueLoadAutoFeederService(dependencies),
    gitRepo(name: string) {
      const path = join(dir, name);
      execFileSync("git", ["init", "--quiet", path]);
      return path;
    },
  };
}

test("Shanghai night window includes 22:00 and excludes 08:00 across midnight", () => {
  const config = DEFAULT_QUEUE_LOAD_FEEDER_CONFIG;
  for (const [time, included] of [
    ["2026-12-03T21:59:00+08:00", false],
    ["2026-12-03T22:00:00+08:00", true],
    ["2026-12-04T00:00:00+08:00", true],
    ["2026-12-04T07:59:59+08:00", true],
    ["2026-12-04T08:00:00+08:00", false],
  ] as const) {
    assert.equal(isWithinFeederWindow(config, new Date(time)), included, time);
    assert.equal(isWithinFeederWindow({ ...config, scheduleMode: "all_day" }, new Date(time)), true);
  }
});

test("Darwin probes 16 KiB pages, includes reclaimable pages, and respects memory pressure", () => {
  function sample(percentage: number) {
    const commands: Array<[string, readonly string[]]> = [];
    const observed = probeLocalMachineLoad({
      platform: "darwin",
      loadavg: () => [4, 0, 0],
      cpus: () => Array.from({ length: 8 }),
      totalmem: () => 16_384 * MIB,
      freemem: () => 100 * MIB,
      execFn: (file, args) => {
        commands.push([file.split("/").at(-1)!, args]);
        return file.endsWith("memory_pressure")
          ? `System-wide memory free percentage: ${percentage}%\n`
          : `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 32768.\nPages inactive: 163840.\nPages speculative: 65536.\nPages wired down: 300000.\n`;
      },
      now: () => new Date(CLOCK),
    });
    assert.deepEqual(commands, [["memory_pressure", ["-Q"]], ["vm_stat", []]]);
    return observed;
  }

  const normal = sample(75);
  assert.equal(normal.cpuLoadRatio, 0.5);
  assert.equal(normal.memHeadroomMb, 4096);
  assert.equal(normal.memHeadroomRatio, 0.25);
  assert.equal(normal.memoryBasis, "darwin_vm_stat");

  const pressured = sample(10);
  assert.equal(pressured.memHeadroomMb, 1638.4);
  assert.equal(pressured.memoryBasis, "darwin_pressure");

  const fallback = probeLocalMachineLoad({
    platform: "darwin",
    totalmem: () => 4096 * MIB,
    freemem: () => 512 * MIB,
    execFn: () => { throw new Error("command unavailable"); },
  });
  assert.equal(fallback.memHeadroomMb, 512);
  assert.equal(fallback.memoryBasis, "os_freemem");
});

test("Linux favors MemAvailable and falls back to OS free memory when unavailable", () => {
  const available = linuxLoad(8192, 2);
  assert.equal(available.cpuLoadRatio, 0.25);
  assert.equal(available.memHeadroomMb, 8192);
  assert.equal(available.memHeadroomRatio, 0.5);
  assert.equal(available.memoryBasis, "linux_memavailable");

  const fallback = probeLocalMachineLoad({
    platform: "linux",
    totalmem: () => 4096 * MIB,
    freemem: () => 512 * MIB,
    readFileFn: () => { throw new Error("/proc is unavailable"); },
  });
  assert.equal(fallback.memHeadroomMb, 512);
  assert.equal(fallback.memoryBasis, "os_freemem");
});

test("machine snapshots fuse fleet telemetry with per-host capacity and machine allowlists", () => {
  const occupancy = concurrency(4, 1);
  occupancy.machines.push({ machine: "worker-a", limit: 2, activeCount: 1, queuedCount: 1, availableSlots: 1, isCustomLimit: true });
  const snapshots = buildMachineLoadSnapshots({
    config: { ...DEFAULT_QUEUE_LOAD_FEEDER_CONFIG, allowedMachines: ["local", "worker-a", "offline"] },
    local: linuxLoad(8192),
    fleetNodes: [
      fleetNode("worker-a"),
      fleetNode("offline", { online: false }),
      fleetNode("not-allowed"),
    ],
    concurrency: occupancy,
  });
  const machines = new Map(snapshots.map((snapshot) => [snapshot.machine, snapshot]));
  assert.equal(machines.get("local")?.availableInsertSlots, 1);
  const worker = machines.get("worker-a");
  assert.equal(worker?.cpuLoadRatio, 0.375);
  assert.equal(worker?.memHeadroomMb, 4096);
  assert.equal(worker?.source, "fleet_node");
  assert.equal(worker?.machineLimit, 2);
  assert.equal(worker?.activeCount, 1);
  assert.equal(worker?.queuedCount, 1);
  assert.equal(worker?.availableInsertSlots, 0);
  assert.ok(worker?.blockReasons.includes("queue_full"));
  assert.equal(machines.get("offline")?.availableInsertSlots, 0);
  assert.ok(machines.get("offline")?.blockReasons.includes("machine_offline"));
  assert.equal(machines.get("not-allowed")?.availableInsertSlots, 0);
  assert.ok(machines.get("not-allowed")?.blockReasons.includes("machine_not_allowed"));
});

test("an allowed local fleet alias admits automatically routed tasks to the local host", async (t) => {
  const fx = fixture(t, {
    getMachineSnapshots: (config) => buildMachineLoadSnapshots({
      config,
      local: linuxLoad(8192),
      fleetNodes: [fleetNode("local-mac", { isLocal: true, os: "darwin" })],
      concurrency: concurrency(),
    }),
  });
  fx.tasks.push(task("local-alias", fx.gitRepo("local-alias")));
  fx.service.updateConfig({ enabled: true, allowedMachines: ["local-mac"] });
  const result = await fx.service.tick(LIVE_RUN);
  assert.equal(result.machines[0]?.loadAdmissible, true);
  assert.deepEqual(result.enqueued.map((item) => item.taskId), ["local-alias"]);
  assert.equal(fx.calls[0]?.herdrFlow.host, "local");
});

test("high CPU and low memory block real dispatch with explicit machine reasons", async (t) => {
  let load = linuxLoad(8192, 7);
  const fx = fixture(t, {
    getMachineSnapshots: (config) => buildMachineLoadSnapshots({ config, local: load, fleetNodes: [], concurrency: concurrency() }),
  });
  fx.tasks.push(task("load-gated", fx.gitRepo("load-gated")));
  fx.service.updateConfig({ enabled: true });

  for (const reason of ["cpu_overloaded", "memory_pressured"] as const) {
    const result = await fx.service.tick(LIVE_RUN);
    assert.equal(result.machines[0]?.loadAdmissible, false);
    assert.equal(result.machines[0]?.availableInsertSlots, 0);
    assert.ok(result.machines[0]?.blockReasons.includes(reason));
    assert.ok(result.skipped.some((item) => item.taskId === "load-gated" && item.reason === reason));
    assert.deepEqual(result.enqueued, []);
    load = linuxLoad(1024);
  }
  assert.deepEqual(fx.calls, []);
});

test("scan excludes noise, snoozed items, design-stage tasks, parents, and unmet prerequisites", async (t) => {
  const fx = fixture(t);
  const repo = fx.gitRepo("filters");
  fx.tasks.push(
    task("section", repo, { title: "一、今日核心新变量" }),
    task("snoozed", repo, { snoozedUntil: "2026-12-05T00:00:00Z" }),
    task("designing", repo, { metadata: { design: { status: "await_signoff" } } }),
    task("parent", repo, { type: "epic" }),
    task("child", repo, { parentId: "parent", status: "done" }),
    task("done", repo, { status: "done" }),
    task("published", repo, { status: "published" }),
    task("blocked", repo, { dependsOn: ["missing"] }),
    task("ready", repo, { title: "1. 修复详情页缓存过期", dependsOn: ["done", "published"], snoozedUntil: "2026-12-02T00:00:00Z" }),
  );
  const result = await fx.service.tick(DRY_RUN);
  const reasons = new Map(result.skipped.map((item) => [item.taskId, item.reason]));
  assert.equal(reasons.get("section"), "noise_title");
  assert.equal(reasons.get("snoozed"), "snoozed");
  assert.equal(reasons.get("designing"), "not_todo");
  assert.equal(reasons.get("parent"), "epic_or_parent");
  assert.equal(reasons.get("blocked"), "dependency_blocked");
  assert.deepEqual(result.proposed.map((item) => item.taskId), ["ready"]);
});

test("opt-in defaults to verified only and preserves explicit opt-outs", async (t) => {
  const fx = fixture(t);
  const missingGit = join(fx.dir, "plain-directory");
  mkdirSync(missingGit);
  fx.tasks.push(
    task("explicit", fx.gitRepo("explicit"), { metadata: { triage: { status: "unreviewed" } } }, { autoQueue: true }),
    task("verified", fx.gitRepo("verified"), { metadata: { triage: { status: "verified" } } }),
    task("opt-out", fx.gitRepo("opt-out"), { metadata: { triage: { status: "verified" } } }, { autoQueue: false }),
    task("ordinary", fx.gitRepo("ordinary"), { metadata: { triage: { status: "unreviewed" } } }),
    task("non-git", missingGit),
  );
  assert.equal(fx.service.getConfig().optInMode, "verified_only");
  const defaults = await fx.service.tick(DRY_RUN);
  assert.deepEqual(defaults.proposed.map((item) => item.taskId), ["explicit", "verified"]);
  assert.ok(defaults.skipped.some((item) => item.taskId === "ordinary" && item.reason === "not_verified"));
  assert.ok(defaults.skipped.some((item) => item.taskId === "non-git" && item.reason === "repo_unresolved"));
  fx.service.updateConfig({ maxQueuedPerMachine: 8, maxEnqueuePerTick: 8 });
  for (const [optInMode, expected] of [
    ["explicit_only", ["explicit"]],
    ["verified_only", ["explicit", "verified"]],
    ["all_ready", ["explicit", "ordinary", "verified"]],
  ] as const) {
    fx.service.updateConfig({ optInMode });
    const result = await fx.service.tick(DRY_RUN);
    assert.deepEqual(result.proposed.map((item) => item.taskId), expected);
    assert.ok(result.skipped.some((item) => item.taskId === "opt-out" && item.reason === "opt_out"));
    if (optInMode === "all_ready") {
      assert.ok(result.skipped.some((item) => item.taskId === "non-git" && item.reason === "repo_unresolved"));
    }
  }
});

test("all_ready excludes blocked triage, unverified signals and tasks bound to paused repositories", async (t) => {
  const fx = fixture(t, { isTaskRepoPaused: (task) => task.assetId === "paused-repo" });
  const blocked = ["needs_scope", "rejected", "triaging", "blocked"];
  const unreviewed = { triage: { status: "unreviewed" } };
  fx.tasks.push(
    ...blocked.map((status) => task(status, fx.gitRepo(status), { metadata: { triage: { status } } }, { autoQueue: true })),
    task("raw-signal", fx.gitRepo("raw-signal"), { sourceRef: "signal://raw", metadata: unreviewed }),
    task("paused", fx.gitRepo("paused"), { assetId: "paused-repo" }, { autoQueue: true }),
    task("verified-signal", fx.gitRepo("verified-signal"), { sourceRef: "signal://verified" }),
    task("explicit-signal", fx.gitRepo("explicit-signal"), {
      sourceRef: "signal://explicit", metadata: unreviewed,
    }, { autoQueue: true }),
    task("ordinary", fx.gitRepo("ordinary"), { metadata: unreviewed }),
  );
  fx.service.updateConfig({ enabled: true, optInMode: "all_ready", maxEnqueuePerTick: 6, maxQueuedPerMachine: 6 });
  const result = await fx.service.tick(LIVE_RUN);
  assert.deepEqual(result.enqueued.map((item) => item.taskId), ["explicit-signal", "ordinary", "verified-signal"]);
  const reasons = new Map(result.skipped.map((item) => [item.taskId, item.reason]));
  for (const id of [...blocked, "raw-signal", "paused"]) assert.equal(reasons.get(id), "not_verified", id);
});

test("occupied repositories block aliases by canonical path or normalized key", async (t) => {
  const fx = fixture(t);
  const repo = fx.gitRepo("busy");
  const alias = join(fx.dir, "busy-alias");
  symlinkSync(repo, alias, "dir");
  const alternateCheckout = fx.gitRepo("busy-second-checkout");
  fx.tasks.push(
    task("running", repo, { status: "in_progress" }, { repoKey: "Fixture/Shared.git/" }),
    task("alias-path", alias),
    task("alias-key", alternateCheckout, {}, { repoKey: "fixture/shared" }),
    task("independent", fx.gitRepo("independent")),
  );
  const result = await fx.service.tick(DRY_RUN);
  assert.deepEqual(result.proposed.map((item) => item.taskId), ["independent"]);
  assert.deepEqual(result.skipped.filter((item) => item.reason === "repo_busy").map((item) => item.taskId).sort(), ["alias-key", "alias-path"]);
});

test("dry run and live tick share priority and capacity selection while only live persists receipts", async (t) => {
  const fx = fixture(t);
  const sharedRepo = fx.gitRepo("shared");
  fx.tasks.push(
    task("later", fx.gitRepo("later")),
    task("same-repo", sharedRepo, { priority: 8 }),
    task("b-by-id", fx.gitRepo("b-by-id"), { createdAt: "2026-12-01T00:00:00Z" }),
    task("first", sharedRepo, { priority: 9 }),
    task("a-by-id", fx.gitRepo("a-by-id"), { createdAt: "2026-12-01T00:00:00Z" }),
  );
  fx.service.updateConfig({ enabled: true, maxEnqueuePerTick: 3, maxQueuedPerMachine: 2, defaultIsolation: "auto" });
  const preview = await fx.service.tick(DRY_RUN);
  assert.deepEqual(preview.proposed.map((item) => item.taskId), ["first", "a-by-id"]);
  assert.deepEqual(preview.enqueued, []);
  assert.deepEqual(fx.calls, []);
  assert.ok(fx.tasks.every((item) => item.status === "todo"));
  assert.equal(fx.service.getLastTick(), null);

  fx.service.updateConfig({ maxEnqueuePerTick: 1 });
  assert.deepEqual((await fx.service.tick(DRY_RUN)).proposed.map((item) => item.taskId), ["first"]);
  fx.service.updateConfig({ maxEnqueuePerTick: 3 });

  const live = await fx.service.tick(LIVE_RUN);
  assert.deepEqual(live.enqueued.map(({ taskId, queued, dispatchStatus }) => ({ taskId, queued, dispatchStatus })), [
    { taskId: "first", queued: true, dispatchStatus: "queued" },
    { taskId: "a-by-id", queued: true, dispatchStatus: "queued" },
  ]);
  assert.deepEqual(fx.calls, ["first", "a-by-id"].map((taskId) => ({ taskId, herdrFlow: { isolation: "auto", host: "local" } })));
  assert.deepEqual(fx.reopen().getLastTick(), live);
  assert.deepEqual(fx.reopen().getConfig(), fx.service.getConfig());
  await fx.service.tick(DRY_RUN);
  assert.deepEqual(fx.service.getLastTick(), live);
});

test("live tick observes enabled and window gates, and an explicit saved false beats the environment default", async (t) => {
  const oldValue = process.env.OPC_QUEUE_FEEDER_ENABLED;
  t.after(() => {
    if (oldValue === undefined) delete process.env.OPC_QUEUE_FEEDER_ENABLED;
    else process.env.OPC_QUEUE_FEEDER_ENABLED = oldValue;
  });
  process.env.OPC_QUEUE_FEEDER_ENABLED = "1";
  const fx = fixture(t, { now: () => new Date("2026-12-03T13:59:00Z") });
  fx.tasks.push(task("window-gated", fx.gitRepo("window-gated")));

  assert.equal(fx.service.getConfig().enabled, true);
  const outside = await fx.service.tick(LIVE_RUN);
  assert.equal(outside.inScheduleWindow, false);
  assert.ok(outside.skipped.some((item) => item.reason === "outside_window"));
  fx.service.updateConfig({ enabled: false, scheduleMode: "all_day" });
  assert.equal(fx.reopen().getConfig().enabled, false);
  const disabled = await fx.service.tick(LIVE_RUN);
  assert.ok(disabled.skipped.some((item) => item.reason === "disabled"));
  assert.deepEqual(fx.calls, []);
  assert.deepEqual((await fx.service.tick(DRY_RUN)).proposed.map((item) => item.taskId), ["window-gated"]);
});

for (const reason of ["disabled", "outside_window", "opt_out", "not_todo", "repo_busy", "queue_full"] as const) {
  test(`live tick rechecks ${reason} after waiting for machine telemetry`, { timeout: 5000 }, async (t) => {
    const sampling = deferred<void>();
    const finishSample = deferred<void>();
    let now = new Date(CLOCK);
    let occupied = concurrency();
    let blocked = false;
    const fx = fixture(t, {
      now: () => now,
      listTasks: () => fx.tasks.map((item) => structuredClone(item)),
      getMachineSnapshots: async (config) => {
        const snapshot = buildMachineLoadSnapshots({ config, local: linuxLoad(8192), fleetNodes: [], concurrency: occupied });
        if (blocked) return snapshot;
        blocked = true;
        sampling.resolve();
        await finishSample.promise;
        return snapshot;
      },
    });
    const repo = fx.gitRepo("telemetry-race");
    fx.tasks.push(task("candidate", repo));
    fx.service.updateConfig({ enabled: true });
    const tick = fx.service.tick(LIVE_RUN);
    try {
      await sampling.promise;
      switch (reason) {
        case "disabled": fx.service.updateConfig({ enabled: false }); break;
        case "outside_window": now = new Date("2026-12-04T00:00:00Z"); break;
        case "opt_out": fx.tasks[0] = task("candidate", repo, {}, { autoQueue: false }); break;
        case "not_todo": fx.tasks[0] = task("candidate", repo, { status: "in_progress" }); break;
        case "repo_busy": fx.tasks.push(task("new-occupant", repo, { status: "in_progress" })); break;
        case "queue_full": occupied = concurrency(5, 1); break;
      }
    } finally {
      finishSample.resolve();
      await tick;
    }
    const result = await tick;
    assert.deepEqual(fx.calls, []);
    assert.deepEqual(result.enqueued, []);
    if (reason !== "not_todo") assert.ok(result.skipped.some((item) => item.reason === reason));
    if (reason === "outside_window") assert.equal(result.inScheduleWindow, false);
    if (reason === "not_todo") assert.equal(result.scannedCount, 0);
  });
}

test("each dispatch rechecks candidate edits, repository occupancy and machine slots", { timeout: 5000 }, async (t) => {
  const firstStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  let occupied = concurrency();
  const launchRepos = new Map<string, string>();
  const attempted: string[] = [];
  const fx = fixture(t, {
    listTasks: () => fx.tasks.map((item) => structuredClone(item)),
    getLaunchReservationRepo: (taskId) => launchRepos.get(taskId),
    getMachineSnapshots: () => (config) =>
      buildMachineLoadSnapshots({ config, local: linuxLoad(8192), fleetNodes: [], concurrency: occupied }),
    dispatchTask: async (taskId) => {
      attempted.push(taskId);
      if (taskId === "first") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return { queued: true, dispatch: { status: "queued" } };
    },
  });
  const optOut = fx.gitRepo("opt-out-round");
  const busy = fx.gitRepo("busy-round");
  const changed = fx.gitRepo("status-round");
  const alias = join(fx.dir, "busy-round-alias");
  symlinkSync(busy, alias, "dir");
  fx.tasks.push(
    task("first", fx.gitRepo("first-round"), { priority: 9 }),
    task("opt-out", optOut),
    task("occupied", busy),
    task("status-changed", changed),
    task("slots", fx.gitRepo("slots-round")),
  );
  fx.service.updateConfig({ enabled: true, maxEnqueuePerTick: 5, maxQueuedPerMachine: 5 });

  const tick = fx.service.tick(LIVE_RUN);
  try {
    await Promise.race([firstStarted.promise, tick.then(() => assert.fail("Tick completed without dispatching"))]);
    fx.tasks[1] = task("opt-out", optOut, {}, { autoQueue: false });
    fx.tasks[3] = task("status-changed", changed, { status: "done" });
    fx.tasks.push(task("new-occupant", alias));
    launchRepos.set("new-occupant", alias);
    occupied = concurrency(6);
  } finally {
    releaseFirst.resolve();
    await tick;
  }
  const result = await tick;
  assert.deepEqual(attempted, ["first"]);
  assert.deepEqual(result.enqueued.map((item) => item.taskId), ["first"]);
  const reasons = new Map(result.skipped.map((item) => [item.taskId, item.reason]));
  assert.equal(reasons.get("opt-out"), "opt_out");
  assert.equal(reasons.get("occupied"), "repo_busy");
  assert.equal(reasons.get("status-changed"), "not_todo");
  assert.equal(reasons.get("slots"), "queue_full");
});

test("enqueue guard rechecks task and slots during asynchronous adapter work", { timeout: 5000 }, async (t) => {
  const started = deferred<void>();
  const resume = deferred<void>();
  let occupied = concurrency();
  const fx = fixture(t, {
    getMachineSnapshots: () => (config) =>
      buildMachineLoadSnapshots({ config, local: linuxLoad(8192), fleetNodes: [], concurrency: occupied }),
    dispatchTask: async (taskId, { shouldAbort }) => {
      assert.equal(shouldAbort(), false);
      started.resolve();
      await resume.promise;
      assert.equal(shouldAbort(), true, "a newly occupied slot must abort");
      occupied = concurrency();
      fx.tasks[0] = task("candidate", repo, {}, { autoQueue: false });
      assert.equal(shouldAbort(), true, "a fresh task opt-out must also abort");
      throw new Error(`Admission changed for ${taskId}`);
    },
  });
  const repo = fx.gitRepo("adapter-race");
  fx.tasks.push(task("candidate", repo));
  fx.service.updateConfig({ enabled: true });
  const tick = fx.service.tick(LIVE_RUN);
  try {
    await Promise.race([started.promise, tick.then(() => assert.fail("Tick completed without dispatching"))]);
    occupied = concurrency(6);
  } finally {
    resume.resolve();
    await tick;
  }
  assert.deepEqual((await tick).enqueued, []);
  assert.ok((await tick).skipped.some((item) => item.reason === "dispatch_error" && item.detail === "Admission changed for candidate"));
});

test("overlapping ticks cannot duplicate dispatch", { timeout: 5000 }, async (t) => {
  let markDispatchStarted!: () => void;
  let releaseDispatch!: () => void;
  const started = new Promise<void>((resolve) => { markDispatchStarted = resolve; });
  const hold = new Promise<void>((resolve) => { releaseDispatch = resolve; });
  let calls = 0;
  const fx = fixture(t, {
    dispatchTask: async () => {
      calls += 1;
      markDispatchStarted();
      await hold;
      return { queued: true, dispatch: { status: "queued" } };
    },
  });
  fx.tasks.push(task("one", fx.gitRepo("one")));
  fx.service.updateConfig({ enabled: true });

  const first = fx.service.tick(LIVE_RUN);
  try {
    await Promise.race([started, first.then(() => assert.fail("First tick finished without dispatching"))]);
    const overlapping = await fx.service.tick({ trigger: "scheduled", dryRun: false });
    assert.ok(overlapping.skipped.some((item) => item.reason === "tick_in_flight"));
  } finally {
    releaseDispatch();
    await first;
  }
  assert.equal(calls, 1);
  assert.equal((await first).enqueued.length, 1);
});

test("disabled status reports machine load without scanning tasks", async (t) => {
  const fx = fixture(t, { listTasks: () => assert.fail("Disabled GET status must not read the task table") });
  fx.service.updateConfig({ enabled: false });
  const status = await fx.service.getStatus();
  assert.deepEqual(status.eligiblePreview, []);
  assert.equal(status.machines[0]?.machine, "local");
});

for (const trigger of ["scheduled", "manual"] as const) {
  test(`read-only previews do not block a live ${trigger} tick`, { timeout: 5000 }, async (t) => {
    const statusTasks = deferred<PlanningTask[]>();
    const dryRunTasks = deferred<PlanningTask[]>();
    let taskReads = 0;
    const fx = fixture(t, {
      listTasks: () => {
        taskReads += 1;
        if (taskReads === 1) return statusTasks.promise;
        if (taskReads === 2) return dryRunTasks.promise;
        return fx.tasks;
      },
    });
    fx.tasks.push(task("live", fx.gitRepo("live")));
    fx.service.updateConfig({ enabled: true });
    const status = fx.service.getStatus();
    const dryRun = fx.service.tick(DRY_RUN);
    try {
      assert.equal(taskReads, 2);
      const live = await fx.service.tick({ trigger, dryRun: false });
      assert.deepEqual(live.enqueued.map((item) => item.taskId), ["live"]);
      assert.deepEqual(fx.calls.map((call) => call.taskId), ["live"]);
      assert.deepEqual(fx.service.getLastTick(), live);
    } finally {
      statusTasks.resolve([]);
      dryRunTasks.resolve([]);
      await Promise.all([status, dryRun]);
    }
  });
}

test("stop interrupts a live tick during dispatch and fences out its state write after restart", { timeout: 5000 }, async (t) => {
  const firstDispatchStarted = deferred<void>();
  const finishFirstDispatch = deferred<void>();
  const attempted: string[] = [];
  const fx = fixture(t, {
    dispatchTask: async (taskId, { shouldAbort }) => {
      attempted.push(taskId);
      if (attempted.length === 1) {
        firstDispatchStarted.resolve();
        await finishFirstDispatch.promise;
        if (shouldAbort()) throw new Error("Stale tick cancelled");
      }
      fx.tasks.find((candidate) => candidate.id === taskId)!.status = "in_progress";
      return { queued: true, dispatch: { status: "queued" } };
    },
  });
  fx.tasks.push(task("first", fx.gitRepo("first"), { priority: 8 }), task("second", fx.gitRepo("second")));
  fx.service.updateConfig({ enabled: false });
  const previous = await fx.service.tick(LIVE_RUN);
  fx.service.updateConfig({ enabled: true });

  const live = fx.service.tick(LIVE_RUN);
  try {
    await Promise.race([firstDispatchStarted.promise, live.then(() => assert.fail("Tick completed without dispatching"))]);
    fx.service.stop();
    const stopped = await fx.service.tick(LIVE_RUN);
    assert.deepEqual(stopped.skipped, [{ taskId: null, reason: "stopped" }]);
    fx.service.start();
  } finally {
    finishFirstDispatch.resolve();
    await live;
  }
  assert.deepEqual(attempted, ["first"]);
  assert.ok((await live).skipped.some((item) => item.reason === "stopped"));
  assert.deepEqual((await live).enqueued, []);
  assert.deepEqual(fx.service.getLastTick(), previous);
  const resumed = await fx.service.tick(LIVE_RUN);
  assert.deepEqual(resumed.enqueued.map((item) => item.taskId), ["first", "second"]);
  assert.deepEqual(fx.service.getLastTick(), resumed);
});

test("dispatch failure records a skip and continues within the attempt budget", async (t) => {
  const attempted: string[] = [];
  const fx = fixture(t, {
    dispatchTask: (taskId) => {
      attempted.push(taskId);
      if (taskId === "first") throw new Error("queue unavailable for first task");
      return { queued: true, dispatch: { status: "queued" } };
    },
  });
  fx.tasks.push(
    task("third", fx.gitRepo("third"), { priority: 4 }),
    task("second", fx.gitRepo("second"), { priority: 6 }),
    task("first", fx.gitRepo("first"), { priority: 9 }),
  );
  fx.service.updateConfig({ enabled: true, maxEnqueuePerTick: 2, maxQueuedPerMachine: 3 });

  const result = await fx.service.tick(LIVE_RUN);
  assert.deepEqual(attempted, ["first", "second"]);
  assert.deepEqual(result.enqueued.map((item) => item.taskId), ["second"]);
  assert.ok(result.skipped.some((item) => item.taskId === "first" && item.reason === "dispatch_error"));
  assert.ok(result.skipped.some((item) => item.taskId === "third" && item.reason === "budget_exhausted"));
  assert.deepEqual(fx.service.getLastTick(), result);
});

test("scheduler runs a live tick at the configured interval and stops scheduling on stop", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dispatched = deferred<string>();
  const fx = fixture(t, {
    dispatchTask: (taskId) => {
      dispatched.resolve(taskId);
      return { queued: true, dispatch: { status: "queued" } };
    },
  });
  fx.tasks.push(task("scheduled", fx.gitRepo("scheduled")));
  fx.service.updateConfig({ enabled: true, intervalSec: 10 });
  fx.service.start();
  try {
    t.mock.timers.tick(9_999);
    assert.equal(fx.service.getLastTick(), null);
    t.mock.timers.tick(1);
    assert.equal(await dispatched.promise, "scheduled");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fx.service.getLastTick()?.trigger, "scheduled");
  } finally {
    fx.service.stop();
  }
  const lastTick = fx.service.getLastTick();
  t.mock.timers.tick(20_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(fx.service.getLastTick(), lastTick);
});

test("GET, PATCH, and POST tick validate requests, honor the guard, and expose persisted state", async (t) => {
  const fx = fixture(t);
  fx.service.updateConfig({ enabled: false });
  fx.tasks.push(task("route-task", fx.gitRepo("route-task")));
  const app = new Hono();
  registerQueueLoadFeederRoutes(app, fx.service, async (c, next) => {
    if (c.req.header("x-test-user") !== "founder") return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  for (const [method, path] of [["GET", BASE], ["PATCH", BASE], ["POST", `${BASE}/tick`]]) {
    assert.equal((await app.request(path, { method })).status, 401);
  }

  const headers = { "x-test-user": "founder", "content-type": "application/json" };
  function request(method: string, path = BASE, body?: string) {
    return app.request(path, { method, headers, body });
  }

  const initial = await request("GET");
  assert.equal(initial.status, 200);
  const status = await initial.json() as QueueLoadFeederStatusView;
  assert.equal(status.config.enabled, false);
  assert.equal(status.lastTick, null);
  assert.equal(status.machines[0]?.machine, "local");
  for (const patch of ["{", "[]", '{"intervalSec":1}', '{"timeZone":"Not/A_Time_Zone"}']) {
    assert.equal((await request("PATCH", BASE, patch)).status, 400);
  }

  const updated = await request("PATCH", BASE, '{"enabled":true,"scheduleMode":"all_day","maxEnqueuePerTick":1}');
  assert.equal(updated.status, 200);
  const config = await updated.json() as QueueLoadFeederConfig;
  assert.equal(config.enabled, true);
  assert.equal(config.maxEnqueuePerTick, 1);
  assert.equal(config.scheduleMode, "all_day");

  assert.equal((await request("POST", `${BASE}/tick`, '{"dryRun":"false"}')).status, 400);
  const preview = await request("POST", `${BASE}/tick`, "{}");
  assert.equal(preview.status, 200);
  const previewTick = await preview.json() as QueueLoadFeederTickResult;
  assert.equal(previewTick.dryRun, true);
  assert.deepEqual(previewTick.proposed.map((item) => item.taskId), ["route-task"]);
  assert.deepEqual(fx.calls, []);

  const live = await request("POST", `${BASE}/tick`, '{"dryRun":false}');
  assert.equal(live.status, 200);
  const tick = await live.json() as QueueLoadFeederTickResult;
  assert.equal(tick.dryRun, false);
  assert.equal(tick.trigger, "manual");
  assert.deepEqual(tick.enqueued.map((item) => item.taskId), ["route-task"]);
  const after = await (await request("GET")).json() as QueueLoadFeederStatusView;
  assert.deepEqual(after.lastTick, tick);
});
