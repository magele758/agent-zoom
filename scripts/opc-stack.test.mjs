import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { checkOrStartPostgres, ensureOpcOsRunning, resolveConfiguredPgUrl } from "./opc-stack.mjs";

const loopback = "127.0.0.1";
const pgUrl = (port) => `postgres://opc@${loopback}:${port}/opc_os`;

async function stackPaths(t) {
  const zoomLocalDirPath = await mkdtemp(join(tmpdir(), "opc-stack-test-"));
  t.after(() => rm(zoomLocalDirPath, { recursive: true, force: true }));
  return {
    zoomLocalDirPath,
    serviceFile: join(zoomLocalDirPath, "service.env"),
    submitFilePath: join(zoomLocalDirPath, "submit.env"),
  };
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections?.();
  });
}

async function listen(t, server) {
  t.after(() => server.listening ? closeServer(server) : undefined);
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

function mockChild(t) {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.unref = t.mock.fn();
  t.after(() => child.stderr.destroy());
  return child;
}

test("PG URL resolution preserves environment and service.env precedence", async (t) => {
  const { serviceFile } = await stackPaths(t);
  const filePg = pgUrl(5541);
  const fileDatabase = pgUrl(5542);
  const processPg = pgUrl(5543);
  const processDatabase = pgUrl(5544);
  await writeFile(serviceFile, `OPC_PG_URL=${filePg}\nDATABASE_URL=${fileDatabase}\n`);

  assert.equal(resolveConfiguredPgUrl({
    env: { OPC_PG_URL: ` ${processPg} `, DATABASE_URL: processDatabase }, serviceFile,
  }), processPg);
  assert.equal(resolveConfiguredPgUrl({ env: { DATABASE_URL: processDatabase }, serviceFile }), processDatabase);
  assert.equal(resolveConfiguredPgUrl({ env: {}, serviceFile }), filePg);
  await writeFile(serviceFile, `DATABASE_URL=${fileDatabase}\n`);
  assert.equal(resolveConfiguredPgUrl({ env: {}, serviceFile }), fileDatabase);
});

test("unconfigured PG stays disabled without probing Docker or TCP", async (t) => {
  const { serviceFile } = await stackPaths(t);
  const unexpected = () => assert.fail("unconfigured PG should not be probed");
  assert.deepEqual(await checkOrStartPostgres(true, {
    env: { OPC_PG_CONTAINER: " custom-pg " }, serviceFile, execFn: unexpected, probeTcp: unexpected,
  }), { enabled: false, container: "custom-pg", ready: false });
});

test("reachable PG is ready even when Docker is unavailable", { timeout: 3000 }, async (t) => {
  const port = await listen(t, createTcpServer((socket) => socket.end()));
  const execFn = t.mock.fn(() => ({ status: null, error: Object.assign(new Error("no Docker"), { code: "ENOENT" }) }));

  const postgres = await checkOrStartPostgres(true, { env: { OPC_PG_URL: pgUrl(port) }, execFn });

  assert.equal(postgres.enabled, true);
  assert.equal(postgres.running, true);
  assert.equal(postgres.ready, true);
  assert.equal(postgres.check.ok, true);
  assert.equal(postgres.endpoint.host, loopback);
  assert.equal(postgres.endpoint.port, port);
  assert.equal(execFn.mock.callCount(), 0);
});

test("unreachable PG and a down Docker daemon fail before spawning OPC OS", { timeout: 3000 }, async (t) => {
  const paths = await stackPaths(t);
  const server = createTcpServer();
  const port = await listen(t, server);
  await closeServer(server);
  const execFn = t.mock.fn(() => ({ status: 1, stderr: "Cannot connect to the Docker daemon" }));
  const spawnFn = t.mock.fn();

  const postgres = await checkOrStartPostgres(true, { env: { OPC_PG_URL: pgUrl(port) }, execFn });
  assert.equal(postgres.ready, false);
  assert.equal(postgres.running, false);
  assert.equal(postgres.dockerAvailable, false);
  assert.equal(postgres.cause, "docker_daemon_down");
  assert.equal(postgres.check.code, "ECONNREFUSED");
  assert.deepEqual(execFn.mock.calls.map(({ arguments: [command, args] }) => [command, args[0]]), [["docker", "info"]]);

  const started = performance.now();
  await assert.rejects(ensureOpcOsRunning({ ...paths, postgres, spawnFn }), (error) => {
    assert.match(error.message, /PostgreSQL 前置探活失败/);
    assert.match(error.message, /Docker daemon/);
    assert.match(error.message, /OrbStack/);
    assert.ok(error.message.includes(`${loopback}:${port}/opc_os`));
    return true;
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `PG preflight failure took ${elapsed} ms`);
  assert.equal(spawnFn.mock.callCount(), 0);
});

test("up starts an existing stopped PG container and polls the configured TCP endpoint", { timeout: 3000 }, async (t) => {
  const port = 5545;
  const probeTcp = t.mock.fn(async () => {
    if (probeTcp.mock.callCount() === 2) return { reachable: true, latencyMs: 1 };
    return { reachable: false, latencyMs: 1, code: "ECONNREFUSED" };
  });
  const execFn = t.mock.fn((command, args) => {
    assert.equal(command, "docker");
    if (args[0] === "info") return { status: 0 };
    if (args[0] === "container") return { status: 0, stdout: "false\n" };
    assert.deepEqual(args, ["start", "--", "stack-pg"]);
    return { status: 0 };
  });

  const postgres = await checkOrStartPostgres(true, {
    env: { OPC_PG_URL: pgUrl(port), OPC_PG_CONTAINER: "stack-pg" },
    execFn, probeTcp, waitReadyTimeoutMs: 300, pollIntervalMs: 5,
  });

  assert.deepEqual(execFn.mock.calls.map(({ arguments: [, args] }) => args[0]), ["info", "container", "start"]);
  assert.equal(probeTcp.mock.callCount(), 3);
  for (const { arguments: [endpoint] } of probeTcp.mock.calls) {
    assert.equal(endpoint.host, loopback);
    assert.equal(endpoint.port, port);
  }
  assert.equal(postgres.check.ok, true);
  assert.equal(postgres.running, true);
  assert.equal(postgres.ready, true);
});

test("PG readiness polling honors its deadline even with a longer polling interval", { timeout: 3000 }, async (t) => {
  const probeTcp = t.mock.fn(async () => ({ reachable: false, latencyMs: 1, code: "ECONNREFUSED" }));
  const execFn = t.mock.fn((_command, args) => ({ status: 0, stdout: args[0] === "container" ? "false\n" : "" }));

  const started = performance.now();
  const postgres = await checkOrStartPostgres(true, {
    env: { OPC_PG_URL: pgUrl(5545) }, execFn, probeTcp, waitReadyTimeoutMs: 35, pollIntervalMs: 2000,
  });
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 500, `PG readiness exhausted its deadline after ${elapsed} ms`);
  assert.equal(postgres.running, true);
  assert.equal(postgres.ready, false);
  assert.equal(postgres.cause, "pg_not_ready");
  assert.match(postgres.message, /等待目标 TCP 端口就绪超时/);
  assert.equal(postgres.check.ok, false);
  assert.ok(probeTcp.mock.callCount() >= 2);
  assert.deepEqual(execFn.mock.calls.map(({ arguments: [, args] }) => args[0]), ["info", "container", "start"]);
});

test("a status check leaves a stopped PG container alone and a failed start skips polling", async (t) => {
  const probeTcp = t.mock.fn(async () => ({ reachable: false, latencyMs: 1, code: "ECONNREFUSED" }));
  const execFn = t.mock.fn((_command, args) => {
    if (args[0] === "start") return { status: 1 };
    return { status: 0, stdout: args[0] === "container" ? "false\n" : "" };
  });
  const options = { env: { OPC_PG_URL: pgUrl(5545) }, execFn, probeTcp };

  const status = await checkOrStartPostgres(false, options);
  assert.equal(status.cause, "container_stopped");
  assert.deepEqual(execFn.mock.calls.map(({ arguments: [, args] }) => args[0]), ["info", "container"]);

  const startup = await checkOrStartPostgres(true, options);
  assert.equal(startup.ready, false);
  assert.match(startup.message, /PostgreSQL 容器启动失败/);
  assert.equal(probeTcp.mock.callCount(), 2);
});

test("an early child exit interrupts the health wait and includes bounded stderr", { timeout: 3000 }, async (t) => {
  const paths = await stackPaths(t);
  const scriptPath = join(paths.zoomLocalDirPath, "zoom-local.mjs");
  const child = mockChild(t);
  const detail = "startup failed: missing database configuration";
  const spawnFn = t.mock.fn(() => {
    setImmediate(() => {
      child.emit("exit", 1, null);
      setImmediate(() => child.stderr.end(`${detail}\n${"x".repeat(16_384)}\n${detail}\n`));
    });
    return child;
  });

  const started = performance.now();
  await assert.rejects(ensureOpcOsRunning({ ...paths, spawnFn, scriptPath, pollIntervalMs: 2000 }), (error) => {
    assert.match(error.message, /(?:退出[^\n]*1|(?:exit|code)[^\n]*\b1\b)/i);
    assert.ok(error.message.includes(detail), error.message.slice(0, 150));
    assert.ok(Buffer.byteLength(error.message) < 10_000, "stderr should be capped near 8 KiB");
    return true;
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `child exit diagnostic took ${elapsed} ms`);
  assert.equal(spawnFn.mock.callCount(), 1);
  const [executable, args, options] = spawnFn.mock.calls[0].arguments;
  assert.equal(executable, process.execPath);
  assert.deepEqual(args, [scriptPath]);
  assert.deepEqual(options.stdio, ["ignore", "ignore", "pipe"]);
});

test("an async child spawn error rejects the health wait", { timeout: 3000 }, async (t) => {
  const paths = await stackPaths(t);
  const child = mockChild(t);
  const spawnFn = () => {
    setImmediate(() => child.emit("error", new Error("fixture spawn ENOENT")));
    return child;
  };

  await assert.rejects(ensureOpcOsRunning({ ...paths, spawnFn, pollIntervalMs: 2000 }), /fixture spawn ENOENT/);
});

test("the startup deadline cancels a pending health request and releases stderr", { timeout: 3000 }, async (t) => {
  const paths = await stackPaths(t);
  const child = mockChild(t);
  const spawnFn = () => {
    writeFileSync(paths.submitFilePath, "WORKFLOW_SUBMIT_TOKEN=fixture-submit-token\n");
    return child;
  };
  const fetchFn = t.mock.fn(() => new Promise(() => {}));

  await assert.rejects(ensureOpcOsRunning({ ...paths, spawnFn, fetchFn, timeoutMs: 50 }), /启动本机 OPC OS 超时/);

  assert.equal(fetchFn.mock.callCount(), 1);
  assert.equal(fetchFn.mock.calls[0].arguments[1].signal.aborted, true);
  assert.equal(child.stderr.destroyed, true);
});

test("a healthy existing OPC OS is reused even when PG preflight failed", { timeout: 3000 }, async (t) => {
  const paths = await stackPaths(t);
  const requests = [];
  const port = await listen(t, createHttpServer((request, response) => {
    requests.push(request.url);
    response.writeHead(request.url === "/api/health" ? 200 : 404);
    response.end("{}");
  }));
  const origin = `http://${loopback}:${port}`;
  const token = "fixture-submit-token";
  await writeFile(paths.submitFilePath, `OPC_URL=${origin}\nWORKFLOW_SUBMIT_TOKEN=${token}\n`);
  const spawnFn = t.mock.fn();

  const connection = await ensureOpcOsRunning({ ...paths, postgres: { enabled: true, ready: false }, spawnFn });

  assert.deepEqual(connection, { origin, token });
  assert.deepEqual(requests, ["/api/health"]);
  assert.equal(spawnFn.mock.callCount(), 0);
});

test("a newly healthy OPC OS is detached along with its stderr pipe", { timeout: 3000 }, async (t) => {
  const paths = await stackPaths(t);
  const child = mockChild(t);
  child.stderr.unref = t.mock.fn();
  const origin = "http://127.0.0.1:52328";
  const token = "fixture-submit-token";
  const spawnFn = t.mock.fn(() => {
    writeFileSync(paths.submitFilePath, `OPC_URL=${origin}\nWORKFLOW_SUBMIT_TOKEN=${token}\n`);
    return child;
  });
  const fetchFn = t.mock.fn(async () => ({ ok: true }));

  const connection = await ensureOpcOsRunning({ ...paths, spawnFn, fetchFn, timeoutMs: 500, pollIntervalMs: 10 });

  assert.deepEqual(connection, { origin, token });
  assert.equal(spawnFn.mock.callCount(), 1);
  assert.equal(child.unref.mock.callCount(), 1);
  assert.ok(child.stderr.destroyed || child.stderr.unref.mock.callCount() === 1);
  assert.equal(new URL(fetchFn.mock.calls[0].arguments[0]).pathname, "/api/health");
});
