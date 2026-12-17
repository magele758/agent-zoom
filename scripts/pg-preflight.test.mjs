import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import {
  checkPgDependency,
  formatPgDiagnostic,
  inspectLocalDockerPostgres,
  parsePgEndpoint,
  probeTcpPort,
} from "./lib/pg-preflight.mjs";

const loopback = "127.0.0.1";
const password = "fixture@secret:/?#%";
const encodedPassword = encodeURIComponent(password);
const localUrl = `postgres://opc:${encodedPassword}@${loopback}:5543/opc_os`;

async function listenOnEphemeralPort(t) {
  const connections = new Set();
  const server = net.createServer(socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    if (server.listening) await closeServer(server);
  });
  server.listen(0, loopback);
  await once(server, "listening");
  return server;
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  });
}

function mockSocketCreation(t, suppressConnect = false) {
  const createConnection = net.createConnection;
  const sockets = [];
  t.mock.method(net, "createConnection", (...args) => {
    const socket = createConnection(...args);
    sockets.push(socket);
    if (suppressConnect) {
      const emit = socket.emit;
      socket.emit = function (event, ...values) {
        // Simulate a connection with no completion signal while keeping a real local socket.
        return event === "connect" ? false : emit.call(this, event, ...values);
      };
    }
    return socket;
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
  });
  return sockets;
}

function dockerCommands(...responses) {
  const calls = [];
  const execFn = (command, args, options) => {
    const response = responses[calls.length];
    calls.push({ command, args, options });
    return { status: 0, stdout: "", stderr: "", ...response };
  };
  return { calls, execFn };
}

function assertFailure(result, cause) {
  assert.equal(result.configured, true);
  assert.equal(result.ok, false);
  assert.equal(result.cause, cause);
  assert.match(result.message, /\p{Script=Han}/u);
  assert.ok(Array.isArray(result.hints) && result.hints.length > 0);
}

function assertRedacted(value) {
  assert.equal(value.includes(password), false);
  assert.equal(value.includes(encodedPassword), false);
}

test("parsePgEndpoint decodes identifiers, defaults the port, and masks URL credentials", () => {
  const endpoint = parsePgEndpoint(`postgresql://db%20owner:${encodedPassword}@localhost/sales%20db`);
  assert.deepEqual(endpoint, {
    host: "localhost",
    port: 5432,
    database: "sales db",
    user: "db owner",
    urlRedacted: "postgresql://db%20owner:***@localhost/sales%20db",
    isLocal: true,
  });
  assertRedacted(JSON.stringify(endpoint));
  assert.equal(parsePgEndpoint(localUrl).port, 5543);
  assert.equal(parsePgEndpoint("postgres://reader@db.example.test/report").urlRedacted,
    "postgres://reader@db.example.test/report");
});

test("parsePgEndpoint excludes credentials supplied as URL options", () => {
  const optionPassword = "fixture-option-secret";
  const sslPassword = "fixture-ssl-secret";
  const endpoint = parsePgEndpoint(`${localUrl}?password=${optionPassword}&sslpassword=${sslPassword}`);
  assertRedacted(endpoint.urlRedacted);
  assert.equal(endpoint.urlRedacted.includes(optionPassword), false);
  assert.equal(endpoint.urlRedacted.includes(sslPassword), false);
});

test("parsePgEndpoint uses the PostgreSQL connection options that override the authority", () => {
  const endpoint = parsePgEndpoint(`${localUrl}?host=db.example.test&port=6543&user=reader`);
  assert.deepEqual(endpoint, {
    host: "db.example.test",
    port: 6543,
    user: "reader",
    database: "opc_os",
    isLocal: false,
    urlRedacted: "postgres://reader:***@db.example.test:6543/opc_os",
  });
  assert.equal(parsePgEndpoint(`${localUrl}?port=65536`), null);
});

test("parsePgEndpoint accepts only usable PostgreSQL endpoints and classifies local hosts", () => {
  for (const host of ["127.0.0.1", "localhost", "0.0.0.0", "[::1]"]) {
    assert.equal(parsePgEndpoint(`postgres://${host}/opc_os`).isLocal, true, host);
  }
  assert.equal(parsePgEndpoint("postgres://[::1]:5543/opc_os").host, "::1");
  assert.equal(parsePgEndpoint("postgres://db.example.test/opc_os").isLocal, false);
  assert.equal(parsePgEndpoint("postgres://127.0.0.2/opc_os").isLocal, false);
  for (const input of [undefined, "", "not a URL", "https://localhost/opc_os",
    "postgresql:///opc_os", "postgres:localhost/opc_os", "postgres://localhost:0/opc_os",
    "postgres://localhost:65536/opc_os", "postgres://opc:bad%ZZ@localhost/opc_os"]) {
    assert.equal(parsePgEndpoint(input), null, String(input));
  }
});

test("probeTcpPort connects to a real ephemeral loopback port and closes the socket", { timeout: 3000 }, async t => {
  const server = await listenOnEphemeralPort(t);
  const sockets = mockSocketCreation(t);
  const result = await probeTcpPort({ host: loopback, port: server.address().port });
  assert.equal(result.reachable, true);
  assert.ok(Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].destroyed, true);
});

test("probeTcpPort reports a real loopback connection refusal and closes the socket", { timeout: 3000 }, async t => {
  const server = await listenOnEphemeralPort(t);
  const port = server.address().port;
  await closeServer(server);
  const sockets = mockSocketCreation(t);
  const result = await probeTcpPort({ host: loopback, port });
  assert.equal(result.reachable, false);
  assert.equal(result.code, "ECONNREFUSED");
  assert.ok(Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].destroyed, true);
});

test("probeTcpPort clears a timed-out socket on a real ephemeral loopback port", { timeout: 3000 }, async t => {
  const server = await listenOnEphemeralPort(t);
  const sockets = mockSocketCreation(t, true);
  const result = await probeTcpPort({ host: loopback, port: server.address().port, timeoutMs: 30 });
  assert.equal(result.reachable, false);
  assert.equal(result.code, "ETIMEDOUT");
  assert.ok(Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].destroyed, true);
});

test("inspectLocalDockerPostgres stops after an unavailable Docker daemon or binary", () => {
  for (const response of [
    { status: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" },
    { status: 1, stderr: "dial unix /Users/example/.orbstack/run/docker.sock: connect: no such file or directory" },
    { status: null, error: Object.assign(new Error("spawnSync docker ENOENT"), { code: "ENOENT" }) },
  ]) {
    const { calls, execFn } = dockerCommands(response);
    const result = inspectLocalDockerPostgres({ execFn, timeoutMs: 125 });
    assert.equal(result.dockerAvailable, false);
    assert.equal(typeof result.dockerError, "string");
    assert.equal(result.container, "opc-postgres");
    assert.equal(result.containerExists, false);
    assert.equal(result.containerRunning, false);
    assert.equal(result.pgReady, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "docker");
    assert.equal(calls[0].args[0], "info");
    assert.equal(calls[0].options.encoding, "utf8");
    assert.equal(calls[0].options.timeout, 125);
  }
});

test("inspectLocalDockerPostgres separates missing and stopped containers and skips pg_isready", () => {
  for (const [response, exists] of [
    [{ status: 1, stderr: "Error: No such container: opc-postgres" }, false],
    [{ stdout: "false\n" }, true],
  ]) {
    const { calls, execFn } = dockerCommands({}, response);
    const result = inspectLocalDockerPostgres({ execFn });
    assert.equal(result.dockerAvailable, true);
    assert.equal(result.containerExists, exists);
    assert.equal(result.containerRunning, false);
    assert.equal(result.pgReady, false);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes("inspect"));
    assert.ok(calls[1].args.includes("opc-postgres"));
  }
});

test("inspectLocalDockerPostgres recognizes a daemon disconnect after the info check", () => {
  const { calls, execFn } = dockerCommands({}, {
    status: 1,
    stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
  });
  const result = inspectLocalDockerPostgres({ execFn });
  assert.equal(result.dockerAvailable, false);
  assert.equal(result.containerExists, false);
  assert.equal(result.containerRunning, false);
  assert.equal(result.pgReady, false);
  assert.equal(calls.length, 2);
});

test("inspectLocalDockerPostgres checks readiness only for running containers", () => {
  for (const [options, user, database, status] of [
    [{}, "opc", "opc_os", 0],
    [{ user: "reports", database: "archive" }, "reports", "archive", 1],
  ]) {
    const { calls, execFn } = dockerCommands({}, { stdout: "true\n" }, { status });
    const result = inspectLocalDockerPostgres({ container: "db-local", execFn, ...options });
    assert.equal(result.dockerAvailable, true);
    assert.equal(result.container, "db-local");
    assert.equal(result.containerExists, true);
    assert.equal(result.containerRunning, true);
    assert.equal(result.pgReady, status === 0);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].args[0], "exec");
    assert.ok(calls[2].args.includes("db-local"));
    assert.deepEqual(calls[2].args.slice(calls[2].args.indexOf("pg_isready")), ["pg_isready", "-U", user, "-d", database]);
  }
});

test("checkPgDependency skips work when absent, and safely rejects invalid URLs", async () => {
  const unused = () => assert.fail("an unconfigured or invalid URL must not probe TCP or Docker");
  const dependencies = { probeTcp: unused, inspectDockerFn: unused };
  assert.deepEqual(await checkPgDependency(dependencies), { configured: false, ok: true });
  assert.deepEqual(await checkPgDependency({ ...dependencies, pgUrl: "" }), { configured: false, ok: true });
  const result = await checkPgDependency({ ...dependencies, pgUrl: `not a URL: ${password}` });
  assertFailure(result, "invalid_url");
  assertRedacted(JSON.stringify(result));
  assertRedacted(formatPgDiagnostic(result));
});

test("checkPgDependency passes once TCP connects without calling Docker", { timeout: 3000 }, async t => {
  const server = await listenOnEphemeralPort(t);
  const port = server.address().port;
  const result = await checkPgDependency({
    pgUrl: `postgres://opc:${encodedPassword}@${loopback}:${port}/opc_os`,
    inspectDockerFn: () => assert.fail("TCP success must never require Docker"),
  });
  assert.deepEqual(Object.keys(result).sort(), ["configured", "endpoint", "latencyMs", "ok"]);
  assert.equal(result.configured, true);
  assert.equal(result.ok, true);
  assert.equal(result.endpoint.port, port);
  assert.ok(Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  assertRedacted(JSON.stringify(result));
});

test("checkPgDependency chooses actionable local Docker causes and masks diagnostic credentials", async () => {
  const stopped = { dockerAvailable: true, container: "db-local", containerExists: true, containerRunning: false, pgReady: false };
  for (const [docker, cause, hint] of [
    [{ ...stopped, dockerAvailable: false, containerExists: false, dockerError: `Cannot connect: ${localUrl} ${password}` },
      "docker_daemon_down", /open -a OrbStack/],
    [stopped, "container_stopped", /docker start.*db-local/],
    [{ ...stopped, containerExists: false }, "container_missing", /OPC_PG_CONTAINER|OPC_PG_URL/],
    [{ ...stopped, containerRunning: true }, "pg_not_ready", /pg_isready|端口/],
    [{ ...stopped, containerRunning: true, pgReady: true }, "pg_not_ready", /端口/],
  ]) {
    const result = await checkPgDependency({
      pgUrl: localUrl,
      container: "db-local",
      timeoutMs: 500,
      probeTcp: async options => {
        assert.deepEqual(options, { host: loopback, port: 5543, timeoutMs: 500 });
        return { reachable: false, code: "ECONNREFUSED", message: `Refused ${localUrl}`, latencyMs: 4 };
      },
      inspectDockerFn: options => {
        assert.equal(options.container, "db-local");
        return docker;
      },
    });
    assertFailure(result, cause);
    assert.equal(result.docker.container, "db-local");
    assert.equal(result.latencyMs, 4);
    assert.equal(result.code, "ECONNREFUSED");
    assertRedacted(JSON.stringify(result));
    const formatted = formatPgDiagnostic(result);
    assert.match(formatted, /127\.0\.0\.1:5543\/opc_os/);
    assert.match(formatted, hint);
    assert.ok(formatted.trim().split("\n").length >= 3);
    assertRedacted(formatted);
    if (cause === "docker_daemon_down") assert.match(formatted, /service\.env.*OPC_PG_URL/);
  }
});

test("checkPgDependency reports TCP failures when remote or Docker inspection is disabled", async () => {
  for (const [host, inspectDocker, code, cause] of [
    ["db.example.test", true, "ECONNREFUSED", "connection_refused"],
    ["db.example.test", true, "ETIMEDOUT", "timeout"],
    [loopback, false, "EHOSTUNREACH", "unreachable"],
  ]) {
    const result = await checkPgDependency({
      pgUrl: `postgres://opc:${encodedPassword}@${host}/opc_os`,
      inspectDocker,
      probeTcp: async () => ({ reachable: false, code, latencyMs: 24 }),
      inspectDockerFn: () => assert.fail("remote or opted-out checks must never invoke Docker"),
    });
    assertFailure(result, cause);
    assert.equal(result.code, code);
    assert.equal(result.latencyMs, 24);
    assert.equal(result.endpoint.host, host);
    assert.equal(result.docker, undefined);
  }
});

test("checkPgDependency keeps the TCP cause when IPv6 Docker container state is unknown", async () => {
  const { calls, execFn } = dockerCommands({}, {
    status: 1,
    stderr: `Error response from daemon: authorization denied by plugin for ${localUrl}`,
  });
  const result = await checkPgDependency({
    pgUrl: `postgres://opc:${encodedPassword}@[::1]:5543/opc_os`,
    probeTcp: async () => ({ reachable: false, code: "ECONNREFUSED", latencyMs: 3 }),
    inspectDockerFn: options => inspectLocalDockerPostgres({ ...options, execFn }),
  });
  assertFailure(result, "connection_refused");
  assert.equal(result.docker.dockerAvailable, true);
  assert.ok(result.docker.dockerError);
  assert.equal(calls.length, 2);
  const formatted = formatPgDiagnostic(result);
  assert.match(formatted, /\[::1\]:5543\/opc_os/);
  assertRedacted(JSON.stringify(result));
  assertRedacted(formatted);
});
