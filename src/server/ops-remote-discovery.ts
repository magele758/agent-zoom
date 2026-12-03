import { execFile } from "node:child_process";
import { posix } from "node:path";
import { promisify } from "node:util";
import type {
  DeployedServiceEntry,
  DeployedServiceKind,
  FleetMachine,
  FleetServeRoute,
} from "../operations-department-types.ts";

export interface RemoteDockerPortBinding {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  protocol: string;
}

export interface RemoteDockerContainer {
  name: string;
  status: string;
  image: string;
  healthy: boolean | null;
  ports: RemoteDockerPortBinding[];
}

export interface RemoteSystemdService {
  unit: string;
  scope: "user" | "system";
  activeState: string;
  subState: string;
  description: string;
  inferredPorts: number[];
}

export interface RemoteListeningProcess {
  bindAddress: string;
  port: number;
  pid: number | null;
  comm: string;
  args: string;
  cwd: string;
  hostLayer?: "linux" | "windows";
}

export interface RemoteHostSnapshot {
  hostAlias: string;
  ip: string;
  reachable: boolean;
  serveRoutes: FleetServeRoute[];
  dockerContainers: RemoteDockerContainer[];
  systemdServices: RemoteSystemdService[];
  listeningProcesses: RemoteListeningProcess[];
  tmuxSessions: string[];
  probedAt: string;
}

export type RemoteExecFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface RemoteDiscoveryOptions {
  execFn?: RemoteExecFn;
  timeoutMs?: number;
  cacheTtlMs?: number;
  bypassCache?: boolean;
  os?: string;
}

const execFileAsync = promisify(execFile);

const REMOTE_PROBE_SCRIPT = String.raw`
export LC_ALL=C
printf '%s\n' '===DOCKER==='
docker ps -a --filter status=running --filter status=restarting --format '{{.Names}}\t{{.Status}}\t{{.Ports}}\t{{.Image}}' 2>/dev/null
if ports=$(ss -tlnp 2>/dev/null); then
  pids=$(printf '%s\n' "$ports" | grep -oE 'pid=[0-9]+' | cut -d= -f2)
else
  ports=$(netstat -tlnp 2>/dev/null)
  pids=$(printf '%s\n' "$ports" | awk '$1 ~ /^tcp/ && $7 ~ /^[0-9]+\// { split($7, owner, "/"); print owner[1] }')
fi
pids=$(printf '%s\n' "$pids" | sort -nu)
units=$(
  set --
  for pid in $pids; do
    [ ! -r "/proc/$pid/cgroup" ] || set -- "$@" "/proc/$pid/cgroup"
  done
  if [ "$#" -gt 0 ]; then
    awk -F/ '$NF ~ /\.service$/ && $NF !~ /^user@[0-9]+\.service$/ {
      split(FILENAME, file, "/")
      scope = $0 ~ /\/user\.slice\// ? "user" : "system"
      printf "%s\t@pid\t%s\t%s\n", scope, $NF, file[3]
    }' "$@" 2>/dev/null
  fi
)
printf '%s\n' '===SYSTEMD_USER==='
systemctl --user list-units --type=service --state=running,activating,failed --no-pager --plain --no-legend 2>/dev/null
printf '%s\n' "$units" | awk -F '\t' '$1 == "user" { sub(/^[^\t]*\t/, ""); print }'
printf '%s\n' '===SYSTEMD_SYSTEM==='
systemctl list-units --type=service --state=running,activating,failed --no-pager --plain --no-legend 2>/dev/null
printf '%s\n' "$units" | awk -F '\t' '$1 == "system" { sub(/^[^\t]*\t/, ""); print }'
printf '%s\n' '===PORTS===' "$ports" '===PROCS==='
for pid in $pids; do
  IFS= read -r comm 2>/dev/null < "/proc/$pid/comm" || continue
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
  args=$(ps -ww -p "$pid" -o args= 2>/dev/null)
  printf '%s\t%s\t%s\t%s\n' "$pid" "$comm" "$cwd" "$args"
done
printf '%s\n' '===TMUX==='
tmux ls -F '#{session_name}' 2>/dev/null
printf '%s\n' '===TAILSCALE_SERVE==='
tailscale serve status --json 2>/dev/null
printf '%s\n' '===END==='
`;

const WINDOWS_PROBE_PS_SCRIPT = [
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new()",
  'Write-Output "===DOCKER==="',
  'try{docker ps -a --filter status=running --filter status=restarting --format "{{.Names}}`t{{.Status}}`t{{.Ports}}`t{{.Image}}" 2>$null}catch{}',
  'Write-Output "===WIN_PROCS==="',
  'try{$m=@{};Get-CimInstance Win32_Process -EA SilentlyContinue|%{$m[[int]$_.ProcessId]=$_};Get-NetTCPConnection -State Listen -EA SilentlyContinue|%{$p=$m[[int]$_.OwningProcess];$n=if($p){$p.Name}else{""};$c=if($p -and $p.CommandLine){$p.CommandLine -replace "[\\r\\n\\t]+"," "}else{""};"{0}`t{1}`t{2}`t{3}`t{4}" -f $_.LocalAddress,$_.LocalPort,$_.OwningProcess,$n,$c}}catch{}',
  'Write-Output "===TAILSCALE_SERVE==="',
  "try{tailscale serve status --json 2>$null}catch{}",
  'Write-Output "===END==="',
].join("\n");

const WINDOWS_PROBE_PS_ENCODED = Buffer.from(WINDOWS_PROBE_PS_SCRIPT, "utf16le").toString("base64");
const WSL_PROBE_B64 = Buffer.from(REMOTE_PROBE_SCRIPT.trim(), "utf8").toString("base64");
const WSL_PROBE_CMD = `wsl.exe -- bash -c "printf %s ${WSL_PROBE_B64} | base64 -d | bash"`;

const cache = new Map<string, { snapshot: RemoteHostSnapshot; savedAt: number }>();
const inFlight = new Map<string, Promise<RemoteHostSnapshot>>();

export function clearRemoteDiscoveryCache(): void {
  cache.clear();
  inFlight.clear();
}

function portNumber(value: string): number | undefined {
  if (!/^\d{1,5}$/.test(value)) return;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function unbracket(address: string): string {
  return address.replace(/^\[(.*)\]$/, "$1");
}

function addressAndPort(value: string): { address: string; port: number } | undefined {
  const separator = value.lastIndexOf(":");
  if (separator < 1) return;
  const port = portNumber(value.slice(separator + 1));
  if (port !== undefined) return { address: unbracket(value.slice(0, separator)), port };
}

function normalizeAddress(address: string): string {
  const host = unbracket(address).toLowerCase().split("%")[0];
  try {
    return host.includes(":") ? unbracket(new URL(`http://[${host}]`).hostname) : host;
  } catch {
    return host;
  }
}

function isLoopback(address: string): boolean {
  return /^(?:localhost\.?$|::1$|127\.|::ffff:7f[0-9a-f]{2}:)/.test(normalizeAddress(address));
}

function isWildcard(address: string): boolean {
  return ["0.0.0.0", "*", "::"].includes(normalizeAddress(address));
}

function bindingRank(address: string, ip: string): number {
  const host = normalizeAddress(address);
  const machineIp = normalizeAddress(ip);
  if (host === machineIp && ip) return 5;
  if (host === "0.0.0.0" || host === "*") return 4;
  if (host === "::") return 3;
  return isLoopback(host) ? 1 : 2;
}

function parseDocker(lines: string[], ip: string): RemoteDockerContainer[] {
  const containers: RemoteDockerContainer[] = [];
  for (const line of lines) {
    const [name, status, published = "", image = ""] = line.split("\t");
    if (!name || !status) continue;
    const ports = new Map<number, RemoteDockerPortBinding>();
    for (const value of published.split(/,\s*/)) {
      const match = /^(.+):(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/([a-z0-9]+)$/i.exec(value.trim());
      if (!match) continue;
      const [, address, firstHost, lastHost = firstHost, firstContainer, lastContainer = firstContainer, protocol] = match;
      const hostStart = portNumber(firstHost);
      const hostEnd = portNumber(lastHost);
      const containerStart = portNumber(firstContainer);
      const containerEnd = portNumber(lastContainer);
      if (!hostStart || !hostEnd || !containerStart || !containerEnd || hostEnd < hostStart ||
          hostEnd - hostStart !== containerEnd - containerStart) continue;
      const hostIp = unbracket(address);
      for (let hostPort = hostStart; hostPort <= hostEnd; hostPort++) {
        const previous = ports.get(hostPort);
        const rank = bindingRank(hostIp, ip);
        const previousRank = previous ? bindingRank(previous.hostIp, ip) : 0;
        if (rank > previousRank || (rank === previousRank && protocol === "tcp")) {
          ports.set(hostPort, { hostIp, hostPort, containerPort: containerStart + hostPort - hostStart, protocol });
        }
      }
    }
    const healthy = /\b(?:restarting|unhealthy|exited)\b/i.test(status) ? false : /^up\b/i.test(status) ? true : null;
    containers.push({ name, status, image, healthy, ports: [...ports.values()] });
  }
  return containers;
}

function parseSystemd(
  lines: string[],
  scope: RemoteSystemdService["scope"],
  portsByPid: Map<number, Set<number>>,
): RemoteSystemdService[] {
  const ownedPorts = new Map<string, Set<number>>();
  for (const line of lines) {
    const match = /^@pid\t(\S+\.service)\t(\d+)$/.exec(line);
    if (!match) continue;
    const [, unit, pid] = match;
    const ports = ownedPorts.get(unit) ?? new Set<number>();
    for (const port of portsByPid.get(Number(pid)) ?? []) ports.add(port);
    ownedPorts.set(unit, ports);
  }
  const services: RemoteSystemdService[] = [];
  for (const line of lines) {
    const match = /^(?:[●*]\s+)?(\S+\.service)\s+\S+\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line.trim());
    if (!match) continue;
    const [, unit, activeState, subState, description = ""] = match;
    const inferredPorts = new Set<number>();
    for (const hint of description.matchAll(/:(\d{1,5})(?!\d)|(?:\bport\s*[=:]?\s*|端口\s*[=:：]?\s*)(\d{1,5})(?!\d)|(?<![\w.])(\d{4,5})(?![\w.])/gi)) {
      const port = portNumber(hint[1] ?? hint[2] ?? hint[3]);
      if (port) inferredPorts.add(port);
    }
    for (const port of ownedPorts.get(unit) ?? []) inferredPorts.add(port);
    services.push({ unit, scope, activeState, subState, description, inferredPorts: [...inferredPorts] });
  }
  return services;
}

function parseListeningProcesses(ports: string[], processes: string[]): RemoteListeningProcess[] {
  const metadata = new Map<number, Pick<RemoteListeningProcess, "comm" | "cwd" | "args">>();
  for (const line of processes) {
    const [pid, comm = "", cwd = "", ...args] = line.split("\t");
    if (/^\d+$/.test(pid)) metadata.set(Number(pid), { comm, cwd, args: args.join("\t") });
  }
  const listening: RemoteListeningProcess[] = [];
  for (const line of ports) {
    const ss = /^(?:tcp[46]?\s+)?LISTEN\s+\d+\s+\d+\s+(\S+)/.exec(line.trim());
    const netstat = /^tcp[46]?\s+\d+\s+\d+\s+(\S+)\s+\S+\s+LISTEN(?:\s+(\d+)\/(.+))?/.exec(line.trim());
    const local = addressAndPort(ss?.[1] ?? netstat?.[1] ?? "");
    if (!local) continue;
    const owners = ss ? [...line.matchAll(/\("([^"\n]*)",pid=(\d+)/g)].map(match => ({ pid: Number(match[2]), comm: match[1] })) : [];
    if (netstat?.[2]) owners.push({ pid: Number(netstat[2]), comm: netstat[3].trim() });
    if (!owners.length) {
      listening.push({ bindAddress: local.address, port: local.port, pid: null, comm: "", cwd: "", args: "" });
      continue;
    }
    for (const { pid, comm } of owners) {
      const process = metadata.get(pid);
      listening.push({ bindAddress: local.address, port: local.port, pid, comm: process?.comm || comm, cwd: process?.cwd ?? "", args: process?.args ?? "" });
    }
  }
  return listening;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseServeRoutes(lines: string[]): FleetServeRoute[] {
  let config: Record<string, unknown>;
  try {
    config = record(JSON.parse(lines.join("\n")));
  } catch {
    return [];
  }
  const routes: FleetServeRoute[] = [];
  for (const [authority, web] of Object.entries(record(config.Web))) {
    if (!/^(?:[\w.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(authority)) continue;
    const origin = httpUrl(`https://${authority}`);
    if (!origin) continue;
    const httpsPort = Number(origin.port || 443);
    const listener = record(record(config.TCP)[httpsPort]);
    if (listener.HTTP === true && listener.HTTPS !== true) continue;
    for (const [path, handler] of Object.entries(record(record(web).Handlers))) {
      const target = record(handler).Proxy;
      if (typeof target !== "string" || !path.startsWith("/") || !serveTargetUrl(target)) continue;
      const publicUrl = new URL(origin);
      publicUrl.pathname = path;
      routes.push({ httpsPort, target: target.trim().replace(/\/+$/, ""), publicUrl: publicUrl.href, healthy: null, latencyMs: null });
    }
  }
  return routes.sort((a, b) => a.httpsPort - b.httpsPort || a.publicUrl.localeCompare(b.publicUrl));
}

const windowsIgnoredPorts = new Set([22, 53, 135, 139, 445, 5040, 5357, 7680, 53389]);
const windowsSystemNoise = /^(?:svchost|system|idle|lsass|wininit|spoolsv|services|sshd|tailscaled|jhi_service|onedrive\.sync\.service|vmware-authd|verge-mihomo|clash-verge|flclashhelperservice|wslrelay|wslservice|com\.docker\.backend|vpnkit|vmmem|msedge|chrome|firefox|code|cursor|explorer|searchhost|runtimebroker)$/i;

function parseWindowsListeningProcesses(lines: string[]): RemoteListeningProcess[] {
  const listening: RemoteListeningProcess[] = [];
  for (const line of lines) {
    const [bindAddress = "", rawPort = "", rawPid = "", rawName = "", ...argsRest] = line.split("\t");
    const port = portNumber(rawPort.trim());
    if (!bindAddress.trim() || !port || windowsIgnoredPorts.has(port) || port >= 49152) continue;
    const baseName = rawName.trim().replace(/\.exe$/i, "");
    if (!baseName || windowsSystemNoise.test(baseName)) continue;
    const args = argsRest.join("\t").trim();
    const pid = /^\d+$/.test(rawPid.trim()) ? Number(rawPid.trim()) : null;
    const comm = /\borcad-server\.js\b/i.test(args)
      ? "Orca Server"
      : /^sunshine$/i.test(baseName)
        ? "Sunshine"
        : baseName;
    listening.push({
      bindAddress: unbracket(bindAddress.trim()),
      port,
      pid,
      comm,
      args,
      cwd: "",
      hostLayer: "windows",
    });
  }
  return listening;
}

export function parseRemoteHostSnapshot(
  hostAlias: string,
  ip: string,
  stdout: string,
): RemoteHostSnapshot {
  const sections = new Map<string, string[]>();
  let section: string[] | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const marker = /^===([A-Z_]+)===$/.exec(line.trim());
    if (marker) {
      if (marker[1] === "END") break;
      section = [];
      sections.set(marker[1], section);
    } else {
      section?.push(line);
    }
  }
  const linuxProcesses = parseListeningProcesses(sections.get("PORTS") ?? [], sections.get("PROCS") ?? []);
  const windowsProcesses = parseWindowsListeningProcesses(sections.get("WIN_PROCS") ?? []);
  const listeningProcesses = [...linuxProcesses, ...windowsProcesses];
  const portsByPid = new Map<number, Set<number>>();
  for (const { pid, port } of linuxProcesses) {
    if (pid === null) continue;
    const ports = portsByPid.get(pid) ?? new Set<number>();
    ports.add(port);
    portsByPid.set(pid, ports);
  }
  return {
    hostAlias,
    ip,
    reachable: sections.size > 0,
    serveRoutes: parseServeRoutes(sections.get("TAILSCALE_SERVE") ?? []),
    dockerContainers: parseDocker(sections.get("DOCKER") ?? [], ip),
    systemdServices: [
      ...parseSystemd(sections.get("SYSTEMD_USER") ?? [], "user", portsByPid),
      ...parseSystemd(sections.get("SYSTEMD_SYSTEM") ?? [], "system", portsByPid),
    ],
    listeningProcesses,
    tmuxSessions: [...new Set((sections.get("TMUX") ?? []).map(line => line.trim()).filter(Boolean))],
    probedAt: new Date().toISOString(),
  };
}

export function mergeRemoteHostSnapshots(primary: RemoteHostSnapshot, secondary: RemoteHostSnapshot): RemoteHostSnapshot {
  const dockerByName = new Map<string, RemoteDockerContainer>();
  for (const c of [...primary.dockerContainers, ...secondary.dockerContainers]) {
    if (!dockerByName.has(c.name)) dockerByName.set(c.name, c);
  }
  const serveByUrl = new Map<string, FleetServeRoute>();
  for (const r of [...primary.serveRoutes, ...secondary.serveRoutes]) {
    if (!serveByUrl.has(r.publicUrl)) serveByUrl.set(r.publicUrl, r);
  }
  const systemdByKey = new Map<string, RemoteSystemdService>();
  for (const s of [...primary.systemdServices, ...secondary.systemdServices]) {
    const key = `${s.scope}:${s.unit}`;
    if (!systemdByKey.has(key)) systemdByKey.set(key, s);
  }
  return {
    hostAlias: primary.hostAlias || secondary.hostAlias,
    ip: primary.ip || secondary.ip,
    reachable: primary.reachable || secondary.reachable,
    serveRoutes: [...serveByUrl.values()].sort((a, b) => a.httpsPort - b.httpsPort || a.publicUrl.localeCompare(b.publicUrl)),
    dockerContainers: [...dockerByName.values()],
    systemdServices: [...systemdByKey.values()],
    listeningProcesses: [...primary.listeningProcesses, ...secondary.listeningProcesses],
    tmuxSessions: [...new Set([...primary.tmuxSessions, ...secondary.tmuxSessions])],
    probedAt: primary.probedAt || secondary.probedAt,
  };
}

function isSshTransportFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; killed?: unknown; signal?: unknown; message?: unknown; stderr?: unknown };
  if (err.code === 255 || err.killed === true || Boolean(err.signal)) return true;
  const text = `${typeof err.message === "string" ? err.message : ""} ${typeof err.stderr === "string" ? err.stderr : ""}`;
  return /connection\s+(?:timed\s+out|refused|reset|closed)|no\s+route\s+to\s+host|could\s+not\s+resolve|permission\s+denied|host\s+key\s+verification|operation\s+timed\s+out/i.test(text);
}

async function probeWindowsAndWsl(
  exec: RemoteExecFn,
  sshBaseArgs: string[],
  hostAlias: string,
  ip: string,
  timeoutMs: number,
): Promise<RemoteHostSnapshot> {
  const execOpts = { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 };
  const [winRes, wslRes] = await Promise.allSettled([
    exec("ssh", [...sshBaseArgs, hostAlias, "powershell", "-NoProfile", "-EncodedCommand", WINDOWS_PROBE_PS_ENCODED], execOpts),
    exec("ssh", [...sshBaseArgs, hostAlias, WSL_PROBE_CMD], execOpts),
  ]);
  const winSnap = winRes.status === "fulfilled"
    ? parseRemoteHostSnapshot(hostAlias, ip, winRes.value.stdout)
    : parseRemoteHostSnapshot(hostAlias, ip, "");
  const wslSnap = wslRes.status === "fulfilled"
    ? parseRemoteHostSnapshot(hostAlias, ip, wslRes.value.stdout)
    : parseRemoteHostSnapshot(hostAlias, ip, "");
  return mergeRemoteHostSnapshots(wslSnap, winSnap);
}

export async function probeRemoteHostServices(
  hostAlias: string,
  ip: string,
  options: RemoteDiscoveryOptions = {},
): Promise<RemoteHostSnapshot> {
  if (!hostAlias || /^-|\s/.test(hostAlias)) return parseRemoteHostSnapshot(hostAlias, ip, "");
  let pending = inFlight.get(hostAlias);
  const saved = cache.get(hostAlias);
  if (!pending && !options.bypassCache && saved && Date.now() - saved.savedAt < (options.cacheTtlMs ?? 30_000)) {
    return saved.snapshot.ip === ip ? saved.snapshot : { ...saved.snapshot, ip };
  }
  if (!pending) {
    const exec = options.execFn ?? execFileAsync;
    const timeoutMs = options.timeoutMs ?? 6000;
    const sshBaseArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "-o", "StrictHostKeyChecking=accept-new"];
    pending = (async () => {
      if (options.os && /win/i.test(options.os)) {
        return probeWindowsAndWsl(exec, sshBaseArgs, hostAlias, ip, timeoutMs);
      }
      try {
        const { stdout } = await exec("ssh", [...sshBaseArgs, hostAlias, REMOTE_PROBE_SCRIPT], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
        const linuxSnap = parseRemoteHostSnapshot(hostAlias, ip, stdout);
        if (linuxSnap.reachable) return linuxSnap;
        return probeWindowsAndWsl(exec, sshBaseArgs, hostAlias, ip, timeoutMs);
      } catch (err) {
        if (isSshTransportFailure(err)) return parseRemoteHostSnapshot(hostAlias, ip, "");
        return probeWindowsAndWsl(exec, sshBaseArgs, hostAlias, ip, timeoutMs);
      }
    })().then(snapshot => {
      if (inFlight.get(hostAlias) === pending) {
        cache.set(hostAlias, { snapshot, savedAt: Date.now() });
        inFlight.delete(hostAlias);
      }
      return snapshot;
    });
    inFlight.set(hostAlias, pending);
  }
  const snapshot = await pending;
  return snapshot.ip === ip ? snapshot : { ...snapshot, ip };
}

function httpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url;
  } catch {
    return;
  }
}

function serveTargetUrl(value: string): URL | undefined {
  const target = value.trim().replace(/^https\+insecure:/i, "https:");
  return httpUrl(target.includes("://") ? target : `http://${target}`);
}

const ignoredPorts = new Set([22, 53, 111, 139, 445, 3425, 6060, 65222]);
const infraPorts = new Set([3306, 4369, 4822, 5432, 5672, 6379, 6380, 7432, 9000, 9009, 27017]);
const systemNoise = /^(?:accounts-daemon|agetty|avahi-daemon|console-getty|containerd|cron|dbus(?:-broker)?|dockerd?|docker-proxy|getty@.*|gpg-agent(?:@.+)?|hc-hold-.*|nmbd|polkit|rpcbind|rsyslog|smbd|ssh[d]?|systemd(?:-.*)?|tailscaled|unattended-upgrades|user@\d+|wsl-pro)$/i;
const workerIdentity = /\b(?:workers?|playwright|workerd|table-runner)\b/i;
const explicitWebConsoleIdentity = /\b(?:vite|next-server|webui|gradio|kanban|comfyui|sunshine)\b/i;
const infraIdentity = /\b(?:postgres(?:ql)?|redis|mysql|mariadb|guacd|rabbitmq|clickhouse|mongo(?:db)?|coredns|electric|postgres-meta|pg-meta|redpanda|kafka)\b/i;
const consoleIdentity = /\b(?:minio|grafana|supabase-studio|langfuse-web|termix|multica-frontend|aihot-web|bazi-kanban|gtm-agent|ppeng-web|next-server|vite|caddy|web|dashboard|studio|ui|console|kanban|comfyui|open-webui|sunshine|indextts\d*|tts|webui|gradio|gpu-mode)\b/i;
const apiIdentity = /\b(?:api|mcp|uvicorn|gunicorn|firecrawl|crawl4ai|context-graph|password-one|strata|easy-stock|orca|orcad|registry|remote-remote-server|supabase-rest|h20-tunnel|ppeng-daemon|hc-serve|lm-studio|lm\s+studio|whisper|asr|opensearch|elasticsearch|kb-api)\b/i;
const devHttpPorts = new Set([3000, 4173, 5173, 5174, 8000, 8001, 8080]);

type ServicePort = { port: number; address?: string; protocol?: string };

function serviceKind(identity: string, ports: ServicePort[], served: boolean): DeployedServiceKind {
  const words = identity.replaceAll("_", "-");
  if (served) return "console";
  const hasPublicWebPort = ports.some(({ port, address, protocol }) =>
    !infraPorts.has(port) && (!protocol || protocol === "tcp") && Boolean(address) && !isLoopback(address!),
  );
  if (hasPublicWebPort && explicitWebConsoleIdentity.test(words)) return "console";
  if (workerIdentity.test(words)) return "worker";
  if (infraIdentity.test(words) || (ports.length && ports.every(({ port, protocol }) =>
    infraPorts.has(port) || (protocol !== undefined && protocol !== "tcp")))) return "infra";
  if (apiIdentity.test(words)) return "api";
  if (consoleIdentity.test(words)) return "console";
  if (ports.some(({ port }) => port === 80 || port === 443 ||
      (devHttpPorts.has(port) && /\b(?:node|python\d*(?:\.\d+)?)\b/i.test(words)))) return "api";
  return ports.length ? "infra" : "worker";
}

function hostLiteral(host: string): string {
  return unbracket(host).includes(":") ? `[${unbracket(host)}]` : host;
}

function directUrl(machineIp: string, { port, address, protocol }: ServicePort): string | null {
  if (!machineIp || !address || (protocol && protocol !== "tcp") || isLoopback(address)) return null;
  if (!isWildcard(address) && normalizeAddress(address) !== normalizeAddress(machineIp)) return null;
  return `${port === 443 || port === 47990 ? "https" : "http"}://${hostLiteral(machineIp)}:${port}`;
}

function portEndpoint(machineIp: string, binding: ServicePort): string {
  const { port, address } = binding;
  if (!address) return `:${port}`;
  const host = hostLiteral(isWildcard(address) && machineIp ? machineIp : address);
  return `${host}:${port}${isLoopback(address) ? " (仅本机)" : ""}`;
}

function prioritizePorts(identity: string, ports: ServicePort[]): ServicePort[] {
  const preferredPort = /\borca(?:d)?\b/i.test(identity) ? 6768 : /\bstrata\b/i.test(identity) ? 18080 :
    /\bworkerd\b/i.test(identity) ? 8787 : /\bminio\b/i.test(identity) ? 9091 :
    /\bsunshine\b/i.test(identity) ? 47990 : /\blm[\s-]studio\b/i.test(identity) ? 1234 :
    /\bkb-api\b/i.test(identity) ? 8080 : undefined;
  const preferred = ports.find(({ port }) => port === preferredPort);
  return preferred ? [preferred, ...ports.filter(binding => binding !== preferred)] : ports;
}

const normalizedName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const genericDirectories = new Set(["apps", "packages", "src", "web", "worker", "server", "frontend", "backend", "dist", "build"]);

function processRepository({ cwd, args }: RemoteListeningProcess): string {
  let dir = cwd.replace(/ \(deleted\)$/, "");
  while (genericDirectories.has(posix.basename(dir).toLowerCase())) dir = posix.dirname(dir);
  if (/^\/(?:home\/[^/]+|root|tmp|var|usr|opt)\/?$/.test(dir)) return "";
  const repo = posix.basename(dir).replace(/^\./, "");
  const command = posix.basename(args.trimStart().split(/\s+/, 1)[0]);
  return repo && command.startsWith(`${repo}-`) ? command : repo;
}

function processFramework(process: RemoteListeningProcess): string {
  return /\b(?:uvicorn|gunicorn|vite|next-server|caddy|workerd)\b/i.exec(process.comm)?.[0] ??
    /(?:^|[\s/])(?:uvicorn|gunicorn|vite|next-server|caddy|workerd)(?=$|[\s/])/i.exec(process.args)?.[0].trim().replace(/^\//, "") ?? "";
}

function processNames(process: RemoteListeningProcess): string[] {
  return [processRepository(process), process.comm, processFramework(process)].filter(Boolean).map(normalizedName).filter(Boolean);
}

type DiscoveredService = {
  source: "systemd" | "docker" | "process";
  key: string;
  name: string;
  scope: string;
  version?: string;
  identity: string;
  ports: ServicePort[];
  healthy: boolean | null;
  summary: string;
};

export function synthesizeRemoteDeployments(
  machine: FleetMachine,
  snapshot: RemoteHostSnapshot,
  seenTargets: Set<string>,
): DeployedServiceEntry[] {
  if (!snapshot.reachable) return [];
  const entries: DeployedServiceEntry[] = [];
  const common = { machineId: machine.id, machineName: machine.name, machineIp: machine.ip, machineOnline: machine.online, managedServiceId: null };
  const machineIp = normalizeAddress(machine.ip);
  const machineHosts = new Set([machine.ip, machine.dnsName].filter(Boolean).map(host => normalizeAddress(host).replace(/\.$/, "")));
  const claimPrefix = `remote:${machine.id}:`;
  const claimed = new Set<number>();
  for (const target of seenTargets) {
    if (target.startsWith(claimPrefix)) {
      const port = portNumber(target.slice(claimPrefix.length));
      if (port) claimed.add(port);
      continue;
    }
    const url = httpUrl(target);
    if (url && machineHosts.has(normalizeAddress(url.hostname).replace(/\.$/, ""))) {
      claimed.add(Number(url.port || (url.protocol === "https:" ? 443 : 80)));
    }
  }

  const localRoutePorts = new Map<FleetServeRoute, number>();
  const routesByPort = new Map<number, FleetServeRoute>();
  for (const route of snapshot.serveRoutes) {
    if (httpUrl(route.publicUrl)?.protocol !== "https:") continue;
    const target = serveTargetUrl(route.target);
    const hostname = target && normalizeAddress(target.hostname);
    if (!target || !hostname || !(isLoopback(hostname) || isWildcard(hostname) || hostname === machineIp ||
        hostname === normalizeAddress(snapshot.ip))) continue;
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    localRoutePorts.set(route, port);
    if (!routesByPort.has(port)) routesByPort.set(port, route);
  }

  const bindings = new Map<number, RemoteListeningProcess>();
  const listeners = snapshot.listeningProcesses.filter(process =>
    !ignoredPorts.has(process.port) && process.port <= 60_000 &&
    !(process.port >= 32_768 && /%tailscale\d+$/i.test(process.bindAddress)),
  );
  for (const process of listeners) {
    const previous = bindings.get(process.port);
    if (!previous || bindingRank(process.bindAddress, machine.ip) > bindingRank(previous.bindAddress, machine.ip)) {
      bindings.set(process.port, process);
    }
  }

  const representedNames = new Set<string>();
  const claim = (port: number) => {
    claimed.add(port);
    seenTargets.add(`${claimPrefix}${port}`);
  };
  const addService = (service: DiscoveredService): boolean => {
    const ports = prioritizePorts(service.identity, service.ports.filter(({ port }) => !claimed.has(port)));
    if (service.ports.length && !ports.length) return false;
    const webPorts = ports.filter(({ port, protocol }) => !infraPorts.has(port) && (!protocol || protocol === "tcp"));
    const servedPort = webPorts.find(({ port }) => routesByPort.has(port));
    const kind = serviceKind(service.identity, ports, servedPort !== undefined);
    const web = kind === "console" || kind === "api";
    const route = web && servedPort ? routesByPort.get(servedPort.port) : undefined;
    const primary = (web ? servedPort ?? webPorts.find(port => directUrl(machine.ip, port)) ?? webPorts[0] : undefined) ?? ports[0];
    const httpEndpoint = web && primary ? directUrl(machine.ip, primary) : null;
    const consoleUrl = route?.publicUrl ?? httpEndpoint;
    for (const { port } of ports) claim(port);
    if (route) seenTargets.add(route.publicUrl);
    const directTarget = httpEndpoint && httpUrl(httpEndpoint);
    if (directTarget) seenTargets.add(directTarget.href.replace(/\/$/, ""));
    entries.push({
      ...common,
      id: `${service.source}:${machine.id}:${service.key}`,
      source: service.source,
      name: service.name,
      scope: service.scope,
      version: service.version ?? "",
      endpoint: httpEndpoint ?? (primary ? portEndpoint(machine.ip, primary) : ""),
      publicUrl: route?.publicUrl ?? null,
      consoleUrl,
      hasConsole: consoleUrl !== null,
      kind,
      ports: ports.map(({ port }) => String(port)),
      healthy: service.healthy,
      latencyMs: route?.latencyMs ?? null,
      summary: service.summary,
    });
    return true;
  };

  const addSystemd = (scope: RemoteSystemdService["scope"]) => {
    for (const service of snapshot.systemdServices) {
      const unitName = service.unit.replace(/\.service$/, "");
      if (service.scope !== scope || systemNoise.test(unitName)) continue;
      const unitKey = normalizedName(unitName);
      const matched = listeners.filter(process => processNames(process).includes(unitKey));
      const inferred = new Set([...service.inferredPorts, ...matched.map(process => process.port)]);
      const ports = [...inferred].filter(port => !ignoredPorts.has(port))
        .map(port => ({ port, address: bindings.get(port)?.bindAddress }));
      if (scope === "system" && !ports.length) continue;
      const ownedProcesses = listeners.filter(process => inferred.has(process.port));
      const ownedHints = ownedProcesses
        .map(process => [processFramework(process), /\b(?:webui|gradio)\b/i.exec(process.args)?.[0] ?? ""].filter(Boolean).join(" "))
        .filter(Boolean)
        .join(" ");
      if (addService({
        source: "systemd", key: `${scope}:${service.unit}`, name: service.description || unitName,
        scope: scope === "user" ? "Systemd 用户服务" : "Systemd 系统服务",
        identity: `${unitName} ${service.description} ${ownedHints}`.trim(), ports,
        healthy: service.activeState === "active" && service.subState === "running" ? true : service.activeState === "failed" ? false : null,
        summary: `${service.unit} · ${service.activeState}/${service.subState}`,
      })) {
        representedNames.add(unitKey);
        for (const process of matched) for (const name of processNames(process)) representedNames.add(name);
      }
    }
  };

  addSystemd("user");
  for (const container of snapshot.dockerContainers) {
    const ports = container.ports.map(({ hostPort, hostIp, protocol }) => ({ port: hostPort, address: hostIp, protocol }));
    if (addService({
      source: "docker", key: container.name, name: container.name, scope: "Docker 容器", version: container.image,
      identity: `${container.name} ${container.image}`, ports, healthy: container.healthy, summary: container.status,
    })) representedNames.add(normalizedName(container.name));
  }
  addSystemd("system");

  const processGroups = new Map<string, { process: RemoteListeningProcess; ports: Map<number, ServicePort> }>();
  for (const process of listeners) {
    if (!process.comm || systemNoise.test(process.comm)) continue;
    for (const name of processNames(process)) representedNames.add(name);
    if (claimed.has(process.port)) continue;
    const layer = process.hostLayer ?? "linux";
    const key = `${layer}:${process.pid === null ? `${process.comm}:${process.cwd}` : String(process.pid)}`;
    const group = processGroups.get(key) ?? { process, ports: new Map<number, ServicePort>() };
    const previous = group.ports.get(process.port)?.address;
    if (!previous || bindingRank(process.bindAddress, machine.ip) > bindingRank(previous, machine.ip)) {
      group.ports.set(process.port, { port: process.port, address: process.bindAddress });
    }
    processGroups.set(key, group);
  }
  for (const { process, ports: bindingsByPort } of processGroups.values()) {
    const repo = processRepository(process);
    const framework = processFramework(process);
    const name = repo || framework || process.comm;
    const argHint = /\b(?:table-runner|worker|webui|gradio|orcad-server)\b/i.exec(process.args.replaceAll("_", "-"))?.[0] ?? "";
    const identity = `${repo} ${framework || process.comm} ${argHint}`.trim();
    const ports = prioritizePorts(identity, [...bindingsByPort.values()].filter(({ port }) => !claimed.has(port)));
    if (!ports.length) continue;
    const labelPort = ports.find(({ port }) => routesByPort.has(port)) ?? ports[0];
    const extra = framework && normalizedName(framework) !== normalizedName(name) ? `${framework} ` : "";
    const scopeLabel = process.hostLayer === "windows" ? "Windows 监听进程" : "监听进程";
    addService({
      source: "process", key: `${process.hostLayer === "windows" ? "win:" : ""}${normalizedName(name) || process.comm}:${Math.min(...ports.map(({ port }) => port))}`,
      name: `${name} (${extra}:${labelPort.port})`, scope: scopeLabel,
      identity, ports, healthy: true,
      summary: `${framework || process.comm}${process.pid === null ? "" : ` · PID ${process.pid}`}`,
    });
  }

  for (const route of snapshot.serveRoutes) {
    const port = localRoutePorts.get(route);
    if (port !== undefined && (claimed.has(port) || ignoredPorts.has(port) || infraPorts.has(port))) continue;
    if ((route.publicUrl && seenTargets.has(route.publicUrl)) || httpUrl(route.publicUrl)?.protocol !== "https:") continue;
    if (port !== undefined) claim(port);
    seenTargets.add(route.publicUrl);
    entries.push({
      ...common, id: `serve:${machine.id}:${route.publicUrl}`, source: "tailscale_serve", name: `Tailscale Serve :${route.httpsPort}${port ? ` (→ :${port})` : ""}`,
      scope: "Tailnet 暴露服务", version: "", endpoint: route.target, publicUrl: route.publicUrl, consoleUrl: route.publicUrl,
      hasConsole: true, kind: "console", ports: port ? [String(port)] : [], healthy: route.healthy, latencyMs: route.latencyMs,
      summary: route.healthy === null ? "后端端口未探测" : route.healthy ? "Tailscale HTTPS 代理在线" : "后端端口当前未响应",
    });
  }

  for (const session of new Set(snapshot.tmuxSessions)) {
    if (representedNames.has(normalizedName(session))) continue;
    entries.push({
      ...common, id: `tmux:${machine.id}:${session}`, source: "tmux", name: session, scope: "远端常驻 tmux 服务",
      version: "", endpoint: `ssh ${snapshot.hostAlias} · tmux:${session}`, publicUrl: null, consoleUrl: null,
      hasConsole: false, kind: "worker", healthy: null, latencyMs: null, summary: "常驻后台 tmux 会话运行中",
    });
  }
  return entries;
}
