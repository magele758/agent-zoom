import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "opc-companions-boot.sh",
);

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function makeTemp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opc-companions-boot-"));
  const marker = path.join(dir, "stack-marker");
  const backoff = path.join(dir, "startup-backoff.json");
  const stackCmd = `printf 'called\\n' >> ${shellSingleQuote(marker)}`;
  return { dir, marker, backoff, stackCmd };
}

function markerCalls(marker) {
  if (!fs.existsSync(marker)) return 0;
  const text = fs.readFileSync(marker, "utf8").trim();
  if (!text) return 0;
  return text.split("\n").length;
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: address.port });
    });
  });
}

function closedPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function runBoot(env, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(scriptPath, [], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`boot timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        output: `${stdout}\n${stderr}`,
        elapsedMs: Date.now() - started,
      });
    });
  });
}

test("health 200 starts the stack command immediately", async () => {
  const tmp = makeTemp();
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  try {
    const result = await runBoot(
      {
        OPC_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "10",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "1",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      5000,
    );
    assert.equal(result.code, 0);
    assert.equal(markerCalls(tmp.marker), 1);
    assert.match(result.output, /\d{4}-\d{2}-\d{2}T/);
    assert.ok(result.elapsedMs < 4000, `expected immediate success, got ${result.elapsedMs}ms`);
  } finally {
    server.close();
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("health 503 then 200 starts the stack after a poll", async () => {
  const tmp = makeTemp();
  let hits = 0;
  const { server, port } = await listen((_req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("unavailable");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  try {
    const result = await runBoot(
      {
        OPC_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "8",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "1",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      12000,
    );
    assert.equal(result.code, 0);
    assert.equal(markerCalls(tmp.marker), 1);
    assert.ok(hits >= 2, `expected a failed probe before success, hits=${hits}`);
  } finally {
    server.close();
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("connection refused without a circuit file times out inside the short window", async () => {
  const tmp = makeTemp();
  const port = await closedPort();
  const url = `http://127.0.0.1:${port}/api/health`;
  try {
    const result = await runBoot(
      {
        OPC_HEALTH_URL: url,
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "2",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "1",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      12000,
    );
    assert.equal(result.code, 1);
    assert.equal(markerCalls(tmp.marker), 0);
    assert.match(result.output, /timeout after 2s/);
    assert.ok(result.output.includes(url));
    assert.match(result.output, /ops doctor/);
    assert.match(result.output, /OrbStack/);
    assert.match(result.output, /15433/);
    assert.ok(result.elapsedMs >= 1000, `exited too fast: ${result.elapsedMs}ms`);
    assert.ok(result.elapsedMs < 10000, `waited too long: ${result.elapsedMs}ms`);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("open canonical circuit fails fast even when max wait is 30s", async () => {
  const tmp = makeTemp();
  const port = await closedPort();
  const reason = "canonical postgres unreachable on 15433";
  fs.writeFileSync(
    tmp.backoff,
    JSON.stringify({
      version: 1,
      circuitOpen: true,
      lastFailureAt: Date.now(),
      lastReason: reason,
    }),
  );
  try {
    const result = await runBoot(
      {
        OPC_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "30",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "2",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      5000,
    );
    assert.equal(result.code, 1);
    assert.equal(markerCalls(tmp.marker), 0);
    assert.match(result.output, /canonical circuit open|canonical 已触发熔断/);
    assert.ok(result.output.includes(reason));
    assert.match(result.output, /ops doctor/);
    assert.ok(result.elapsedMs < 1500, `circuit trip took ${result.elapsedMs}ms`);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("stale circuit (>30m) and corrupt JSON backoff file are safely ignored", async () => {
  const tmp = makeTemp();
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  try {
    fs.writeFileSync(
      tmp.backoff,
      JSON.stringify({
        version: 1,
        circuitOpen: true,
        lastFailureAt: Date.now() - 45 * 60 * 1000,
        lastReason: "old outage",
      }),
    );
    const staleRes = await runBoot(
      {
        OPC_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "5",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "1",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      8000,
    );
    assert.equal(staleRes.code, 0, staleRes.output);
    assert.equal(markerCalls(tmp.marker), 1);

    fs.writeFileSync(tmp.backoff, "{not valid json");
    const corruptRes = await runBoot(
      {
        OPC_HEALTH_URL: `http://127.0.0.1:${port}/api/health`,
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "5",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "1",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      8000,
    );
    assert.equal(corruptRes.code, 0, corruptRes.output);
    assert.equal(markerCalls(tmp.marker), 2);
  } finally {
    server.close();
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});

test("rejects zero poll interval to prevent busy-spin loops", async () => {
  const tmp = makeTemp();
  try {
    const result = await runBoot(
      {
        OPC_HEALTH_URL: "http://127.0.0.1:1/api/health",
        OPC_CANONICAL_BACKOFF_FILE: tmp.backoff,
        OPC_COMPANIONS_MAX_WAIT_SECS: "5",
        OPC_COMPANIONS_POLL_INTERVAL_SECS: "0",
        OPC_STACK_CMD: tmp.stackCmd,
      },
      5000,
    );
    assert.equal(result.code, 1);
    assert.match(result.output, /invalid OPC_COMPANIONS_POLL_INTERVAL_SECS=0/);
    assert.equal(markerCalls(tmp.marker), 0);
  } finally {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
});
