import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { checkPgDependency, formatPgDiagnostic } from "./lib/pg-preflight.mjs";
import {
  clearBackoffState,
  formatCircuitOpenMessage,
  isSupervisedEnvironment,
  recordStartupFailure,
  resolveBackoffConfig,
  waitInterruptible,
} from "./lib/startup-backoff.mjs";
import { checkBuildFreshness, ensureWebBuild } from "./lib/web-build-cache.mjs";

const root = resolve(import.meta.dirname, "..");
const directory = resolve(process.env.KUNLUN_LOCAL_DIR || join(root, "data", "zoom-local"));
const serviceFile = join(directory, "service.env");
const submitFile = join(directory, "submit.env");
const backoffStateFile = join(directory, "startup-backoff.json");

function printUsage() {
  console.log(`用法：npm run opc:start -- [选项]
  --rebuild, --force-build    强制构建前端（ZOOM_FORCE_BUILD=1 或 OPC_FORCE_BUILD=1）
  --no-build, --skip-build  产物完整时跳过构建（ZOOM_SKIP_BUILD=1）
  --check-only, --preflight 检查配置、PostgreSQL 和前端产物
  --json                    输出 JSON 检查结果
  --help                    显示用法`);
}

function readEnv(file) {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// A second launcher can only observe a complete file. An existing configuration always wins.
function writeNew(file, values) {
  const temporary = file + "." + randomUUID();
  const content =
    Object.entries(values)
      .map(([key, value]) => key + "=" + JSON.stringify(value))
      .join("\n") + "\n";
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    rmSync(temporary);
  }
}

function localPort(raw) {
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("PORT 需要是 1 到 65535 之间的端口");
  return port;
}

function config() {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  let service = readEnv(serviceFile);
  if (!service) {
    const port = localPort(process.env.PORT || 52328);
    writeNew(serviceFile, {
      PORT: String(port),
      KUNLUN_URL: "http://127.0.0.1:" + port,
      DATA_PATH: join(directory, "chatroom.db"),
      WORKFLOW_SUBMIT_TOKEN: randomBytes(32).toString("hex"),
      KUNLUN_SESSION_COOKIE: "zoom_local_" + port,
    });
    service = readEnv(serviceFile);
  }
  const port = localPort(service.PORT || 52328);
  const origin = "http://127.0.0.1:" + port;
  const token = service.WORKFLOW_SUBMIT_TOKEN;
  if (!token || token.length < 24) throw new Error("service.env 缺少有效的 WORKFLOW_SUBMIT_TOKEN");
  if (service.KUNLUN_URL && service.KUNLUN_URL !== origin)
    throw new Error("service.env 中的 KUNLUN_URL 与本机 PORT 不一致");
  if (!readEnv(submitFile)) writeNew(submitFile, { KUNLUN_URL: origin, WORKFLOW_SUBMIT_TOKEN: token });
  const submit = readEnv(submitFile);
  if (submit.KUNLUN_URL !== origin || submit.WORKFLOW_SUBMIT_TOKEN !== token) {
    throw new Error("已有 submit.env 与 service.env 连接不同，请核对这两个文件");
  }
  return { service, port, origin, token };
}

async function running({ port, origin, token }) {
  const occupied = "端口 " + port + " 已被其他服务占用，或与当前资料目录的凭据不匹配";
  const read = (path, headers = {}) =>
    fetch(origin + path, { headers, redirect: "error", signal: AbortSignal.timeout(2500) });
  let health;
  try {
    health = await read("/api/health");
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return false;
    throw new Error(occupied);
  }
  try {
    if (!health.ok || (await health.json()).sharedLocal !== true) throw new Error();
    const projects = "/api/zoom/projects";
    if ((await read(projects)).status !== 401) throw new Error();
    const authorized = await read(projects, { authorization: "Bearer " + token });
    if (!authorized.ok || !Array.isArray((await authorized.json()).projects)) throw new Error();
    return true;
  } catch {
    throw new Error(occupied);
  }
}

async function reuseRunningService(local, links) {
  if (!(await running(local))) return false;
  clearBackoffState(backoffStateFile);
  console.log(links + "\n当前OPC OS已在运行");
  return true;
}

function reportPreflight(local, pg, { force, json }) {
  const build = checkBuildFreshness(root, { force });
  if (json) {
    console.log(JSON.stringify({ ok: pg.ok, config: { ok: true, origin: local.origin, serviceFile, submitFile }, pg, build }));
    return;
  }
  console.log(`本机配置有效（${local.origin}）`);
  if (!pg.ok) console.error(formatPgDiagnostic(pg));
  else console.log(pg.configured ? "PostgreSQL 前置探活通过" : "未配置 PostgreSQL，将使用本机 SQLite");
  console.log(`前端${build.needsBuild ? "需要构建" : "产物已是最新"}（${build.reason}）`);
}

async function waitForRetry(ms) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    return await waitInterruptible(ms, controller.signal);
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}

async function handlePgFailure(pgCheck, pgOptions) {
  console.error(formatPgDiagnostic(pgCheck));
  const supervised = isSupervisedEnvironment();
  const backoff = resolveBackoffConfig();
  const failure = recordStartupFailure(backoffStateFile, {
    reason: pgCheck.message,
    config: backoff,
    supervised,
  });
  if (!supervised) return 1;
  if (failure.state.circuitOpen) {
    console.error(formatCircuitOpenMessage({ state: failure.state, threshold: backoff.circuitThreshold }));
    if (failure.alreadyOpenWithinCooldown) {
      console.error(`熔断冷却节流：等待 ${failure.cooldownRemainingMs / 1000} 秒后退出。`);
      await waitForRetry(failure.cooldownRemainingMs);
    }
    return failure.recommendedExitCode;
  }

  console.error(`启动退避：等待 ${failure.delayMs / 1000} 秒后重新检查 PostgreSQL。`);
  if ((await waitForRetry(failure.delayMs)).aborted) return 0;
  const retry = await checkPgDependency(pgOptions);
  if (!retry.ok) {
    console.error(formatPgDiagnostic(retry));
    return 1;
  }

  clearBackoffState(backoffStateFile);
  console.log("PostgreSQL 已恢复，继续启动 OPC OS。");
  return null;
}

function workflowConfig(service) {
  if (process.env.OPC_WORKFLOW_CONFIG) return resolve(process.env.OPC_WORKFLOW_CONFIG);
  if (service.WORKFLOW_CONFIG) return service.WORKFLOW_CONFIG;
  const optional = service.KUNLUN_OPTIONAL_DEMO_CONFIG;
  if (!optional) return;
  try {
    const { workspace } = JSON.parse(readFileSync(optional, "utf8"));
    if (typeof workspace === "string" && statSync(workspace).isDirectory()) return optional;
  } catch {
    // The old demo was temporary. Its saved history and the local business remain available.
  }
  console.log("旧演示目录不可用，执行器已暂停。");
}

async function loadService(local, pgUrl, links) {
  const { service } = local;
  const passthroughKeys = [
    "PPENG_BASE_URL",
    "PPENG_TOKEN",
    "PPENG_ALLOW_REMOTE",
    "PPENG_WEB_URL",
    "AGENT_HOME_WEB_URL",
    "RAW_AGENT_WEB_URL",
    "RAW_AGENT_WEB_PORT",
    "CONTEXT_GRAPH_URL",
    "OPC_CONTEXT_GRAPH_URL",
    "CONTEXT_GRAPH_TOKEN",
    "CG_AUTH_TOKEN",
    "EAKB_BASE_URL",
    "OPC_EAKB_BASE_URL",
    "EAKB_API_KEY",
    "EAKB_SUBMIT_API_KEY",
    "EAKB_REVIEW_API_KEY",
    "EAKB_DEFAULT_CORPUS_ID",
    "OPC_THREE_SYSTEM_ENABLED",
    "OPC_THREE_SYSTEM_AUTO_DISTILL",
    "OPC_THREE_SYSTEM_TIMEOUT_MS",
    "OPC_FEISHU_WEBHOOK_URL",
    "OPC_MOBILE_BASE_URL",
    "OPC_PUBLIC_URL",
    "OPC_GTM_AGENT_URL",
    "OPC_DATA_ANALYSIS_URL",
    "OPC_COMMERCE_URL",
    "OPC_GTM_URL",
    "OPC_OPS_URL",
    "OPC_MAX_CONCURRENT_AGENTS",
  ];
  const passthroughEnv = {};
  for (const key of passthroughKeys) {
    const value = process.env[key] ?? service[key];
    if (value != null && String(value).trim() !== "") {
      passthroughEnv[key] = String(value).trim();
    }
  }
  Object.assign(process.env, {
    PORT: String(local.port),
    KUNLUN_URL: local.origin,
    WORKFLOW_SUBMIT_TOKEN: local.token,
    DATA_PATH: service.DATA_PATH || join(directory, "chatroom.db"),
    DEMO_MODE: "0",
    KUNLUN_PREVIEW: "0",
    OPC_ACTIVITY_INDEX: service.OPC_ACTIVITY_INDEX ?? process.env.OPC_ACTIVITY_INDEX ?? "1",
    KUNLUN_SESSION_COOKIE: service.KUNLUN_SESSION_COOKIE || "zoom_local_" + local.port,
    ...(pgUrl ? { OPC_PG_URL: pgUrl } : {}),
    ...passthroughEnv,
  });
  console.log(links + "\nCLI 连接文件 " + submitFile);
  const workflow = workflowConfig(service);
  if (workflow) process.env.WORKFLOW_CONFIG = workflow;
  else delete process.env.WORKFLOW_CONFIG;
  const discovery = process.env.OPC_DISCOVERY_CONFIG || service.OPC_DISCOVERY_CONFIG;
  if (discovery) process.env.OPC_DISCOVERY_CONFIG = resolve(discovery);
  await import("tsx");
  await import("../src/server/index.ts");
}

async function start(options) {
  process.chdir(root);
  const local = config();
  const { origin, service } = local;
  const links = `全局看板 ${origin}/\nAgent Home 群聊 ${origin}/#home-room\n项目目录 ${origin}/#projects`;
  if (!options.checkOnly && await reuseRunningService(local, links)) return 0;

  const pgUrl = process.env.OPC_PG_URL || process.env.DATABASE_URL || service.OPC_PG_URL || service.DATABASE_URL;
  const container = process.env.OPC_PG_CONTAINER || service.OPC_PG_CONTAINER || "opc-postgres";
  const pgOptions = { pgUrl, container };
  const pgCheck = pgUrl ? await checkPgDependency(pgOptions) : { configured: false, ok: true };
  if (options.checkOnly) {
    reportPreflight(local, pgCheck, options);
    return pgCheck.ok ? 0 : 1;
  }
  if (!pgCheck.ok) {
    const exitCode = await handlePgFailure(pgCheck, pgOptions);
    if (exitCode !== null) return exitCode;
  }

  const build = await ensureWebBuild(root, {
    force: options.force,
    skipBuild: options.skipBuild,
    logger: message => console.log(message),
    runBuild: () => execFileSync("npm", ["run", "build"], { cwd: root, stdio: ["ignore", "pipe", "inherit"] }),
  });
  if (build.reason === "skip_flag") console.log("跳过前端构建：已指定跳过，且前端产物完整。");
  if (await reuseRunningService(local, links)) return 0;

  try {
    await loadService(local, pgUrl, links);
  } catch (error) {
    const reason = "服务加载或初始化失败";
    const detail = String(error?.message ?? error).replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[PostgreSQL URL]");
    const supervised = isSupervisedEnvironment();
    const backoff = resolveBackoffConfig();
    let message = `OPC OS ${reason}：${detail}\n`;
    let exitCode = 1;
    let failure;
    let waitMs = 0;
    try {
      failure = recordStartupFailure(backoffStateFile, { reason, config: backoff, supervised });
      if (supervised && failure.state.circuitOpen) {
        message += `${formatCircuitOpenMessage({ state: failure.state, threshold: backoff.circuitThreshold })}\n`;
        if (failure.alreadyOpenWithinCooldown) {
          waitMs = failure.cooldownRemainingMs;
          message += `熔断冷却节流：等待 ${waitMs / 1000} 秒后退出。\n`;
        }
        exitCode = failure.recommendedExitCode;
      } else if (supervised) {
        waitMs = failure.delayMs;
        message += `启动退避：等待 ${waitMs / 1000} 秒后退出供守护进程重试。\n`;
      }
    } catch (stateError) {
      message += `无法记录启动失败：${stateError.message}\n`;
    }
    // A failed import may have already opened a listener or another active handle.
    await new Promise(resolve => process.stderr.write(message, resolve));
    if (supervised && waitMs > 0) {
      if ((await waitForRetry(waitMs)).aborted) exitCode = 0;
    }
    process.exit(exitCode);
  }
  clearBackoffState(backoffStateFile);
  return 0;
}

const args = new Set(process.argv.slice(2));
if (args.has("--help")) {
  printUsage();
} else {
  const options = {
    checkOnly: args.has("--check-only") || args.has("--preflight"),
    json: args.has("--json"),
    force: args.has("--rebuild") || args.has("--force-build") ||
      process.env.ZOOM_FORCE_BUILD === "1" || process.env.OPC_FORCE_BUILD === "1",
    skipBuild: args.has("--no-build") || args.has("--skip-build") || process.env.ZOOM_SKIP_BUILD === "1",
  };
  try {
    process.exitCode = await start(options);
  } catch (error) {
    if (options.checkOnly && options.json) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
