import { spawnSync } from "node:child_process";
import net from "node:net";
import { URL } from "node:url";

const DEFAULT_CONTAINER = "opc-postgres";
const DEFAULT_USER = "opc";
const DEFAULT_DATABASE = "opc_os";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0"]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT"]);
const DOCKER_ERRORS = {
  cliMissing: "找不到 Docker CLI，请检查 LaunchAgent 的 PATH。",
  timeout: "连接 Docker daemon 超时。",
  permission: "当前进程无权访问 Docker。",
  unavailable: "无法连接 Docker daemon，请检查 OrbStack 或 Docker 服务。",
  inspect: "无法读取 PostgreSQL 容器状态，请检查 Docker 权限和容器名称。",
  unexpectedState: "Docker 返回了无法识别的 PostgreSQL 容器状态。",
};

export function parsePgEndpoint(pgUrl) {
  if (typeof pgUrl !== "string" || !/^postgres(?:ql)?:\/\//i.test(pgUrl.trim())) return null;

  try {
    const url = new URL(pgUrl.trim());
    const options = Object.fromEntries(url.searchParams);
    const hostname = options.host || decodeURIComponent(url.hostname);
    const host = hostname.replace(/^\[(.+)\]$/, "$1").toLowerCase();
    const ipv6 = net.isIPv6(host);
    const configuredPort = options.port || url.port;
    if (configuredPort && !/^\d+$/.test(configuredPort)) return null;
    const port = configuredPort ? Number(configuredPort) : 5432;
    const database = decodeURIComponent(url.pathname.slice(1));
    const user = options.user || decodeURIComponent(url.username);
    if (!host || port < 1 || port > 65535 || (!ipv6 && /[\s%\\/@:?#,[\]]/.test(host))) return null;
    if (/[\u0000-\u001f\u007f]/.test(host + database + user)) return null;

    // PostgreSQL connection options can override the authority used for TCP.
    if (options.host) url.hostname = ipv6 ? `[${host}]` : host;
    if (options.port) url.port = String(port);
    if (options.user) url.username = user;
    if (url.password) {
      decodeURIComponent(url.password);
      url.password = "***";
    }
    const passwordOptions = [...url.searchParams.keys()].filter((name) => /^(?:ssl)?password$/i.test(name));
    // Other option values and fragments can also carry credentials. Keep only masked password options.
    url.search = "";
    url.hash = "";
    for (const name of new Set(passwordOptions)) url.searchParams.set(name, "***");

    return { host, port, database, user, urlRedacted: url.href, isLocal: LOCAL_HOSTS.has(host) };
  } catch {
    return null;
  }
}

function tcpErrorCode(error) {
  if (typeof error?.code === "string") return error.code;
  // Node may group failed IPv4 and IPv6 attempts into one error.
  const codes = error?.errors?.map((attempt) => attempt.code) ?? [];
  return codes.find((code) => TIMEOUT_CODES.has(code))
    ?? codes.find((code) => code === "ECONNREFUSED")
    ?? codes.find(Boolean);
}

export async function probeTcpPort({ host, port, timeoutMs = 1500 }) {
  return new Promise((resolve) => {
    const started = performance.now();
    let socket;
    let timer;
    let settled = false;

    function finish(reachable, code, message) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve({
        reachable,
        ...(code ? { code } : {}),
        ...(message ? { message } : {}),
        latencyMs: Math.round(performance.now() - started),
      });
    }

    try {
      socket = net.createConnection({ host, port });
    } catch (error) {
      finish(false, tcpErrorCode(error), error.message);
      return;
    }
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => finish(false, tcpErrorCode(error), error.message));
    timer = setTimeout(() => finish(false, "ETIMEDOUT", "TCP 连接超时。"), timeoutMs);
  });
}

function dockerOutput(result) {
  return `${result.stderr ?? ""}\n${result.stdout ?? ""}\n${result.error?.message ?? ""}`;
}

function daemonUnavailable(result) {
  const output = dockerOutput(result);
  return result.error?.code === "ENOENT"
    || /cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|docker daemon is not running/i.test(output)
    || /(?:docker\.sock|orbstack)[^\n]*(?:no such file|not found|connection refused|permission denied|not running)/i.test(output);
}

function formatDockerError(result) {
  if (result.error?.code === "ENOENT") return DOCKER_ERRORS.cliMissing;
  if (result.error?.code === "ETIMEDOUT") return DOCKER_ERRORS.timeout;
  if (result.error?.code === "EACCES" || /permission denied/i.test(dockerOutput(result))) {
    return DOCKER_ERRORS.permission;
  }
  return DOCKER_ERRORS.unavailable;
}

export function inspectLocalDockerPostgres({
  container = DEFAULT_CONTAINER,
  timeoutMs = 3000,
  execFn = spawnSync,
  user = DEFAULT_USER,
  database = DEFAULT_DATABASE,
} = {}) {
  function docker(args) {
    try {
      return execFn("docker", args, { encoding: "utf8", timeout: timeoutMs });
    } catch (error) {
      return { error, status: null };
    }
  }

  const state = { dockerAvailable: false, container, containerExists: false, containerRunning: false, pgReady: false };
  const info = docker(["info", "--format", "{{.ServerVersion}}"]);
  if (info.status !== 0) return { ...state, dockerError: formatDockerError(info) };

  const inspect = docker(["container", "inspect", "--format", "{{.State.Running}}", "--", container]);
  state.dockerAvailable = true;
  if (inspect.status !== 0) {
    if (daemonUnavailable(inspect)) return { ...state, dockerAvailable: false, dockerError: formatDockerError(inspect) };
    if (/no such (?:container|object)/i.test(dockerOutput(inspect))) return state;
    return { ...state, dockerError: DOCKER_ERRORS.inspect };
  }

  const running = inspect.stdout?.trim();
  if (running !== "true" && running !== "false") {
    return { ...state, dockerError: DOCKER_ERRORS.unexpectedState };
  }
  state.containerExists = true;
  state.containerRunning = running === "true";
  if (!state.containerRunning) return state;

  const readiness = docker(["exec", "--", container, "pg_isready", "-U", user, "-d", database]);
  if (readiness.status !== 0 && daemonUnavailable(readiness)) {
    return { ...state, dockerAvailable: false, dockerError: formatDockerError(readiness) };
  }
  return { ...state, pgReady: readiness.status === 0 };
}

function tcpFailure(code) {
  if (code === "ECONNREFUSED") {
    return {
      cause: "connection_refused",
      message: "目标拒绝了 PostgreSQL TCP 连接。",
      hints: ["确认 PostgreSQL 已启动，并在 OPC_PG_URL 指定的地址和端口监听。"],
    };
  }
  if (TIMEOUT_CODES.has(code)) {
    return {
      cause: "timeout",
      message: "连接 PostgreSQL 超时。",
      hints: ["检查到目标的网络连接、防火墙和端口映射。"],
    };
  }
  return {
    cause: "unreachable",
    message: "无法连接到 PostgreSQL 目标地址。",
    hints: ["核对 OPC_PG_URL 的主机名或 IP，并检查 DNS 和网络连通性。"],
  };
}

function dockerFailure(docker) {
  if (!docker.dockerAvailable) {
    return {
      cause: "docker_daemon_down",
      message: "本机 Docker daemon 不可用，无法确认 PostgreSQL 容器状态。",
      hints: [
        "启动 OrbStack（`open -a OrbStack`）或 Docker，等待 daemon 就绪后重试。",
        "如果只需本地 SQLite 调试，可移除或清空 service.env 中的 OPC_PG_URL。",
      ],
    };
  }
  if (docker.dockerError) return null;
  if (!docker.containerExists) {
    return {
      cause: "container_missing",
      message: "Docker 已运行，但找不到配置的 PostgreSQL 容器。",
      hints: ["运行 `docker ps -a` 核对容器名称，再检查 OPC_PG_CONTAINER 和 OPC_PG_URL。"],
    };
  }
  if (!docker.containerRunning) {
    const start = /^[a-z0-9][a-z0-9_.-]*$/i.test(docker.container)
      ? `运行 \`docker start ${docker.container}\` 后重试。`
      : "核对 OPC_PG_CONTAINER 后启动该容器，再重试。";
    return {
      cause: "container_stopped",
      message: "PostgreSQL 容器已存在，当前处于停止状态。",
      hints: [start],
    };
  }
  return {
    cause: "pg_not_ready",
    message: docker.pgReady
      ? "容器内 PostgreSQL 已就绪，宿主机仍无法连接该端口。"
      : "PostgreSQL 容器已运行，容器内 PostgreSQL 尚未就绪。",
    hints: [
      ...(docker.pgReady ? [] : ["查看 PostgreSQL 容器日志，等待数据库接受连接后重试。"]),
      "用 `docker ps` 检查宿主机端口映射，并核对 OPC_PG_URL 中的地址和端口。",
    ],
  };
}

export async function checkPgDependency({
  pgUrl,
  container = DEFAULT_CONTAINER,
  timeoutMs = 1500,
  inspectDocker = true,
  probeTcp = probeTcpPort,
  inspectDockerFn = inspectLocalDockerPostgres,
} = {}) {
  if (pgUrl == null || (typeof pgUrl === "string" && !pgUrl.trim())) return { configured: false, ok: true };

  const endpoint = parsePgEndpoint(pgUrl);
  if (!endpoint) {
    return {
      configured: true,
      ok: false,
      cause: "invalid_url",
      message: "PostgreSQL 连接地址格式无效。",
      hints: ["检查 OPC_PG_URL 是否使用 postgres:// 或 postgresql://，并正确填写主机和端口。"],
    };
  }

  const { reachable, latencyMs, code } = await probeTcp({ host: endpoint.host, port: endpoint.port, timeoutMs });
  if (reachable) return { configured: true, ok: true, endpoint, latencyMs };

  let docker;
  let failure = tcpFailure(code);
  if (endpoint.isLocal && inspectDocker) {
    const state = await inspectDockerFn({
      container,
      timeoutMs,
      user: endpoint.user || DEFAULT_USER,
      database: endpoint.database || DEFAULT_DATABASE,
    });
    // Only include fixed diagnostics, even when an injected inspector returns raw subprocess output.
    const dockerError = Object.values(DOCKER_ERRORS).includes(state.dockerError)
      ? state.dockerError
      : state.dockerAvailable ? DOCKER_ERRORS.inspect : DOCKER_ERRORS.unavailable;
    docker = {
      dockerAvailable: state.dockerAvailable,
      container,
      containerExists: state.containerExists,
      containerRunning: state.containerRunning,
      pgReady: state.pgReady,
      ...(state.dockerError ? { dockerError } : {}),
    };
    failure = dockerFailure(docker) ?? {
      ...failure,
      hints: [...failure.hints, "运行 `docker ps -a` 检查 Docker 权限及 PostgreSQL 容器状态。"],
    };
  }
  return {
    configured: true,
    ok: false,
    endpoint,
    latencyMs,
    ...(code ? { code } : {}),
    ...(docker ? { docker } : {}),
    ...failure,
  };
}

export function formatPgDiagnostic(result) {
  if (!result || result.ok) return "";

  const lines = ["PostgreSQL 前置探活失败"];
  if (result.endpoint) {
    const { host, port, database } = result.endpoint;
    const address = host.includes(":") ? `[${host}]` : host;
    lines.push(`目标：${address}:${port}/${database}`);
  }
  lines.push(`原因：${result.message}`);
  if (result.docker?.dockerError) lines.push(`Docker：${result.docker.dockerError}`);
  if (result.hints?.length) {
    lines.push("恢复步骤：", ...result.hints.map((hint, index) => `  ${index + 1}. ${hint}`));
  }
  return lines.join("\n");
}
