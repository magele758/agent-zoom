import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SERVER_ENTRY = fileURLToPath(new URL("./server/index.ts", import.meta.url));

async function startEphemeralServer(options: { useRepoCwd: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "opc-api-404-guard-"));
  const dataPath = join(dir, "test.db");
  const submitToken = randomBytes(16).toString("hex");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATA_PATH: dataPath,
    OPC_HUB_QUOTA_DB: join(dir, "quota.db"),
    PORT: "0",
    DEMO_MODE: "0",
    KUNLUN_PREVIEW: "1",
    OPC_ACTIVITY_INDEX: "0",
    OPC_DISABLE_WORKFLOW: "1",
    OPC_QUEUE_FEEDER_ENABLED: "0",
    OPC_SEED_ORCA_BACKLOG: "0",
    OPC_PG_URL: "",
    DATABASE_URL: "",
    WORKFLOW_SUBMIT_TOKEN: submitToken,
    PPENG_BASE_URL: "http://127.0.0.1:1",
    AGENT_HOME_WEB_URL: "http://127.0.0.1:1",
    XDG_CONFIG_HOME: dir,
  };
  delete env.OPC_DISCOVERY_CONFIG;
  delete env.WORKFLOW_CONFIG;

  const server = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), SERVER_ENTRY], {
    cwd: options.useRepoCwd ? REPO_ROOT : dir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolveClose) => server.once("close", () => resolveClose()));

  const cleanup = async () => {
    if (server.exitCode === null && !server.signalCode) {
      server.kill("SIGTERM");
    }
    await closed;
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const origin = await new Promise<string>((resolveOrigin, reject) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        reject(new Error(`OPC 服务启动超时\n${stdout}\n${stderr}`));
      }, 10_000);
      server.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      server.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`OPC 服务提前退出 (${code})\n${stdout}\n${stderr}`));
      });
      server.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      server.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        const match = /工位服务 (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (match?.[1]) {
          clearTimeout(timer);
          resolveOrigin(match[1]);
        }
      });
    });

    return { origin, submitToken, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

test("SPA fallback does not mask unmatched /api/* routes while preserving /api/health and frontend assets", { timeout: 20_000 }, async () => {
  const { origin, submitToken, cleanup } = await startEphemeralServer({ useRepoCwd: true });
  try {
    // Unmatched GET /api/* must return 404 application/json instead of 200 text/html SPA shell.
    for (const path of [
      "/api/nonexistent-route-404-check",
      "/api/opc/decisions?status=pending",
      "/api/opc/bot-arbitrator/policy",
      "/api",
      "/api/",
    ]) {
      const res = await fetch(origin + path);
      assert.equal(res.status, 404, `GET ${path} should return 404`);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/i, `GET ${path} should return JSON`);
      const body = (await res.json()) as { error?: string; message?: string };
      assert.equal(body.error, "not_found", `GET ${path} should set error=not_found`);
      assert.ok(typeof body.message === "string" && body.message.length > 0);
    }

    // Authenticated GET to a POST-only sub-router path must return 404 JSON (not 200 HTML).
    const authedPatrol = await fetch(origin + "/api/opc/planning/patrol", {
      headers: { authorization: `Bearer ${submitToken}` },
    });
    assert.equal(authedPatrol.status, 404);
    assert.match(authedPatrol.headers.get("content-type") ?? "", /application\/json/i);
    assert.equal(((await authedPatrol.json()) as { error?: string }).error, "not_found");

    // Non-GET unmatched /api/* should also return structured 404 JSON.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await fetch(origin + "/api/nonexistent-route-404-check", { method });
      assert.equal(res.status, 404, `${method} unmatched /api/* should return 404`);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/i);
      const body = (await res.json()) as { error?: string };
      assert.equal(body.error, "not_found");
    }

    // Existing API endpoints must continue working normally.
    const health = await fetch(origin + "/api/health");
    assert.equal(health.status, 200);
    assert.match(health.headers.get("content-type") ?? "", /application\/json/i);
    const healthJson = (await health.json()) as { ok?: boolean; storage?: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.storage, "sqlite");

    // Non-API frontend routes and static assets continue serving when web/dist exists.
    if (existsSync(join(REPO_ROOT, "web/dist/index.html"))) {
      for (const frontendPath of ["/", "/some-spa-route", "/api-like-frontend-route"]) {
        const pageRes = await fetch(origin + frontendPath);
        assert.equal(pageRes.status, 200, `GET ${frontendPath} should return 200`);
        assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/i);
        const html = await pageRes.text();
        assert.match(html, /<div id="root">/);
      }

      const assetsDir = join(REPO_ROOT, "web/dist/assets");
      const assetFile = existsSync(assetsDir)
        ? readdirSync(assetsDir).find((name) => name.endsWith(".js") || name.endsWith(".css"))
        : undefined;
      if (assetFile) {
        const assetRes = await fetch(`${origin}/assets/${assetFile}`);
        assert.equal(assetRes.status, 200, `GET /assets/${assetFile} should return 200`);
        const contentType = assetRes.headers.get("content-type") ?? "";
        assert.doesNotMatch(contentType, /text\/html/i, "static asset must not fall back to index.html");
      }
    }
  } finally {
    await cleanup();
  }
});

test("unmatched /api/* still returns JSON 404 even when web/dist is absent", { timeout: 20_000 }, async () => {
  const { origin, cleanup } = await startEphemeralServer({ useRepoCwd: false });
  try {
    const res = await fetch(origin + "/api/nonexistent-route-404-check");
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/i);
    const body = (await res.json()) as { error?: string };
    assert.equal(body.error, "not_found");

    const health = await fetch(origin + "/api/health");
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { ok?: boolean }).ok, true);
  } finally {
    await cleanup();
  }
});
