import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import type { RepoContent } from "./activity-index-types.ts";
import { createApp } from "./server/http.ts";
import { openStore } from "./server/logic.ts";
import {
  createRepoEvolutionPool,
  RepoEvolutionService,
  type GitHubEvolutionFetcher,
  type PgPoolLike,
} from "./server/repo-evolution.ts";
import { inferVerifyCommandFromTree } from "./server/repo-code-map.ts";
import type {
  AgentPoolSnapshot,
  AutopilotCycleSummary,
  AutopilotStatusResponse,
  MultiRepoWorkstreamSummary,
  UnifiedDispatchPreviewResult,
  UnifiedDispatchSubmitResult,
} from "./unified-dispatch-types.ts";

function createTempGitRepo(parentDir: string, name: string, extraFiles: Record<string, string> = {}): string {
  const repoDir = join(parentDir, name);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), `# ${name}\n`, "utf8");
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name, version: "0.1.0", scripts: { test: "node -e \"process.exit(0)\"" } }, null, 2),
    "utf8",
  );
  writeFileSync(join(repoDir, "src", "index.ts"), `export const repoName = "${name}";\n`, "utf8");
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const abs = join(repoDir, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "OPC Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@opc.local"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

async function openAuthedCookie(app: ReturnType<typeof createApp>["app"]): Promise<string> {
  const res = await app.request("/api/session", { method: "POST" });
  assert.equal(res.status, 200);
  const raw = res.headers.get("set-cookie") ?? "";
  const cookie = raw.split(";")[0]?.trim() ?? "";
  assert.ok(cookie.includes("="), "expected session cookie");
  return cookie;
}

async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 10_000,
  intervalMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last)) {
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await fn();
  }
  return last;
}

function makeFastScriptCommand(markerPrefix: string, dumpEnvFile?: string): string {
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const cwd = process.env.OPC_WORKTREE || process.cwd();",
    `const id = (process.env.OPC_TASK_ID || 'task').replace(/[^a-zA-Z0-9_-]/g, '_');`,
    `fs.writeFileSync(path.join(cwd, '${markerPrefix}_' + id + '.txt'), 'done:' + id + '\\n', 'utf8');`,
    dumpEnvFile
      ? `fs.writeFileSync(${JSON.stringify(dumpEnvFile)}, JSON.stringify({ taskId: process.env.OPC_TASK_ID, refs: process.env.OPC_REFERENCE_REPOS_JSON || null, promptArg: process.argv.slice(1).join(' ') }), 'utf8');`
      : "",
    "console.log('total_tokens: 900 cost_usd: 0.004');",
  ]
    .filter(Boolean)
    .join(" ");
  return `node -e "${script.replaceAll('"', '\\"')}" -- {{prompt}}`;
}

async function tryConnectTestPgPool(): Promise<{ pool: PgPoolLike; schema: string; cleanup: () => Promise<void> } | null> {
  let pgUrl = process.env.OPC_PG_URL || process.env.DATABASE_URL || "";
  if (!pgUrl && existsSync("data/zoom-local/service.env")) {
    const envText = readFileSync("data/zoom-local/service.env", "utf8");
    const m = envText.match(/^OPC_PG_URL=["']?([^"'\n]+)["']?/m);
    if (m) pgUrl = m[1];
  }
  if (!pgUrl) return null;

  const schema = `test_ud_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  try {
    const adminPool = await createRepoEvolutionPool(pgUrl);
    await adminPool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await adminPool.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    await adminPool.end?.();

    const pool = await createRepoEvolutionPool(pgUrl, { schema });
    const cleanup = async () => {
      await pool.end?.();
      const dropPool = await createRepoEvolutionPool(pgUrl);
      await dropPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await dropPool.end?.();
    };
    return { pool, schema, cleanup };
  } catch {
    return null;
  }
}

describe("Unified Dispatch, Autopilot Master Switch, Coding-Agent Load Balancer & Multi-Repo DAG", () => {
  it("enforces auth, toggles one-click autopilot switch, and blocks scheduled tick when disabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "opc-ud-switch-"));
    const dbPath = join(root, "chatroom.db");
    const store = openStore(dbPath);
    const runtime = createApp(store);
    try {
      // Unauthenticated request -> 401
      const unauth = await runtime.app.request("/api/opc/autopilot");
      assert.equal(unauth.status, 401);

      const cookie = await openAuthedCookie(runtime.app);
      const headers = { cookie, "content-type": "application/json" };

      // Default is OFF
      const initialRes = await runtime.app.request("/api/opc/autopilot", { headers });
      assert.equal(initialRes.status, 200);
      const initial = (await initialRes.json()) as AutopilotStatusResponse;
      assert.equal(initial.config.enabled, false);
      assert.equal(initial.config.loadBalanceStrategy, "balanced");

      // Scheduled tick while disabled must be a safe no-op
      const skipped = await runtime.unifiedDispatch.runAutopilotTick({ triggeredBy: "scheduled" });
      assert.equal(skipped.enabled, false);
      assert.equal(skipped.skippedReason, "autopilot_disabled");
      assert.equal(skipped.dispatchedTasks, 0);

      // One-click Toggle ON
      const toggleOnRes = await runtime.app.request("/api/opc/autopilot/toggle", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(toggleOnRes.status, 200);
      const toggledOn = (await toggleOnRes.json()) as AutopilotStatusResponse;
      assert.equal(toggledOn.config.enabled, true);

      // Update fine-grained policy
      const patchRes = await runtime.app.request("/api/opc/autopilot", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          automationMode: "full_auto",
          autoCreatePr: true,
          autoMultiRepoUnlock: true,
          loadBalanceStrategy: "least_loaded",
          autoSyncIntervalHours: 6,
          maxConcurrentAutopilotRuns: 3,
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as AutopilotStatusResponse["config"];
      assert.equal(patched.automationMode, "full_auto");
      assert.equal(patched.autoCreatePr, true);
      assert.equal(patched.loadBalanceStrategy, "least_loaded");
      assert.equal(patched.autoSyncIntervalHours, 6);

      // Manual dry-run tick works cleanly
      const tickRes = await runtime.app.request("/api/opc/autopilot/tick", {
        method: "POST",
        headers,
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(tickRes.status, 200);
      const cycle = (await tickRes.json()) as AutopilotCycleSummary;
      assert.equal(cycle.dryRun, true);
      assert.equal(cycle.enabled, true);

      // One-click Toggle OFF
      const toggleOffRes = await runtime.app.request("/api/opc/autopilot/toggle", {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(toggleOffRes.status, 200);
      const toggledOff = (await toggleOffRes.json()) as AutopilotStatusResponse;
      assert.equal(toggledOff.config.enabled, false);

      // Without PG, evolution_link mode returns clear 503 while single/multi_repo stay available
      const evoUnavailable = await runtime.app.request("/api/opc/dispatch/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "evolution_link", linkId: "lnk_missing" }),
      });
      assert.equal(evoUnavailable.status, 503);
    } finally {
      await runtime.close();
      await runtime.darkFactory.dispose();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("load-balances single-entry dispatches across multiple coding agents with fairness rotation, pinned mode, and cooldown failover", async () => {
    const root = mkdtempSync(join(tmpdir(), "opc-ud-lb-"));
    const dbPath = join(root, "chatroom.db");
    const repoPath = createTempGitRepo(root, "demo-app");
    const store = openStore(dbPath);
    const runtime = createApp(store);
    try {
      runtime.providers.update({
        system: {
          maxConcurrentAgents: 3,
          agentLogDir: join(root, "logs"),
        },
      });
      const cookie = await openAuthedCookie(runtime.app);
      const headers = { cookie, "content-type": "application/json" };

      // Register asset with canonical GitHub fullName -> localRepoPath
      const mainline = runtime.company.kernel.registry.upsertMainline({
        slug: "core-line",
        name: "Core Line",
        status: "active",
      });
      const product = runtime.company.kernel.registry.upsertProduct({
        mainlineId: mainline.id,
        slug: "demo-product",
        name: "Demo Product",
        role: "open_core",
      });
      runtime.company.kernel.registry.upsertAsset({
        productId: product.id,
        slug: "demo-app",
        name: "demo-app",
        repoFullName: "magele758/demo-app",
        localRepoPath: repoPath,
        verifyCommand: "npm test",
      });

      // Register 3 coding agents (custom names avoid host live-quota skew so balanced rotation is deterministic)
      const agentA = runtime.darkFactory.createAgent({
        name: "agent-alpha",
        type: "cli",
        cliCommand: makeFastScriptCommand("alpha"),
        capabilities: ["coding", "fullstack"],
      });
      const agentB = runtime.darkFactory.createAgent({
        name: "agent-beta",
        type: "cli",
        cliCommand: makeFastScriptCommand("beta"),
        capabilities: ["coding", "fullstack"],
      });
      const agentC = runtime.darkFactory.createAgent({
        name: "agent-gamma",
        type: "cli",
        cliCommand: makeFastScriptCommand("gamma"),
        capabilities: ["coding", "fullstack"],
      });

      // Read-only preview must NOT create tasks or runs
      const previewRes = await runtime.app.request("/api/opc/dispatch/preview", {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "single",
          project: "magele758/demo-app",
          title: "Preview check",
          description: "Read-only routing preview",
          strategy: "balanced",
        }),
      });
      assert.equal(previewRes.status, 200);
      const preview = (await previewRes.json()) as UnifiedDispatchPreviewResult;
      assert.equal(preview.mode, "single");
      assert.equal(preview.resolvedRepoPath, repoPath);
      assert.ok(preview.chosenAgent);
      assert.equal(runtime.darkFactory.listRuns({ limit: 20 }).length, 0);

      // Dispatch 3 tasks sequentially with balanced strategy -> must spread across all 3 agents!
      const chosenIds: string[] = [];
      for (let i = 1; i <= 3; i++) {
        const res = await runtime.app.request("/api/opc/dispatch/submit", {
          method: "POST",
          headers,
          body: JSON.stringify({
            mode: "single",
            project: "magele758/demo-app",
            title: `Balanced feature #${i}`,
            description: `Implement feature #${i} in demo-app`,
            strategy: "balanced",
          }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as UnifiedDispatchSubmitResult;
        assert.equal(body.dispatchedRuns.length, 1);
        const receipt = body.dispatchedRuns[0]!;
        chosenIds.push(receipt.agentId);
        await runtime.darkFactory.waitForRun(receipt.runId, 8_000);
      }
      assert.equal(
        new Set(chosenIds).size,
        3,
        `expected 3 distinct agents under balanced rotation, got ${chosenIds.join(",")}`,
      );

      // Pool snapshot reflects 24h distribution & fairness penalty
      const poolRes = await runtime.app.request("/api/opc/dispatch/pool?strategy=balanced", { headers });
      assert.equal(poolRes.status, 200);
      const pool = (await poolRes.json()) as AgentPoolSnapshot;
      assert.equal(pool.totalAgents, 3);
      assert.equal(pool.eligibleAgents, 3);
      for (const a of pool.agents) {
        assert.ok(a.recentDispatches24h >= 1, `expected >=1 dispatch for ${a.agentName}`);
        assert.ok(a.breakdown.fairnessPenalty > 0, `expected fairnessPenalty > 0 for ${a.agentName}`);
      }

      // Pinned strategy routes directly to requested agent
      const pinnedRes = await runtime.app.request("/api/opc/dispatch/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "single",
          project: "magele758/demo-app",
          title: "Pinned task",
          description: "Run on codex-cli specifically",
          strategy: "pinned",
          pinnedAgentId: agentB.id,
        }),
      });
      assert.equal(pinnedRes.status, 200);
      const pinnedBody = (await pinnedRes.json()) as UnifiedDispatchSubmitResult;
      assert.equal(pinnedBody.dispatchedRuns[0]?.agentId, agentB.id);
      await runtime.darkFactory.waitForRun(pinnedBody.dispatchedRuns[0]!.runId, 8_000);

      // Failover: disable agentA & agentC -> remaining eligible agentB picks up automatically
      runtime.darkFactory.updateAgent(agentA.id, { status: "disabled" });
      runtime.darkFactory.updateAgent(agentC.id, { status: "disabled" });
      const failoverRes = await runtime.app.request("/api/opc/dispatch/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "single",
          project: "magele758/demo-app",
          title: "Failover task",
          description: "Must pick only remaining healthy agent",
          strategy: "balanced",
        }),
      });
      assert.equal(failoverRes.status, 200);
      const failoverBody = (await failoverRes.json()) as UnifiedDispatchSubmitResult;
      assert.equal(failoverBody.dispatchedRuns[0]?.agentId, agentB.id);
      await runtime.darkFactory.waitForRun(failoverBody.dispatchedRuns[0]!.runId, 8_000);
    } finally {
      await runtime.close();
      await runtime.darkFactory.dispose();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("orchestrates multi-repo DAG, injects upstream referenceRepos into downstream agents, and auto-unlocks downstream on upstream completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "opc-ud-multirepo-"));
    const dbPath = join(root, "chatroom.db");
    const upstreamPath = createTempGitRepo(root, "shared-sdk");
    const downstreamAPath = createTempGitRepo(root, "consumer-web");
    const downstreamBPath = createTempGitRepo(root, "consumer-cli");
    const envDumpPath = join(root, "downstream-env-dump.json");
    const store = openStore(dbPath);
    const runtime = createApp(store);
    try {
      runtime.providers.update({
        system: {
          maxConcurrentAgents: 3,
          agentLogDir: join(root, "logs"),
        },
      });
      const cookie = await openAuthedCookie(runtime.app);
      const headers = { cookie, "content-type": "application/json" };

      const mainline = runtime.company.kernel.registry.upsertMainline({
        slug: "multi-line",
        name: "Multi Line",
        status: "active",
      });
      const product = runtime.company.kernel.registry.upsertProduct({
        mainlineId: mainline.id,
        slug: "platform",
        name: "Platform",
        role: "open_core",
      });
      for (const [slug, repoFullName, localRepoPath] of [
        ["shared-sdk", "magele758/shared-sdk", upstreamPath],
        ["consumer-web", "magele758/consumer-web", downstreamAPath],
        ["consumer-cli", "magele758/consumer-cli", downstreamBPath],
      ] as const) {
        runtime.company.kernel.registry.upsertAsset({
          productId: product.id,
          slug,
          name: slug,
          repoFullName,
          localRepoPath,
          verifyCommand: "npm test",
        });
      }

      // Register 2 agents that write marker file + dump OPC_REFERENCE_REPOS_JSON when present
      runtime.darkFactory.createAgent({
        name: "grok-worker",
        type: "cli",
        cliCommand: makeFastScriptCommand("mr_grok", envDumpPath),
        capabilities: ["coding", "fullstack"],
      });
      runtime.darkFactory.createAgent({
        name: "codex-worker",
        type: "cli",
        cliCommand: makeFastScriptCommand("mr_codex", envDumpPath),
        capabilities: ["coding", "fullstack"],
      });

      // Enable autopilot + autoMultiRepoUnlock
      await runtime.unifiedDispatch.updateAutopilotConfig({
        enabled: true,
        autoMultiRepoUnlock: true,
        autoDispatchEnabled: true,
      });

      // Submit multi-repo DAG via single unified entry point
      const submitRes = await runtime.app.request("/api/opc/dispatch/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "multi_repo",
          title: "统一会话协议跨仓升级",
          upstreamProject: "magele758/shared-sdk",
          upstreamTitle: "在 shared-sdk 落地 v2 协议契约",
          upstreamDescription: "导出 SessionContractV2 与单测",
          downstreamRepos: [
            {
              project: "magele758/consumer-web",
              title: "consumer-web 适配 v2 协议",
              description: "接入 shared-sdk v2 契约",
            },
            {
              project: "magele758/consumer-cli",
              title: "consumer-cli 适配 v2 协议",
              description: "CLI 命令层接入 shared-sdk v2 契约",
            },
          ],
          strategy: "balanced",
        }),
      });
      assert.equal(submitRes.status, 200);
      const submitted = (await submitRes.json()) as UnifiedDispatchSubmitResult;
      assert.equal(submitted.mode, "multi_repo");
      assert.ok(submitted.epicId);
      assert.equal(submitted.tasks.filter((t) => t.type !== "epic").length, 3);
      assert.equal(submitted.dispatchedRuns.length, 1, "only upstream should dispatch initially");
      assert.equal(submitted.deferredTaskIds.length, 2, "2 downstream repos should defer until upstream completes");

      const upstreamRunId = submitted.dispatchedRuns[0]!.runId;
      const upstreamDone = await runtime.darkFactory.waitForRun(upstreamRunId, 10_000);
      assert.equal(upstreamDone.status, "completed");

      // Wait for automatic downstream unlock & completion!
      const downstreamRuns = await waitFor(
        () =>
          runtime.darkFactory
            .listRuns({ limit: 20 })
            .filter((r) => submitted.deferredTaskIds.includes(r.taskId)),
        (runs) => runs.length === 2 && runs.every((r) => r.status === "completed"),
        12_000,
      );

      for (const dr of downstreamRuns) {
        assert.ok(
          dr.referenceRepos && dr.referenceRepos.some((ref) => ref.role === "upstream"),
          `expected upstream referenceRepo on downstream run ${dr.id}`,
        );
      }

      // Verify child process actually received OPC_REFERENCE_REPOS_JSON & prompt block
      assert.ok(existsSync(envDumpPath), "expected downstream env dump file");
      const dumped = JSON.parse(readFileSync(envDumpPath, "utf8")) as {
        refs: string | null;
        promptArg: string;
      };
      assert.ok(dumped.refs, "expected OPC_REFERENCE_REPOS_JSON in downstream agent env");
      const parsedRefs = JSON.parse(dumped.refs!) as Array<{ role: string; repoPath: string }>;
      assert.ok(parsedRefs.some((r) => r.role === "upstream"));
      assert.match(dumped.promptArg, /Reference Repositories|跨仓只读参考上下文/);

      // Check GET /api/opc/dispatch/workstreams contract shape
      const wsRes = await runtime.app.request("/api/opc/dispatch/workstreams", { headers });
      assert.equal(wsRes.status, 200);
      const wsBody = (await wsRes.json()) as { workstreams: MultiRepoWorkstreamSummary[] };
      assert.ok(Array.isArray(wsBody.workstreams));
      const found = wsBody.workstreams.find((w) => w.epicId === submitted.epicId);
      assert.ok(found, "expected multi-repo workstream in response");
      assert.equal(found!.downstreamTasks.length, 2);
      assert.ok(found!.upstreamTask);
    } finally {
      await runtime.close();
      await runtime.darkFactory.dispose();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("closes Step 1/2/3 RepoEvolution loop over PG18: promoteLinkToTask -> load-balanced dispatch -> absorbed writeback, full_auto tick, and consolidation multi-repo DAG", async (t) => {
    const pgSetup = await tryConnectTestPgPool();
    if (!pgSetup) {
      t.skip("PostgreSQL 18 not reachable for isolated repo-evolution E2E test");
      return;
    }

    const root = mkdtempSync(join(tmpdir(), "opc-ud-evo-pg-"));
    const dbPath = join(root, "chatroom.db");
    const targetRepoPath = createTempGitRepo(root, "ai-agent-node");
    const consumerRepoPath = createTempGitRepo(root, "agent-chatroom");
    const store = openStore(dbPath);

    const mockFetcher: GitHubEvolutionFetcher = {
      async fetchOwnedReposPage() {
        return { login: "magele758", totalCount: 0, hasNextPage: false, endCursor: null, items: [] };
      },
      async fetchStarredReposPage() {
        return { login: "magele758", totalCount: 0, hasNextPage: false, endCursor: null, items: [] };
      },
      async fetchStarLists() {
        return [];
      },
      async fetchRepoContent(repo): Promise<RepoContent> {
        const base = `https://github.com/${repo.fullName}`;
        return {
          fullName: repo.fullName,
          ref: "main",
          source: "mock",
          note: "",
          issuesUrl: `${base}/issues`,
          pullsUrl: `${base}/pulls`,
          files: [
            { name: "src", directory: true, url: `${base}/tree/main/src` },
            { name: "package.json", directory: false, url: `${base}/blob/main/package.json` },
          ],
          readme: {
            url: `${base}/blob/main/README.md`,
            text: `# ${repo.fullName}\nModular agent runtime.`,
            truncated: false,
          },
        };
      },
      async searchRepoContent() {
        return { source: "mock", note: "", items: [] };
      },
    };

    const repoEvolution = new RepoEvolutionService({
      pool: pgSetup.pool,
      github: mockFetcher,
    });

    const runtime = createApp(store, { repoEvolution });
    try {
      assert.equal(inferVerifyCommandFromTree(["package.json", "src/index.ts"]), "npm test");
      assert.equal(inferVerifyCommandFromTree(["Cargo.toml", "src/main.rs"]), "cargo test");
      assert.equal(inferVerifyCommandFromTree(["go.mod", "main.go"]), "go test ./...");
      assert.equal(inferVerifyCommandFromTree(["pyproject.toml", "app.py"]), "pytest");

      runtime.providers.update({
        system: {
          maxConcurrentAgents: 2,
          agentLogDir: join(root, "logs"),
        },
      });
      const cookie = await openAuthedCookie(runtime.app);
      const headers = { cookie, "content-type": "application/json" };

      // Register owned assets in kernel registry
      const mainline = runtime.company.kernel.registry.upsertMainline({
        slug: "opc-core",
        name: "OPC Core",
        status: "active",
      });
      const product = runtime.company.kernel.registry.upsertProduct({
        mainlineId: mainline.id,
        slug: "agent-stack",
        name: "Agent Stack",
        role: "open_core",
      });
      runtime.company.kernel.registry.upsertAsset({
        productId: product.id,
        slug: "ai-agent-node",
        name: "ai-agent-node",
        repoFullName: "magele758/ai-agent-node",
        localRepoPath: targetRepoPath,
        verifyCommand: "npm test",
      });
      runtime.company.kernel.registry.upsertAsset({
        productId: product.id,
        slug: "agent-chatroom",
        name: "agent-chatroom",
        repoFullName: "magele758/agent-chatroom",
        localRepoPath: consumerRepoPath,
        verifyCommand: "npm test",
      });

      runtime.darkFactory.createAgent({
        name: "grok-cli",
        type: "cli",
        cliCommand: makeFastScriptCommand("evo_grok"),
        capabilities: ["coding", "fullstack"],
      });

      // Seed owned + star nodes and an absorption link
      const targetNode = await repoEvolution.registerOwnedOrSpotlightNode({
        fullName: "magele758/ai-agent-node",
        role: "owned",
        priorityTier: "spotlight",
        description: "TypeScript AI agent runtime",
      });
      const consumerNode = await repoEvolution.registerOwnedOrSpotlightNode({
        fullName: "magele758/agent-chatroom",
        role: "owned",
        priorityTier: "standard",
        description: "Multi-agent collaboration platform",
      });
      const starNode = await repoEvolution.registerOwnedOrSpotlightNode({
        fullName: "openorg/fast-mcp-router",
        role: "starred",
        description: "Fast MCP tool router with deterministic backoff",
        starsCount: 5200,
      });

      const link = await repoEvolution.createLink({
        sourceNodeId: starNode.id,
        targetNodeId: targetNode.id,
        relationType: "direct_module",
        strength: 0.88,
        rationale: "Absorb deterministic tool routing backoff",
      });

      // Step 1: Launch via unified dispatch single entry (mode: evolution_link)
      const launchRes = await runtime.app.request("/api/opc/dispatch/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "evolution_link",
          linkId: link.id,
          strategy: "balanced",
        }),
      });
      assert.equal(launchRes.status, 200);
      const launchBody = (await launchRes.json()) as UnifiedDispatchSubmitResult;
      assert.equal(launchBody.mode, "evolution_link");
      assert.equal(launchBody.tasks.length, 1);
      assert.equal(launchBody.dispatchedRuns.length, 1);

      const absorbingLink = await repoEvolution.getLink(link.id);
      assert.equal(absorbingLink.status, "absorbing");
      assert.equal(absorbingLink.planningTaskId, launchBody.tasks[0]!.id);

      await runtime.darkFactory.waitForRun(launchBody.dispatchedRuns[0]!.runId, 10_000);

      // Simulate release completion event -> must automatically write back status='absorbed'!
      runtime.company.kernel.events.emit({
        topic: "factory.release_completed",
        sourceDomain: "factory",
        payload: {
          releaseId: "rel_test_1",
          taskId: launchBody.tasks[0]!.id,
          status: "succeeded",
          releaseSha: "abc123def456",
        },
      });

      const absorbedLink = await waitFor(
        () => repoEvolution.getLink(link.id),
        (l) => l.status === "absorbed",
        5_000,
      );
      assert.equal(absorbedLink.status, "absorbed");
      const timeline = await repoEvolution.getTimeline({ targetNodeId: targetNode.id, limit: 20 });
      assert.ok(
        timeline.items.some((e) => e.eventType === "absorption_completed"),
        "expected absorption_completed event in evolution timeline",
      );

      // Step 2: full_auto tick automatically promotes low-risk suggested link when autopilot switch is ON
      const starLowRisk = await repoEvolution.registerOwnedOrSpotlightNode({
        fullName: "openorg/tiny-util-helper",
        role: "starred",
        description: "Zero-dependency helper utils",
        starsCount: 900,
      });
      const lowRiskLink = await repoEvolution.createLink({
        sourceNodeId: starLowRisk.id,
        targetNodeId: targetNode.id,
        relationType: "tooling_infra",
        status: "suggested",
        strength: 0.81,
        rationale: "Low-risk utility helper",
      });
      // Seed analyzed low-risk module directly to verify full_auto deterministic branching
      await pgSetup.pool.query(
        `UPDATE repo_absorption_links
         SET module_analysis_json = $1::jsonb, analysis_source = 'deterministic', analyzed_at = $2
         WHERE id = $3`,
        [
          JSON.stringify([
            {
              id: "mod_low_1",
              sourceModulePath: "src/retry.ts",
              targetModulePath: "src/retry.ts",
              absorbableMechanism: "Bounded retry helper",
              currentGap: "Missing jitter",
              adaptationPlan: "Add pure helper",
              effort: "S",
              risk: "low",
              evidenceLinks: [],
            },
          ]),
          new Date().toISOString(),
          lowRiskLink.id,
        ],
      );

      await runtime.unifiedDispatch.updateAutopilotConfig({
        enabled: true,
        automationMode: "full_auto",
        autoDispatchEnabled: true,
      });
      const tickSummary = await runtime.unifiedDispatch.runAutopilotTick({
        dryRun: false,
        triggeredBy: "manual",
      });
      assert.equal(tickSummary.enabled, true);
      assert.ok(tickSummary.dispatchedTasks >= 1, `expected full_auto tick to dispatch low-risk link, got ${JSON.stringify(tickSummary)}`);
      const promotedLow = await repoEvolution.getLink(lowRiskLink.id);
      assert.equal(promotedLow.status, "absorbing");
      assert.ok(promotedLow.planningTaskId);

      // Step 3: Architecture primitive consolidation -> multi-repo Epic DAG via unified dispatch!
      const distilled = await repoEvolution.distillArchitecturePrimitive({
        title: "多 Agent 控制面协议原语",
        ownedNodeIds: [targetNode.id, consumerNode.id],
        starNodeIds: [starNode.id],
      });
      assert.ok(distilled.primitive.consolidationPlan.length > 0);
      const firstItem = distilled.primitive.consolidationPlan[0]!;
      const consRes = await runtime.app.request("/api/opc/dispatch/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "consolidation",
          primitiveId: distilled.primitive.id,
          itemId: firstItem.id,
          upstreamProject: "magele758/ai-agent-node",
          strategy: "balanced",
        }),
      });
      assert.equal(consRes.status, 200);
      const consBody = (await consRes.json()) as UnifiedDispatchSubmitResult;
      assert.equal(consBody.mode, "consolidation");
      assert.ok(consBody.epicId);
      assert.ok(consBody.tasks.length >= 1);

      const refreshedPrim = await repoEvolution.getArchitecturePrimitive(distilled.primitive.id);
      const refreshedItem = refreshedPrim.primitive.consolidationPlan.find((i) => i.id === firstItem.id);
      assert.equal(refreshedItem?.epicId, consBody.epicId);
      assert.ok((refreshedItem?.taskIds?.length ?? 0) >= 1);

      // Drain all dark factory runs spawned by Step 2 & Step 3 before teardown
      await waitFor(
        () => runtime.darkFactory.listRuns({ limit: 20 }),
        (runs) => runs.every((r) => r.status !== "queued" && r.status !== "running"),
        10_000,
      );
    } finally {
      await runtime.close();
      await runtime.darkFactory.dispose();
      await new Promise((r) => setTimeout(r, 150));
      store.db.close();
      await pgSetup.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
