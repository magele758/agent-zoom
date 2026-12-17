#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { checkPgDependency, formatPgDiagnostic, inspectLocalDockerPostgres } from "./lib/pg-preflight.mjs";
import { isMainModule } from "./local-services.mjs";

const root = resolve(import.meta.dirname, "..");
const defaultZoomLocalDir = join(root, "data", "zoom-local");
const zoomLocalDir = resolve(process.env.KUNLUN_LOCAL_DIR || defaultZoomLocalDir);
const submitFile = join(zoomLocalDir, "submit.env");
const pidsFile = join(root, "data", "companion-runtime", "pids.json");
const stderrLimit = 8 * 1024;

export function resolveConfiguredPgUrl({
  env = process.env,
  serviceFile = join(resolve(env.KUNLUN_LOCAL_DIR || defaultZoomLocalDir), "service.env"),
} = {}) {
  if (env.OPC_PG_URL) return env.OPC_PG_URL.trim();
  if (env.DATABASE_URL) return env.DATABASE_URL.trim();
  try {
    const serviceEnv = parseEnv(readFileSync(serviceFile, "utf8"));
    return (serviceEnv.OPC_PG_URL || serviceEnv.DATABASE_URL || "").trim();
  } catch {
    return "";
  }
}

export async function checkOrStartPostgres(ensureRunning = false, {
  env = process.env,
  serviceFile,
  pgUrl = resolveConfiguredPgUrl({ env, serviceFile }),
  container = (env.OPC_PG_CONTAINER || "opc-postgres").trim(),
  execFn = spawnSync,
  timeoutMs = 1500,
  waitReadyTimeoutMs = 10_000,
  pollIntervalMs = 250,
  probeTcp,
  inspectDockerFn = (options) => inspectLocalDockerPostgres({ ...options, execFn }),
} = {}) {
  if (!pgUrl) return { enabled: false, container, ready: false };

  const checkOptions = { pgUrl, container, timeoutMs, inspectDocker: true, probeTcp, inspectDockerFn };
  let check = await checkPgDependency(checkOptions);
  if (!check.configured) return { enabled: false, container, ready: false };

  if (!check.ok && ensureRunning && check.docker?.dockerAvailable
    && check.docker.containerExists && !check.docker.containerRunning) {
    const deadline = performance.now() + waitReadyTimeoutMs;
    const started = execFn("docker", ["start", "--", container], {
      stdio: "ignore",
      timeout: Math.max(1, Math.floor(waitReadyTimeoutMs)),
    });
    if (started.status === 0) {
      // Docker confirmed the start. Refresh TCP readiness without repeating Docker checks.
      const runningDocker = { ...check.docker, containerRunning: true, pgReady: undefined };
      do {
        check = await checkPgDependency({
          ...checkOptions,
          timeoutMs: Math.max(1, Math.min(timeoutMs, deadline - performance.now())),
          inspectDockerFn: () => runningDocker,
        });
        const remainingMs = deadline - performance.now();
        if (check.ok || remainingMs <= 0) break;
        await delay(Math.min(pollIntervalMs, remainingMs));
      } while (performance.now() < deadline);
      if (!check.ok) {
        check = { ...check, message: "PostgreSQL 容器已启动，但等待目标 TCP 端口就绪超时。" };
      }
    } else {
      check = { ...check, message: "PostgreSQL 容器启动失败，请检查 Docker 容器状态。" };
    }
  }

  return {
    enabled: true,
    container,
    endpoint: check.endpoint,
    running: check.ok || Boolean(check.docker?.containerRunning),
    ready: check.ok,
    dockerAvailable: check.ok ? (check.docker?.dockerAvailable ?? true) : Boolean(check.docker?.dockerAvailable),
    ...(check.ok ? {} : { cause: check.cause, message: check.message, hints: check.hints }),
    check,
  };
}

const usage = `用法: node scripts/opc-stack.mjs <up|status|verify|stop>
  up      启动或连接本机 OPC OS，自动拉起 Commerce / GTM / Ops / Data Analysis 服务并纳管公司 7 层全景
  status  查看全部服务健康状态、1 号变现试点进度与核心经营指标
  verify  执行一次端到端首单商业闭环自检（UTM获客 -> 激活 -> 离线License发码验签 -> DuckDB漏斗）
  stop    停止由 stack 自动拉起的附属后台服务`;

function readSubmit(file) {
  let env;
  try {
    env = parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!env.WORKFLOW_SUBMIT_TOKEN) return null;
  return {
    origin: env.OPC_URL || env.KUNLUN_URL || "http://127.0.0.1:52328",
    token: env.WORKFLOW_SUBMIT_TOKEN,
  };
}

async function api(conn, path, payload) {
  const res = await fetch(new URL(path, conn.origin), {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${conn.token}`,
      "content-type": "application/json",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `HTTP ${res.status}`);
  return body;
}

export async function ensureOpcOsRunning({
  postgres,
  zoomLocalDirPath = zoomLocalDir,
  submitFilePath = join(zoomLocalDirPath, "submit.env"),
  spawnFn = spawn,
  fetchFn = fetch,
  timeoutMs = 25_000,
  pollIntervalMs = 400,
  scriptPath = "scripts/zoom-local.mjs",
} = {}) {
  async function readHealthyConnection(startupSignal) {
    const conn = readSubmit(submitFilePath);
    if (!conn) return null;
    const healthTimeout = AbortSignal.timeout(1500);
    const signal = startupSignal ? AbortSignal.any([startupSignal, healthTimeout]) : healthTimeout;
    try {
      const response = await fetchFn(new URL("/api/health", conn.origin), { signal });
      return response.ok ? conn : null;
    } catch {
      return null;
    }
  }

  const existing = await readHealthyConnection();
  if (existing) return existing;
  if (postgres?.enabled && !postgres.ready) {
    throw new Error(formatPgDiagnostic(postgres.check) || "PostgreSQL 前置探活失败");
  }

  mkdirSync(zoomLocalDirPath, { mode: 0o700, recursive: true });
  const child = spawnFn(process.execPath, [scriptPath], {
    cwd: root,
    env: { ...process.env, KUNLUN_LOCAL_DIR: resolve(zoomLocalDirPath), ZOOM_SUPERVISED: "0" },
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.unref();

  const startup = new AbortController();
  const { signal } = startup;
  const stderr = child.stderr;
  let stderrTail = Buffer.alloc(0);
  function captureStderr(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderrTail = Buffer.concat([stderrTail, bytes.subarray(-stderrLimit)]).subarray(-stderrLimit);
  }
  stderr?.on("data", captureStderr);

  let startupTimer;
  const failed = new Promise((_, reject) => {
    startupTimer = setTimeout(() => {
      reject(new Error("启动本机 OPC OS 超时，请检查 npm run opc:start 输出"));
    }, timeoutMs);

    function reportFailure(message, cause) {
      if (signal.aborted) return;
      clearTimeout(startupTimer);
      startup.abort();

      function rejectWithStderr() {
        const summary = stderrTail.toString("utf8").trim();
        reject(new Error(summary ? `${message}\n${summary}` : message, { cause }));
      }

      if (!stderr || stderr.readableEnded || stderr.destroyed) {
        rejectWithStderr();
        return;
      }

      // The exit event can arrive before the pipe delivers its last bytes.
      const drainTimer = setTimeout(onDrained, 50);
      stderr.once("close", onDrained);
      function onDrained() {
        clearTimeout(drainTimer);
        stderr.off("close", onDrained);
        rejectWithStderr();
      }
    }

    child.once("error", (error) => reportFailure(`启动本机 OPC OS 子进程失败（${error.message}）`, error));
    child.once("exit", (code, exitSignal) => {
      if (code === 0) {
        // Exit 0 may mean another instance is already running, or a supervised circuit-open exit.
        void readHealthyConnection(signal).then((conn) => {
          if (!conn && !signal.aborted) {
            reportFailure("启动本机 OPC OS 子进程以退出码 0 提前结束，但健康检查未就绪");
          }
        });
        return;
      }
      const reason = exitSignal ? `信号 ${exitSignal}` : `退出码 ${code}`;
      reportFailure(`启动本机 OPC OS 子进程提前退出（${reason}）`);
    });
  });

  async function waitForHealth() {
    try {
      while (!signal.aborted) {
        const conn = await readHealthyConnection(signal);
        if (signal.aborted) break;
        if (conn) return conn;
        await delay(pollIntervalMs, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    return failed;
  }

  let ready = false;
  try {
    const conn = await Promise.race([waitForHealth(), failed]);
    ready = true;
    return conn;
  } finally {
    clearTimeout(startupTimer);
    startup.abort();
    stderr?.off("data", captureStderr);
    if (ready && typeof stderr?.unref === "function") {
      // Keep draining logs while the CLI finishes, without keeping it alive.
      stderr.resume();
      stderr.unref();
    } else {
      stderr?.destroy();
    }
  }
}

function connectZoomCli() {
  if (existsSync(submitFile)) {
    spawnSync(process.execPath, ["scripts/zoom.mjs", "connect", submitFile], {
      cwd: root,
      stdio: "ignore",
    });
  }
}

function stopCompanions() {
  if (!existsSync(pidsFile)) return { stopped: [] };
  const pids = JSON.parse(readFileSync(pidsFile, "utf8"));
  const stopped = [];
  for (const [id, pid] of Object.entries(pids)) {
    if (typeof pid === "number" && pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
        stopped.push({ id, pid });
      } catch {
        // already exited
      }
    }
  }
  rmSync(pidsFile, { force: true });
  return { stopped };
}

async function runCli(cmd) {
  if (!["up", "status", "verify", "stop"].includes(cmd)) {
    console.log(usage);
    process.exitCode = cmd === "help" || cmd === "--help" ? 0 : 1;
    return;
  }
  if (cmd === "stop") {
    console.log(JSON.stringify(stopCompanions(), null, 2));
    return;
  }

  const postgres = await checkOrStartPostgres(cmd === "up");
  const conn = await ensureOpcOsRunning({ postgres });
  connectZoomCli();

  if (cmd === "up") {
    const bootstrap = await api(conn, "/api/opc/commercial/bootstrap", {});
    const ensured = await api(conn, "/api/opc/commercial/services/ensure", {});
    const overview = await api(conn, "/api/opc/commercial/overview");
    console.log(
      JSON.stringify(
        {
          ok: true,
          opcOsOrigin: conn.origin,
          cockpitUrl: `${conn.origin}/#commercial`,
          businessLinesUrl: `${conn.origin}/#business-lines`,
          inboxUrl: `${conn.origin}/#inbox`,
          postgres,
          bootstrap,
          startedServices: ensured.started,
          completionPct: overview.completionPct,
          services: overview.services.map((s) => ({
            id: s.id,
            healthy: s.healthy,
            origin: s.origin,
            summary: s.summary,
          })),
        },
        null,
        2,
      ),
    );
  } else if (cmd === "status") {
    const overview = await api(conn, "/api/opc/commercial/overview");
    console.log(
      JSON.stringify(
        {
          opcOsOrigin: conn.origin,
          cockpitUrl: `${conn.origin}/#commercial`,
          postgres,
          pilot: overview.pilot,
          completionPct: overview.completionPct,
          metrics: overview.metrics,
          analytics: overview.analytics,
          services: overview.services.map((s) => ({
            id: s.id,
            healthy: s.healthy,
            origin: s.origin,
            summary: s.summary,
          })),
        },
        null,
        2,
      ),
    );
  } else if (cmd === "verify") {
    const verified = await api(conn, "/api/opc/commercial/actions/closed-loop", {});
    console.log(
      JSON.stringify(
        {
          ok: verified.ok,
          product: verified.product,
          customerId: verified.customerId,
          orderId: verified.orderId,
          licenseKeyPreview: verified.licenseKeyPreview,
          licenseVerified: verified.licenseVerified,
          completionPct: verified.overview?.completionPct,
          analytics: verified.analytics,
        },
        null,
        2,
      ),
    );
  }
}

if (isMainModule(import.meta.url)) {
  try {
    await runCli(process.argv[2] || "up");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
