import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, mkdir, copyFile, symlink, readFile, writeFile, stat, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";

const root = resolve(import.meta.dirname, "..");
const listen = async (server, port = 0) => {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const close = server => new Promise(resolve => server.close(resolve));

async function unusedPorts(count = 1) {
  const reservations = Array.from({ length: count }, () => createServer());
  try {
    return await Promise.all(reservations.map(server => listen(server)));
  } finally {
    await Promise.all(reservations.map(close));
  }
}

function launch(t, dir, port, checkout = root, { args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [join(checkout, "scripts", "zoom-local.mjs"), ...args], {
    cwd: checkout,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      KUNLUN_LOCAL_DIR: dir,
      OPC_ACTIVITY_INDEX: "0",
      PORT: String(port),
      WORKFLOW_CONFIG: join(dir, "unrelated-shell-config"),
      OPC_PG_URL: "",
      DATABASE_URL: "",
      ZOOM_SUPERVISED: "0",
      ZOOM_FORCE_BUILD: "0",
      OPC_FORCE_BUILD: "0",
      ZOOM_SKIP_BUILD: "0",
      ...env,
    },
  });
  let output = "";
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", data => {
    stdout += data;
    output += data;
  });
  child.stderr.setEncoding("utf8").on("data", data => {
    stderr += data;
    output += data;
  });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, output, stdout, stderr }));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    return done;
  };
  t.after(stop);
  return { child, done, stop, output: () => output };
}

async function waitFor(active, predicate, description, timeoutMs = 20000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (active.child.exitCode !== null || active.child.signalCode !== null) {
      assert.fail(description + ": " + (await active.done).output);
    }
    if (await predicate()) return;
    await delay(35);
  }
  assert.fail(description + " timeout: " + active.output());
}

async function waitForService(active, port, timeoutMs) {
  await waitFor(active, () =>
    fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(1000) }).then(
      response => response.ok,
      () => false
    ), "startup", timeoutMs);
}

async function sandboxCheckout(t, { realService = false } = {}) {
  const sandbox = await mkdtemp(join(tmpdir(), "kunlun-zoom-local-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const checkout = join(sandbox, "checkout");
  const directory = join(sandbox, "persistent");
  await mkdir(join(checkout, "scripts"), { recursive: true });
  await mkdir(join(checkout, "web"));
  await copyFile(join(root, "web", "index.html"), join(checkout, "web", "index.html"));
  await copyFile(join(root, "scripts", "zoom-local.mjs"), join(checkout, "scripts", "zoom-local.mjs"));
  await cp(join(root, "scripts", "lib"), join(checkout, "scripts", "lib"), { recursive: true });
  await symlink(join(root, "node_modules"), join(checkout, "node_modules"), "dir");
  if (realService) {
    for (const name of ["vite.config.ts", "package.json"]) await copyFile(join(root, name), join(checkout, name));
    for (const path of ["src", "web/src"]) await symlink(join(root, path), join(checkout, path), "dir");
  }
  return { sandbox, checkout, directory };
}

async function countedBuildCheckout(t) {
  const { sandbox, checkout, directory } = await sandboxCheckout(t);
  const marker = join(sandbox, "build-count");
  await writeFile(join(checkout, "package.json"), JSON.stringify({
    private: true,
    type: "module",
    scripts: { build: "node scripts/test-build.mjs" },
  }));
  await writeFile(join(checkout, "scripts", "test-build.mjs"), `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, "build\\n");
mkdirSync("web/dist/assets", { recursive: true });
writeFileSync("web/dist/index.html", '<script src="/assets/app.js"></script>');
writeFileSync("web/dist/assets/app.js", "void 0;");
`);
  // Stub the server only in the launcher tests. The persistence test uses the real server and Vite build.
  await mkdir(join(checkout, "src", "server"), { recursive: true });
  await writeFile(join(checkout, "src", "server", "index.ts"), `
import { createServer } from "node:http";
createServer((req, res) => {
  if (req.url === "/api/zoom/projects") {
    if (req.headers.authorization === "Bearer " + process.env.WORKFLOW_SUBMIT_TOKEN) {
      return res.end('{"projects":[]}');
    }
    res.statusCode = 401;
    return res.end();
  }
  res.end('{"ok":true,"sharedLocal":true}');
}).listen(Number(process.env.PORT), "127.0.0.1");
`);
  const bin = join(sandbox, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2\nexit 1\n", {
    mode: 0o700,
  });
  const pathEnv = { PATH: bin + delimiter + (process.env.PATH ?? "") };
  const buildCount = async () => {
    const contents = await readFile(marker, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return contents.split("\n").filter(Boolean).length;
  };
  return { checkout, directory, pathEnv, buildCount, stateFile: join(directory, "startup-backoff.json") };
}

// Build real UI assets in an isolated checkout, then run the same foreground server as npm run zoom:local.
test(
  "fresh persistent local service survives restart and a second launch identifies it with its saved submit credential",
  { timeout: 120000 },
  async t => {
    const { sandbox, checkout, directory } = await sandboxCheckout(t, { realService: true });
    const [port] = await unusedPorts();
    const origin = "http://127.0.0.1:" + port;
    let active;
    const stop = async () => {
      if (!active) return;
      await active.stop();
      active = undefined;
    };
    const start = async () => {
      active = launch(t, directory, port, checkout);
      await waitForService(active, port, 60000);
    };
    await start();
    const serviceFile = join(directory, "service.env"),
      submitFile = join(directory, "submit.env");
    const original = await readFile(serviceFile, "utf8"),
      submitText = await readFile(submitFile, "utf8");
    const submit = parseEnv(submitText),
      headers = { authorization: "Bearer " + submit.WORKFLOW_SUBMIT_TOKEN };
    assert.equal((await stat(serviceFile)).mode & 0o777, 0o600);
    assert.equal((await stat(submitFile)).mode & 0o777, 0o600);
    assert.ok(submit.WORKFLOW_SUBMIT_TOKEN.length >= 24);
    assert.equal(submit.KUNLUN_URL, origin);
    assert.deepEqual(await (await fetch(origin + "/api/workflows/enabled")).json(), { enabled: false });
    assert.equal((await fetch(origin + "/", {})).status, 200);
    const response = await fetch(origin + "/api/zoom/projects", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "保留这个产品" }),
    });
    assert.equal(response.status, 200);
    const retry = await launch(t, directory, port, checkout).done;
    assert.equal(retry.code, 0, retry.output);
    assert.match(retry.output, /已在运行/);
    assert.equal(retry.output.split("\n")[0], "全局看板 " + origin + "/");
    assert.ok(retry.output.includes(origin + "/#projects"));
    assert.equal(retry.output.includes(submit.WORKFLOW_SUBMIT_TOKEN), false);
    assert.equal(await readFile(serviceFile, "utf8"), original);

    await stop();
    const optional = join(sandbox, "old-demo.json");
    await writeFile(optional, JSON.stringify({ workspace: join(sandbox, "missing-workspace"), backend: "local-demo" }));
    const migrated = original + "KUNLUN_OPTIONAL_DEMO_CONFIG=" + JSON.stringify(optional) + "\n";
    await writeFile(serviceFile, migrated);
    await start();
    assert.ok(active.output().includes("执行器已暂停"));
    assert.deepEqual(await (await fetch(origin + "/api/workflows/enabled")).json(), { enabled: false });
    assert.equal(
      (await (await fetch(origin + "/api/zoom/projects", { headers })).json()).projects[0].name,
      "保留这个产品"
    );
    assert.equal(await readFile(serviceFile, "utf8"), migrated);
    assert.equal(await readFile(submitFile, "utf8"), submitText);
    await stop();

    await mkdir(join(sandbox, "missing-workspace"));
    await start();
    assert.deepEqual(await (await fetch(origin + "/api/workflows/enabled")).json(), { enabled: true });
    assert.equal(await readFile(serviceFile, "utf8"), migrated);
    await stop();
  }
);

test(
  "an occupied port never becomes a successful local connection and a foreign HTTP service gets no credential",
  { timeout: 25000 },
  async t => {
    const directory = await mkdtemp(join(tmpdir(), "kunlun-taken-port-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    let pretendKunlun = false;
    const requests = [];
    const other = createServer((req, res) => {
      requests.push({ url: req.url, authorized: !!req.headers.authorization });
      if (pretendKunlun && req.url === "/api/zoom/projects") res.writeHead(401);
      res.end(JSON.stringify(pretendKunlun ? { ok: true, sharedLocal: true } : { unrelated: true }));
    });
    const port = await listen(other);
    t.after(() => close(other));
    const serviceFile = join(directory, "service.env");
    const original = "PORT=" + port + "\nWORKFLOW_SUBMIT_TOKEN=" + randomBytes(24).toString("hex") + "\n";
    await writeFile(serviceFile, original, { mode: 0o600 });
    const occupied = await launch(t, directory, port).done;
    assert.equal(occupied.code, 1);
    assert.match(occupied.output, /端口.*占用/);
    assert.deepEqual(requests, [{ url: "/api/health", authorized: false }]);
    pretendKunlun = true;
    const wrong = await launch(t, directory, port).done;
    assert.equal(wrong.code, 1);
    assert.equal(requests.at(-1).url, "/api/zoom/projects");
    assert.equal(await readFile(serviceFile, "utf8"), original);
    await assert.rejects(stat(join(directory, "chatroom.db")), { code: "ENOENT" });
  }
);

test("an unreachable PG aborts an interactive launch without building and redacts credentials", { timeout: 20000 }, async t => {
  const { checkout, directory, pathEnv, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port, pgPort] = await unusedPorts(2);
  const password = "interactive-test-pg-password";
  const pgUrl = "postgres://opc:" + password + "@127.0.0.1:" + pgPort + "/opc_os";
  const result = await launch(t, directory, port, checkout, {
    args: ["--rebuild"],
    env: { ...pathEnv, OPC_PG_URL: pgUrl, ZOOM_BACKOFF_BASE_MS: "60000", ZOOM_BACKOFF_MAX_MS: "60000" },
  }).done;

  assert.equal(result.code, 1, result.output);
  assert.equal(await buildCount(), 0);
  assert.match(result.stderr, /PostgreSQL 前置探活失败/);
  assert.match(result.stderr, /恢复步骤：[\s\S]*OrbStack/);
  assert.doesNotMatch(result.output, /退避|at (?:TCPConnectWrap|Socket)\./);
  assert.equal(result.output.includes(password), false);
  const stateText = await readFile(stateFile, "utf8");
  assert.equal(stateText.includes(password), false);
  assert.equal(JSON.parse(stateText).consecutiveFailures, 1);
});

test("the launcher reuses a fresh build, detects source changes, and honors build overrides", { timeout: 60000 }, async t => {
  const { checkout, directory, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port] = await unusedPorts();
  const start = async (count, options) => {
    const active = launch(t, directory, port, checkout, options);
    await waitForService(active, port);
    assert.equal(await buildCount(), count, active.output());
    return active;
  };
  const restart = async (count, options) => {
    const active = await start(count, options);
    return active.stop();
  };

  const missing = await launch(t, directory, port, checkout, { args: ["--no-build"] }).done;
  assert.equal(missing.code, 1, missing.output);
  assert.match(missing.stderr, /无法跳过前端构建/);
  assert.equal(await buildCount(), 0);

  const active = await start(1);
  await writeFile(stateFile, '{"circuitOpen":true}');
  const duplicate = await launch(t, directory, port, checkout, {
    args: ["--rebuild"],
    env: { OPC_PG_URL: "a deliberately invalid PG URL" },
  }).done;
  assert.equal(duplicate.code, 0, duplicate.output);
  assert.match(duplicate.stdout, /当前OPC OS已在运行/);
  assert.equal(await buildCount(), 1);
  await assert.rejects(stat(stateFile), { code: "ENOENT" });
  await active.stop();

  const cached = await restart(1);
  assert.match(cached.stdout, /跳过前端构建/);
  const source = join(checkout, "web", "index.html");
  await writeFile(source, (await readFile(source, "utf8")) + "\n<!-- edited frontend input -->\n");
  await restart(1, { args: ["--no-build"] });
  await restart(1, { args: ["--skip-build"] });
  await restart(1, { env: { ZOOM_SKIP_BUILD: "1" } });
  await restart(2);
  await restart(3, { args: ["--rebuild"] });
  await restart(4, { args: ["--force-build", "--no-build"] });
  await restart(5, { env: { ZOOM_FORCE_BUILD: "1" } });
  await restart(6, { env: { OPC_FORCE_BUILD: "1" } });
});

test("preflight and help report results without building or starting a service", { timeout: 20000 }, async t => {
  const { checkout, directory, pathEnv, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port, pgPort] = await unusedPorts(2);
  const serviceFile = join(directory, "service.env");
  const submitFile = join(directory, "submit.env");
  const help = await launch(t, directory, port, checkout, { args: ["--help"] }).done;
  assert.equal(help.code, 0, help.output);
  assert.match(help.stdout, /--check-only/);
  assert.match(help.stdout, /--rebuild/);
  await assert.rejects(stat(serviceFile), { code: "ENOENT" });

  const check = await launch(t, directory, port, checkout, { args: ["--check-only"] }).done;
  assert.equal(check.code, 0, check.output);
  assert.match(check.stdout, /PostgreSQL/);
  assert.match(check.stdout, /构建/);
  const service = parseEnv(await readFile(serviceFile, "utf8"));
  const submit = parseEnv(await readFile(submitFile, "utf8"));
  assert.equal(service.WORKFLOW_SUBMIT_TOKEN, submit.WORKFLOW_SUBMIT_TOKEN);

  const password = "preflight-test-pg-password";
  const result = await launch(t, directory, port, checkout, {
    args: ["--preflight", "--json"],
    env: { ...pathEnv, DATABASE_URL: "postgresql://opc:" + password + "@127.0.0.1:" + pgPort + "/opc_os" },
  }).done;
  assert.equal(result.code, 1, result.output);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.config.ok, true);
  assert.equal(report.pg.configured, true);
  assert.equal(report.pg.ok, false);
  assert.ok(report.pg.hints.length > 0);
  assert.equal(report.build.needsBuild, true);
  assert.equal(report.build.reason, "missing_index");
  assert.equal(result.output.includes(password), false);
  assert.equal(result.output.includes(service.WORKFLOW_SUBMIT_TOKEN), false);
  assert.equal(await buildCount(), 0);
  await assert.rejects(stat(stateFile), { code: "ENOENT" });
  await assert.rejects(stat(join(directory, "chatroom.db")), { code: "ENOENT" });
});

test("supervised PG failures back off, open the circuit, and clear it after a successful startup", { timeout: 25000 }, async t => {
  const { checkout, directory, pathEnv, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port, pgPort] = await unusedPorts(2);
  await mkdir(directory);
  await writeFile(join(directory, "service.env"), [
    "PORT=" + port,
    "WORKFLOW_SUBMIT_TOKEN=" + randomBytes(24).toString("hex"),
    "OPC_PG_URL=postgresql://opc:supervised-test-pg-password@127.0.0.1:" + pgPort + "/opc_os",
    "",
  ].join("\n"));
  const env = {
    ...pathEnv,
    ZOOM_SUPERVISED: "1",
    ZOOM_BACKOFF_BASE_MS: "40",
    ZOOM_BACKOFF_MAX_MS: "120",
    ZOOM_CIRCUIT_THRESHOLD: "3",
  };
  for (const attempt of [1, 2, 3]) {
    const result = await launch(t, directory, port, checkout, { env }).done;
    const opened = attempt === 3;
    assert.equal(result.code, opened ? 0 : 1, result.output);
    assert.match(result.stderr, opened ? /熔断已打开/ : /退避.*秒/);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.consecutiveFailures, attempt);
    assert.equal(state.circuitOpen, opened);
    assert.equal(await buildCount(), 0);
  }
  const serviceFile = join(directory, "service.env");
  const service = await readFile(serviceFile, "utf8");
  await writeFile(serviceFile, service.replace(/^OPC_PG_URL=.*$/m, "OPC_PG_URL="));
  const recovered = launch(t, directory, port, checkout, { env });
  await waitForService(recovered, port);
  assert.equal(await buildCount(), 1);
  await assert.rejects(stat(stateFile), { code: "ENOENT" });
  await recovered.stop();
});

test("the supervised launcher rechecks PG after waiting and starts in the same process", { timeout: 45000 }, async t => {
  const { checkout, directory, pathEnv, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port, pgPort] = await unusedPorts(2);
  const active = launch(t, directory, port, checkout, {
    env: {
      ...pathEnv,
      OPC_PG_URL: "postgresql://opc@127.0.0.1:" + pgPort + "/opc_os",
      ZOOM_SUPERVISED: "1",
      ZOOM_BACKOFF_BASE_MS: "2000",
      ZOOM_BACKOFF_MAX_MS: "2000",
    },
  });
  await waitFor(active, () => /退避.*秒/.test(active.output()), "PG backoff");
  assert.equal(await buildCount(), 0);
  const pg = createTcpServer(socket => socket.end());
  await listen(pg, pgPort);
  t.after(() => close(pg));
  await waitForService(active, port, 30000);
  assert.equal(await buildCount(), 1);
  await assert.rejects(stat(stateFile), { code: "ENOENT" });
  await active.stop();
});

test("SIGTERM interrupts a supervised PG retry before the delay completes", { timeout: 25000 }, async t => {
  const { checkout, directory, pathEnv, buildCount } = await countedBuildCheckout(t);
  const [port, pgPort] = await unusedPorts(2);
  const active = launch(t, directory, port, checkout, {
    env: {
      ...pathEnv,
      OPC_PG_URL: "postgresql://opc@127.0.0.1:" + pgPort + "/opc_os",
      ZOOM_SUPERVISED: "1",
      ZOOM_BACKOFF_BASE_MS: "60000",
      ZOOM_BACKOFF_MAX_MS: "60000",
    },
  });
  await waitFor(active, () => /退避.*秒/.test(active.output()), "PG backoff");
  const result = await active.stop();
  assert.equal(result.code, 0, result.output);
  assert.equal(result.signal, null);
  assert.equal(await buildCount(), 0);
});

test("a service initialization error is recorded and exits even if the import opened a handle", { timeout: 20000 }, async t => {
  const { checkout, directory, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port] = await unusedPorts();
  await writeFile(join(checkout, "src", "server", "index.ts"), `
setInterval(() => {}, 1000);
throw new Error("test service initialization failure");
`);
  const result = await launch(t, directory, port, checkout).done;
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /服务加载或初始化失败.*test service initialization failure/);
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.lastReason, "服务加载或初始化失败");
  assert.equal(state.consecutiveFailures, 1);
  assert.equal(await buildCount(), 1);
});

test("repeated supervised service initialization failures trip the circuit breaker and exit 0", { timeout: 25000 }, async t => {
  const { checkout, directory, buildCount, stateFile } = await countedBuildCheckout(t);
  const [port] = await unusedPorts();
  await writeFile(join(checkout, "src", "server", "index.ts"), `
throw new Error("persistent auth failure");
`);
  const env = {
    ZOOM_SUPERVISED: "1",
    ZOOM_BACKOFF_BASE_MS: "30",
    ZOOM_BACKOFF_MAX_MS: "90",
    ZOOM_CIRCUIT_THRESHOLD: "2",
  };
  const first = await launch(t, directory, port, checkout, { env }).done;
  assert.equal(first.code, 1, first.output);
  assert.match(first.stderr, /启动退避/);
  assert.equal(await buildCount(), 1);

  const second = await launch(t, directory, port, checkout, { env }).done;
  assert.equal(second.code, 0, second.output);
  assert.match(second.stderr, /熔断已打开/);
  assert.equal(await buildCount(), 1);
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.consecutiveFailures, 2);
  assert.equal(state.circuitOpen, true);
});
