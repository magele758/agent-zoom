import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { DeployedServiceEntry, FleetMachine, OperationsTopology } from "./operations-department-types.ts";
import { buildOperationsTopology } from "./server/ops-fleet.ts";
import {
  clearRemoteDiscoveryCache,
  parseRemoteHostSnapshot,
  probeRemoteHostServices,
  synthesizeRemoteDeployments,
  type RemoteDockerContainer,
  type RemoteExecFn,
  type RemoteHostSnapshot,
} from "./server/ops-remote-discovery.ts";

const UBUNTU1_IP = "100.108.223.41";
const UBUNTU2_IP = "100.92.48.55";
const TAILNET_HOST = "shinemo.taile7bb25.ts.net";

const SSH_CONFIG = `
Host jms
  HostName 10.1.1.1
Host ubuntu1
  HostName ${UBUNTU1_IP}
  User shinemo
Host ubuntu2
  HostName ${UBUNTU2_IP}
  User shinemo
Host github.com
  HostName github.com
`;

function probeOutput(parts: Partial<Record<"DOCKER" | "SYSTEMD_USER" | "SYSTEMD_SYSTEM" | "PORTS" | "PROCS" | "TMUX" | "TAILSCALE_SERVE", string>>): string {
  const order = ["DOCKER", "SYSTEMD_USER", "SYSTEMD_SYSTEM", "PORTS", "PROCS", "TMUX", "TAILSCALE_SERVE"] as const;
  return `${order.map(name => `===${name}===\n${parts[name] ?? ""}`).join("\n")}\n===END===\n`;
}

function dockerRow(name: string, status: string, ports: string, image: string): string {
  return [name, status, ports, image].join("\t");
}

function unitRow(unit: string, description: string): string {
  return `${unit} loaded active running ${description}`;
}

function listen(local: string, comm: string, pid: number): string {
  const peer = local.startsWith("*") ? "*:*" : "0.0.0.0:*";
  return `LISTEN 0 128 ${local} ${peer} users:(("${comm}",pid=${pid},fd=3))`;
}

function proc(pid: number, comm: string, cwd: string, args = comm): string {
  return [String(pid), comm, cwd, args].join("\t");
}

const ubuntu1Script = probeOutput({
  DOCKER: [
    dockerRow("termix", "Up 3 days (healthy)", "0.0.0.0:8081->8080/tcp, [::]:8081->8080/tcp", "ghcr.io/termix:latest"),
    dockerRow("e2b-grafana", "Up 2 days", "0.0.0.0:53000->3000/tcp", "grafana/grafana:11"),
    dockerRow("e2b-supabase-studio", "Up 2 days", "0.0.0.0:3030->3000/tcp", "supabase/studio:latest"),
    dockerRow("aihot-web-1", "Up 12 hours", "0.0.0.0:13173->3000/tcp", "aihot/web:latest"),
    dockerRow("crawl4ai", "Up 4 days", "0.0.0.0:11235->11235/tcp", "unclecode/crawl4ai:latest"),
    dockerRow("firecrawl-api-1", "Up 4 days", "0.0.0.0:3002->3002/tcp", "firecrawl/api:latest"),
    dockerRow("multica-frontend-1", "Up 6 hours", "127.0.0.1:3000->3000/tcp", "multica/frontend:latest"),
    dockerRow("e2b-postgres", "Up 9 days", "0.0.0.0:5432->5432/tcp", "postgres:16"),
    dockerRow("e2b-redis", "Up 9 days", "0.0.0.0:6379->6379/tcp", "redis:7-alpine"),
  ].join("\n"),
  SYSTEMD_USER: [
    unitRow("gtm-agent.service", "GTM Agent Demand-Side Workbench :52334"),
    unitRow("context-graph.service", "Context Graph :52341"),
    unitRow("password-one.service", "Password One :52342"),
    unitRow("bazi-kanban.service", "Bazi Kanban :18888"),
    unitRow("dbus.service", "D-Bus User Message Bus"),
    unitRow("gpg-agent.service", "GnuPG cryptographic agent"),
  ].join("\n"),
  SYSTEMD_SYSTEM: [
    unitRow("ssh.service", "OpenBSD Secure Shell server"),
    unitRow("dbus.service", "D-Bus System Message Bus"),
  ].join("\n"),
  PORTS: [
    "State Recv-Q Send-Q Local Address:Port Peer Address:PortProcess",
    listen("0.0.0.0:22", "sshd", 101),
    listen("0.0.0.0:18443", "caddy", 102),
    listen("0.0.0.0:4173", "node", 103),
    listen("0.0.0.0:8081", "docker-proxy", 104),
    listen("0.0.0.0:5432", "docker-proxy", 111),
    listen("0.0.0.0:52334", "node", 105),
    listen("127.0.0.1:18888", "node", 106),
    listen("0.0.0.0:52341", "node", 107),
    listen("0.0.0.0:52342", "node", 108),
    listen("127.0.0.1:3000", "node", 109),
    listen("127.0.0.1:4222", "gpg-agent", 110),
  ].join("\n"),
  PROCS: [
    proc(101, "sshd", "/", "/usr/sbin/sshd -D"),
    proc(102, "caddy", "/home/shinemo/.vk-kanban", "caddy run --config /home/shinemo/.vk-kanban/Caddyfile"),
    proc(103, "node", "/home/shinemo/apps/audiobook", "node server.js"),
    proc(104, "docker-proxy", "/", "docker-proxy"),
    proc(111, "docker-proxy", "/", "docker-proxy"),
    proc(105, "node", "/home/shinemo/gtm-agent", "node dist/server.js"),
    proc(106, "node", "/home/shinemo/bazi-kanban", "node server.js"),
    proc(107, "node", "/home/shinemo/context-graph", "node server.js"),
    proc(108, "node", "/home/shinemo/password-one", "node server.js"),
    proc(109, "node", "/home/shinemo/multica-frontend", "node server.js"),
    proc(110, "gpg-agent", "/home/shinemo", "gpg-agent --daemon"),
  ].join("\n"),
  TMUX: "gtm-agent\nspare-notes",
  TAILSCALE_SERVE: JSON.stringify({
    TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8445": { HTTPS: true } },
    Web: {
      [`${TAILNET_HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8081" } } },
      [`${TAILNET_HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
      [`${TAILNET_HOST}:8445`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:18888" } } },
    },
  }),
});

const ubuntu2Script = probeOutput({
  DOCKER: [
    dockerRow("langfuse-langfuse-web-1", "Up 5 days", "0.0.0.0:3100->3000/tcp, [::]:3100->3000/tcp", "langfuse/langfuse:latest"),
    dockerRow("langfuse-minio-1", "Up 5 days", "0.0.0.0:9090->9000/tcp, [::]:9090->9000/tcp", "minio/minio:latest"),
    dockerRow("cube-proxy-coredns", "Restarting (1) 31 seconds ago", "", "coredns/coredns:latest"),
    dockerRow("langfuse-postgres-1", "Up 5 days", "127.0.0.1:5432->5432/tcp", "postgres:16"),
    dockerRow("registry", "Up 20 hours", "0.0.0.0:5000->5000/tcp", "registry:2"),
  ].join("\n"),
  SYSTEMD_USER: [
    unitRow("ppeng-web.service", "PPeng Web :23100"),
    unitRow("ppeng-daemon.service", "PPeng Daemon :27070"),
  ].join("\n"),
  SYSTEMD_SYSTEM: unitRow("ssh.service", "OpenBSD Secure Shell server"),
  PORTS: [
    "State Recv-Q Send-Q Local Address:Port Peer Address:PortProcess",
    listen(`${UBUNTU2_IP}:8000`, "uvicorn", 201),
    listen("0.0.0.0:5173", "vite", 202),
    listen("0.0.0.0:18080", "strata", 203),
    listen("*:20081", "easy-stock-serv", 204),
    listen("0.0.0.0:23100", "node", 205),
    listen("127.0.0.1:27070", "ppeng-daemon", 206),
    listen("0.0.0.0:22", "sshd", 207),
  ].join("\n"),
  PROCS: [
    proc(201, "uvicorn", "/home/shinemo/penglei/data-agent", "uvicorn app:app --host 100.92.48.55 --port 8000"),
    proc(202, "vite", "/home/shinemo/penglei/CubeSandbox/web", "vite --host 0.0.0.0 --port 5173"),
    proc(203, "strata", "/home/shinemo/penglei/strata", "strata serve"),
    proc(204, "easy-stock-serv", "/home/shinemo/penglei/easy-stock-server", "/usr/local/bin/easy-stock-server"),
    proc(205, "node", "/home/shinemo/ppeng-web", "node server.js"),
    proc(206, "ppeng-daemon", "/home/shinemo/ppeng-daemon", "ppeng-daemon"),
    proc(207, "sshd", "/", "/usr/sbin/sshd -D"),
  ].join("\n"),
  TMUX: "",
  TAILSCALE_SERVE: "{}",
});

function linuxMachine(id: string, ip: string): FleetMachine {
  return {
    id,
    name: id,
    hostName: id,
    dnsName: `${id}.tail.ts.net`,
    os: "linux",
    ip,
    self: false,
    online: true,
    connection: "direct",
    relay: null,
    lastSeen: "2026-12-02T08:00:00.000Z",
    load1: 0.4,
    ncpu: 8,
    memFreeMb: 4096,
    memTotalMb: 16384,
    gpus: [],
    tmuxSessions: [],
    activeAgents: 0,
    serveRoutes: [],
    telemetryAt: "2026-12-02T08:00:00.000Z",
    sshAlias: id,
  };
}

function deploy(script: string, id: string, ip: string, seen = new Set<string>()): { snapshot: RemoteHostSnapshot; entries: DeployedServiceEntry[]; seen: Set<string> } {
  const snapshot = parseRemoteHostSnapshot(id, ip, script);
  const entries = synthesizeRemoteDeployments(linuxMachine(id, ip), snapshot, seen);
  return { snapshot, entries, seen };
}

function only(entries: DeployedServiceEntry[], pattern: RegExp): DeployedServiceEntry {
  const hits = entries.filter(entry => pattern.test(entry.name) || pattern.test(entry.id));
  assert.equal(hits.length, 1, `${pattern} matched ${hits.length}: [${entries.map(entry => `${entry.source}:${entry.name}`).join(" | ")}]`);
  return hits[0];
}

function absent(entries: DeployedServiceEntry[], pattern: RegExp) {
  const hits = entries.filter(entry => pattern.test(`${entry.id}\n${entry.name}`));
  assert.deepEqual(hits.map(entry => entry.name), [], `${pattern} should be filtered out`);
}

function assertHttp(entry: DeployedServiceEntry, ip: string, port: number) {
  assert.equal(entry.hasConsole, true, entry.name);
  assert.equal(entry.consoleUrl, `http://${ip}:${port}`, entry.name);
}

function assertHttps(entry: DeployedServiceEntry, url: string) {
  assert.equal(entry.hasConsole, true, entry.name);
  assert.equal(entry.consoleUrl, url, entry.name);
}

function assertInfra(entry: DeployedServiceEntry) {
  assert.equal(entry.kind, "infra", entry.name);
  assert.equal(entry.hasConsole, false, entry.name);
  assert.equal(entry.consoleUrl, null, entry.name);
}

function published(container: RemoteDockerContainer | undefined, hostPort: number) {
  assert.ok(container, `missing container for :${hostPort}`);
  const hits = container.ports.filter(port => port.hostPort === hostPort);
  assert.equal(hits.length, 1, `${container.name} ports ${JSON.stringify(container.ports)}`);
  return hits[0];
}

function assertNoNoise(entries: DeployedServiceEntry[]) {
  absent(entries, /dbus/i);
  absent(entries, /gpg-agent/i);
  absent(entries, /sshd/i);
  absent(entries, /docker-proxy/i);
  assert.equal(entries.some(entry => (entry.ports ?? []).includes("22") || /:22(?:\D|$)/.test(`${entry.endpoint} ${entry.consoleUrl ?? ""}`)), false);
}

function assertUnique(entries: DeployedServiceEntry[]) {
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
}

test("ubuntu1 解析 Docker、用户服务、Serve 与监听进程，并折叠重复端口", () => {
  const { snapshot } = deploy(ubuntu1Script, "ubuntu1", UBUNTU1_IP);
  assert.equal(snapshot.reachable, true);
  assert.equal(snapshot.hostAlias, "ubuntu1");
  assert.equal(snapshot.ip, UBUNTU1_IP);
  assert.equal(Number.isNaN(Date.parse(snapshot.probedAt)), false);

  assert.deepEqual(snapshot.dockerContainers.map(container => container.name), [
    "termix", "e2b-grafana", "e2b-supabase-studio", "aihot-web-1", "crawl4ai",
    "firecrawl-api-1", "multica-frontend-1", "e2b-postgres", "e2b-redis",
  ]);
  const termix = snapshot.dockerContainers[0];
  assert.equal(termix.healthy, true);
  const termixPort = published(termix, 8081);
  assert.equal(termixPort.hostIp, "0.0.0.0");
  assert.equal(termixPort.containerPort, 8080);
  assert.equal(termixPort.protocol, "tcp");
  assert.equal(published(snapshot.dockerContainers.find(container => container.name === "multica-frontend-1"), 3000).hostIp, "127.0.0.1");
  assert.equal(published(snapshot.dockerContainers.find(container => container.name === "e2b-postgres"), 5432).hostIp, "0.0.0.0");

  const gtm = snapshot.systemdServices.find(service => service.unit === "gtm-agent.service");
  assert.ok(gtm);
  assert.equal(gtm.scope, "user");
  assert.equal(gtm.activeState, "active");
  assert.equal(gtm.subState, "running");
  assert.deepEqual(gtm.inferredPorts, [52334]);
  assert.equal(snapshot.systemdServices.filter(service => service.unit === "dbus.service").length, 2);
  assert.equal(snapshot.systemdServices.some(service => service.unit === "gpg-agent.service"), true);

  const caddy = snapshot.listeningProcesses.find(process => process.port === 18443);
  assert.equal(caddy?.comm, "caddy");
  assert.equal(caddy?.cwd, "/home/shinemo/.vk-kanban");
  assert.equal(caddy?.bindAddress, "0.0.0.0");
  assert.equal(caddy?.pid, 102);
  const audiobook = snapshot.listeningProcesses.find(process => process.port === 4173);
  assert.equal(audiobook?.cwd, "/home/shinemo/apps/audiobook");
  assert.equal(snapshot.listeningProcesses.find(process => process.port === 22)?.comm, "sshd");
  assert.deepEqual(snapshot.tmuxSessions, ["gtm-agent", "spare-notes"]);

  assert.deepEqual(snapshot.serveRoutes.map(route => ({
    httpsPort: route.httpsPort,
    target: route.target,
    publicUrl: route.publicUrl,
    healthy: route.healthy,
  })), [
    { httpsPort: 443, target: "http://127.0.0.1:8081", publicUrl: `https://${TAILNET_HOST}/`, healthy: null },
    { httpsPort: 8443, target: "http://127.0.0.1:3000", publicUrl: `https://${TAILNET_HOST}:8443/`, healthy: null },
    { httpsPort: 8445, target: "http://127.0.0.1:18888", publicUrl: `https://${TAILNET_HOST}:8445/`, healthy: null },
  ]);
});

test("ubuntu1 合成可点击控制台，基础设施无控制台，并滤掉系统噪声", () => {
  const { entries, seen } = deploy(ubuntu1Script, "ubuntu1", UBUNTU1_IP);
  assertUnique(entries);
  assertNoNoise(entries);
  assert.equal(entries.filter(entry => entry.source === "tailscale_serve").length, 0);
  assert.deepEqual(entries.filter(entry => entry.source === "tmux").map(entry => entry.name), ["spare-notes"]);

  const termix = only(entries, /^termix$/);
  assert.equal(termix.source, "docker");
  assert.equal(termix.kind, "console");
  assert.equal(termix.machineId, "ubuntu1");
  assert.equal(termix.machineIp, UBUNTU1_IP);
  assert.equal(termix.publicUrl, `https://${TAILNET_HOST}/`);
  assertHttps(termix, `https://${TAILNET_HOST}/`);

  const multica = only(entries, /multica-frontend/);
  assert.equal(multica.source, "docker");
  assert.equal(multica.kind, "console");
  assertHttps(multica, `https://${TAILNET_HOST}:8443/`);
  assert.equal(multica.consoleUrl?.includes(UBUNTU1_IP), false);

  const bazi = only(entries, /bazi-kanban/);
  assert.equal(bazi.source, "systemd");
  assert.equal(bazi.kind, "console");
  assertHttps(bazi, `https://${TAILNET_HOST}:8445/`);

  for (const [pattern, port] of [
    [/e2b-grafana/, 53000],
    [/e2b-supabase-studio/, 3030],
    [/aihot-web/, 13173],
    [/gtm-agent/, 52334],
    [/context-graph/, 52341],
    [/password-one/, 52342],
    [/crawl4ai/, 11235],
    [/firecrawl-api/, 3002],
    [/vk-kanban/, 18443],
    [/audiobook/, 4173],
  ] as const) {
    assertHttp(only(entries, pattern), UBUNTU1_IP, port);
  }

  assert.equal(only(entries, /e2b-grafana/).kind, "console");
  assert.equal(only(entries, /e2b-supabase-studio/).kind, "console");
  assert.equal(only(entries, /aihot-web/).kind, "console");
  assert.equal(only(entries, /gtm-agent/).kind, "console");
  assert.equal(only(entries, /gtm-agent/).source, "systemd");
  assert.equal(only(entries, /vk-kanban/).kind, "console");
  assert.equal(only(entries, /vk-kanban/).source, "process");
  assertInfra(only(entries, /e2b-postgres/));
  assertInfra(only(entries, /e2b-redis/));
  assert.equal(only(entries, /spare-notes/).hasConsole, false);
  assert.equal(seen.has(`http://${UBUNTU1_IP}:53000`), true);
  assert.equal(seen.has(`https://${TAILNET_HOST}/`), true);
});

test("ubuntu2 解析重启容器、回环数据库与具体监听地址", () => {
  const { snapshot } = deploy(ubuntu2Script, "ubuntu2", UBUNTU2_IP);
  assert.equal(snapshot.reachable, true);
  assert.deepEqual(snapshot.serveRoutes, []);
  const web = snapshot.dockerContainers.find(container => container.name === "langfuse-langfuse-web-1");
  const webPort = published(web, 3100);
  assert.equal(webPort.hostIp, "0.0.0.0");
  assert.equal(webPort.containerPort, 3000);
  assert.equal(web?.healthy, true);
  const coredns = snapshot.dockerContainers.find(container => container.name === "cube-proxy-coredns");
  assert.equal(coredns?.healthy, false);
  assert.deepEqual(coredns?.ports, []);
  assert.equal(published(snapshot.dockerContainers.find(container => container.name === "langfuse-postgres-1"), 5432).hostIp, "127.0.0.1");
  assert.equal(snapshot.listeningProcesses.find(process => process.port === 8000)?.bindAddress, UBUNTU2_IP);
  assert.equal(snapshot.listeningProcesses.find(process => process.port === 8000)?.cwd, "/home/shinemo/penglei/data-agent");
  assert.equal(snapshot.listeningProcesses.find(process => process.port === 5173)?.cwd, "/home/shinemo/penglei/CubeSandbox/web");
  assert.equal(snapshot.listeningProcesses.find(process => process.port === 20081)?.bindAddress, "*");
  const ppengWeb = snapshot.systemdServices.find(service => service.unit === "ppeng-web.service");
  assert.deepEqual(ppengWeb?.inferredPorts, [23100]);
  assert.deepEqual(snapshot.systemdServices.find(service => service.unit === "ppeng-daemon.service")?.inferredPorts, [27070]);
});

test("ubuntu2 给 Web、API 可点击地址，回环 daemon 与重启 CoreDNS 不可当控制台", () => {
  const { entries } = deploy(ubuntu2Script, "ubuntu2", UBUNTU2_IP);
  assertUnique(entries);
  assertNoNoise(entries);

  const langfuse = only(entries, /langfuse-langfuse-web/);
  assert.equal(langfuse.kind, "console");
  assert.equal(langfuse.source, "docker");
  assertHttp(langfuse, UBUNTU2_IP, 3100);

  const minio = only(entries, /langfuse-minio/);
  assert.equal(minio.kind, "console");
  assertHttp(minio, UBUNTU2_IP, 9090);

  const coredns = only(entries, /cube-proxy-coredns/);
  assert.equal(coredns.healthy, false);
  assert.equal(coredns.hasConsole, false);
  assert.equal(coredns.consoleUrl, null);

  assertInfra(only(entries, /langfuse-postgres/));

  const registry = only(entries, /^registry$/);
  assert.equal(registry.kind, "api");
  assertHttp(registry, UBUNTU2_IP, 5000);

  const ppengWeb = only(entries, /ppeng-web/);
  assert.equal(ppengWeb.source, "systemd");
  assert.equal(ppengWeb.kind, "console");
  assertHttp(ppengWeb, UBUNTU2_IP, 23100);

  const daemon = only(entries, /ppeng-daemon/);
  assert.equal(daemon.hasConsole, false);
  assert.equal(daemon.consoleUrl, null);
  assert.match(daemon.endpoint, /127\.0\.0\.1/);
  assert.match(daemon.endpoint, /27070/);
  assert.doesNotMatch(daemon.endpoint, /100\.92\.48\.55:27070/);

  const dataAgent = only(entries, /data-agent/);
  assert.equal(dataAgent.source, "process");
  assert.equal(dataAgent.kind, "api");
  assert.match(dataAgent.name, /data-agent/);
  assert.match(dataAgent.name, /uvicorn/);
  assertHttp(dataAgent, UBUNTU2_IP, 8000);

  const cube = only(entries, /CubeSandbox/);
  assert.equal(cube.kind, "console");
  assert.match(cube.name, /vite/);
  assertHttp(cube, UBUNTU2_IP, 5173);

  const strata = only(entries, /strata/);
  assert.equal(strata.kind, "api");
  assertHttp(strata, UBUNTU2_IP, 18080);

  const stock = only(entries, /easy-stock-server/);
  assert.equal(stock.kind, "api");
  assertHttp(stock, UBUNTU2_IP, 20081);
});

test("已占用的目标端口不会再合成一次", () => {
  const seen = new Set([`http://${UBUNTU1_IP}:53000`]);
  const { entries } = deploy(ubuntu1Script, "ubuntu1", UBUNTU1_IP, seen);
  assert.equal(entries.some(entry => /grafana/i.test(entry.name)), false);
  assert.equal(only(entries, /^termix$/).publicUrl, `https://${TAILNET_HOST}/`);
});

test("Docker 健康状态与端口去重，坏掉的 Serve JSON 不会抛错", () => {
  const snapshot = parseRemoteHostSnapshot("demo", "100.64.1.5", probeOutput({
    DOCKER: [
      dockerRow("demo", "Up 1 minute", "127.0.0.1:9091->9001/tcp, 0.0.0.0:9091->9001/tcp, [::]:9091->9001/tcp", "demo:1"),
      dockerRow("bad", "Up 4 seconds (unhealthy)", "0.0.0.0:8080->80/tcp", "bad:1"),
      dockerRow("gone", "Exited (1) 3 days ago", "", "gone:1"),
    ].join("\n"),
    TAILSCALE_SERVE: "{not-json",
    TMUX: "kept",
  }));
  assert.equal(snapshot.reachable, true);
  assert.equal(snapshot.dockerContainers[0]?.healthy, true);
  assert.equal(snapshot.dockerContainers[0]?.ports.length, 1);
  assert.equal(snapshot.dockerContainers[0]?.ports[0]?.hostIp, "0.0.0.0");
  assert.equal(snapshot.dockerContainers[0]?.ports[0]?.hostPort, 9091);
  assert.equal(snapshot.dockerContainers[0]?.ports[0]?.containerPort, 9001);
  assert.equal(snapshot.dockerContainers[1]?.healthy, false);
  assert.equal(snapshot.dockerContainers[2]?.healthy, false);
  assert.deepEqual(snapshot.serveRoutes, []);
  assert.deepEqual(snapshot.tmuxSessions, ["kept"]);

  const empty = parseRemoteHostSnapshot("bare", "100.64.0.9", "  \n");
  assert.equal(empty.reachable, false);
  assert.deepEqual(synthesizeRemoteDeployments(linuxMachine("bare", "100.64.0.9"), empty, new Set()), []);
  assert.doesNotThrow(() => parseRemoteHostSnapshot("bare", "100.64.0.9", "===TMUX===\nonly-tmux\n===END===\n"));
});

test("探测结果按主机缓存，bypassCache 刷新，SSH 失败降级为不可达", async () => {
  clearRemoteDiscoveryCache();
  const calls: Array<{ file: string; args: string[]; timeout?: number }> = [];
  let ubuntu1Refresh = false;
  const execFn: RemoteExecFn = async (file, args, options) => {
    calls.push({ file, args, timeout: options?.timeout });
    const target = args.join("\n");
    if (target.includes("cache-ubuntu2")) return { stdout: ubuntu2Script, stderr: "" };
    if (target.includes("cache-ubuntu1") && ubuntu1Refresh) {
      return { stdout: probeOutput({ DOCKER: dockerRow("refreshed", "Up 1 second", "0.0.0.0:9->9/tcp", "refresh:1") }), stderr: "" };
    }
    return { stdout: ubuntu1Script, stderr: "" };
  };

  const first = await probeRemoteHostServices("cache-ubuntu1", UBUNTU1_IP, { execFn });
  const second = await probeRemoteHostServices("cache-ubuntu1", UBUNTU1_IP, { execFn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.file, "ssh");
  assert.equal(calls[0]?.timeout, 6000);
  assert.ok(calls[0]?.args.includes("BatchMode=yes"));
  assert.ok(calls[0]?.args.includes("ConnectTimeout=4"));
  assert.ok(calls[0]?.args.includes("StrictHostKeyChecking=accept-new"));
  assert.ok(calls[0]?.args.includes("cache-ubuntu1"));
  assert.match(calls[0]?.args.join("\n") ?? "", /===DOCKER===/);
  assert.match(calls[0]?.args.join("\n") ?? "", /systemctl/);
  assert.match(calls[0]?.args.join("\n") ?? "", /tailscale serve status/);
  assert.equal(second.probedAt, first.probedAt);
  assert.equal(second.dockerContainers.some(container => container.name === "termix"), true);

  const other = await probeRemoteHostServices("cache-ubuntu2", UBUNTU2_IP, { execFn });
  assert.equal(calls.length, 2);
  assert.equal(other.dockerContainers.some(container => container.name === "langfuse-langfuse-web-1"), true);
  assert.equal(calls.length, 2);

  ubuntu1Refresh = true;
  const refreshed = await probeRemoteHostServices("cache-ubuntu1", UBUNTU1_IP, { execFn, bypassCache: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(refreshed.dockerContainers.map(container => container.name), ["refreshed"]);
  const cachedRefresh = await probeRemoteHostServices("cache-ubuntu1", UBUNTU1_IP, { execFn });
  assert.equal(calls.length, 3);
  assert.equal(cachedRefresh.dockerContainers[0]?.name, "refreshed");

  clearRemoteDiscoveryCache();
  await probeRemoteHostServices("cache-ubuntu1", UBUNTU1_IP, { execFn });
  assert.equal(calls.length, 4);

  let started = 0;
  let releaseGate = () => {};
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const inflightExec: RemoteExecFn = async () => {
    started += 1;
    await gate;
    return { stdout: ubuntu1Script, stderr: "" };
  };
  const pending = Promise.all([
    probeRemoteHostServices("inflight-ubuntu1", UBUNTU1_IP, { execFn: inflightExec }),
    probeRemoteHostServices("inflight-ubuntu1", UBUNTU1_IP, { execFn: inflightExec }),
  ]);
  try {
    await Promise.resolve();
    assert.equal(started, 1);
  } finally {
    releaseGate();
  }
  const [left, right] = await pending;
  assert.equal(started, 1);
  assert.equal(left.reachable, true);
  assert.equal(right.dockerContainers.some(container => container.name === "termix"), true);

  const failed = await probeRemoteHostServices("down-host", UBUNTU1_IP, {
    execFn: async () => { throw new Error("ssh: connect to host down-host port 22: Connection timed out"); },
  });
  assert.equal(failed.reachable, false);
  assert.equal(failed.hostAlias, "down-host");
  assert.equal(failed.ip, UBUNTU1_IP);
  assert.deepEqual(failed.dockerContainers, []);
  assert.deepEqual(failed.systemdServices, []);
  assert.deepEqual(failed.serveRoutes, []);
  clearRemoteDiscoveryCache();
});

function deploymentTier(entry: DeployedServiceEntry): number {
  if (entry.healthy === false || (entry.hasConsole === true && entry.kind === "console")) return 0;
  if (entry.hasConsole === true && entry.kind === "api") return 1;
  if (entry.kind === "infra") return 3;
  return 2;
}

function assertConsolesBeforeInfra(entries: DeployedServiceEntry[], ip: string) {
  const rows = entries.filter(entry => entry.machineIp === ip);
  let lastConsole = -1;
  let firstHealthyInfra = Number.POSITIVE_INFINITY;
  rows.forEach((entry, index) => {
    if (entry.kind === "console" && entry.hasConsole) lastConsole = index;
    if (entry.kind === "infra" && entry.healthy !== false) firstHealthyInfra = Math.min(firstHealthyInfra, index);
    if (index > 0) {
      assert.ok(deploymentTier(entry) >= deploymentTier(rows[index - 1]), rows.map(row => `${deploymentTier(row)}:${row.kind ?? "-"}:${row.name}`).join(" | "));
    }
  });
  assert.ok(lastConsole >= 0, `no web console on ${ip}`);
  assert.ok(Number.isFinite(firstHealthyInfra), `no infra database on ${ip}`);
  assert.ok(lastConsole < firstHealthyInfra, rows.map(entry => `${entry.kind}/${entry.healthy === false ? "down" : "up"}:${entry.name}`).join(" | "));
}

function assertTopologyServices(topology: OperationsTopology) {
  const on = (ip: string) => topology.deployments.filter(entry => entry.machineIp === ip);
  const ubuntu1 = on(UBUNTU1_IP);
  const ubuntu2 = on(UBUNTU2_IP);
  assertUnique(topology.deployments);
  assertNoNoise(ubuntu1);
  assertNoNoise(ubuntu2);

  const termix = only(ubuntu1, /^termix$/);
  assert.equal(new URL(termix.publicUrl ?? "http://invalid").href, `https://${TAILNET_HOST}/`);
  assert.equal(new URL(termix.consoleUrl ?? "http://invalid").href, `https://${TAILNET_HOST}/`);
  assert.equal(new URL(only(ubuntu1, /multica-frontend/).consoleUrl ?? "http://invalid").href, `https://${TAILNET_HOST}:8443/`);
  assert.equal(new URL(only(ubuntu1, /bazi-kanban/).consoleUrl ?? "http://invalid").href, `https://${TAILNET_HOST}:8445/`);
  for (const [pattern, port] of [[/e2b-grafana/, 53000], [/e2b-supabase-studio/, 3030], [/aihot-web/, 13173], [/gtm-agent/, 52334]] as const) {
    const entry = only(ubuntu1, pattern);
    assert.equal(entry.hasConsole, true, entry.name);
    assert.equal(new URL(entry.consoleUrl ?? "http://invalid").href, `http://${UBUNTU1_IP}:${port}/`);
  }
  assertInfra(only(ubuntu1, /e2b-postgres/));
  assertInfra(only(ubuntu1, /e2b-redis/));

  const langfuse = only(ubuntu2, /langfuse-langfuse-web/);
  assert.equal(langfuse.hasConsole, true);
  assert.equal(new URL(langfuse.consoleUrl ?? "http://invalid").href, `http://${UBUNTU2_IP}:3100/`);
  assert.equal(only(ubuntu2, /cube-proxy-coredns/).healthy, false);
  const ppengWeb = only(ubuntu2, /ppeng-web/);
  assert.equal(new URL(ppengWeb.consoleUrl ?? "http://invalid").href, `http://${UBUNTU2_IP}:23100/`);
  const daemon = only(ubuntu2, /ppeng-daemon/);
  assert.equal(daemon.hasConsole, false);
  assert.equal(daemon.consoleUrl, null);
  for (const [pattern, port] of [[/data-agent|uvicorn/, 8000], [/CubeSandbox|vite/, 5173], [/easy-stock/, 20081], [/strata/, 18080]] as const) {
    const entry = only(ubuntu2, pattern);
    assert.equal(entry.hasConsole, true, entry.name);
    assert.equal(new URL(entry.consoleUrl ?? "http://invalid").href, `http://${UBUNTU2_IP}:${port}/`);
  }
  assert.equal(ubuntu2.filter(entry => entry.name === "spare-notes").length, 0);
  assert.equal(ubuntu1.filter(entry => entry.name === "spare-notes").length, 1);
  assert.equal(ubuntu1.filter(entry => entry.source === "tmux" && entry.name === "gtm-agent").length, 0);

  assertConsolesBeforeInfra(topology.deployments, UBUNTU1_IP);
  assertConsolesBeforeInfra(topology.deployments, UBUNTU2_IP);
}

async function renderTopology(t: TestContext, mode: "absent" | "offline") {
  const directory = mkdtempSync(join(tmpdir(), "opc-remote-discovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sshConfigPath = join(directory, "ssh_config");
  writeFileSync(sshConfigPath, SSH_CONFIG);
  const hubDbPath = join(directory, "hub.db");
  const hub = new DatabaseSync(hubDbPath);
  hub.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  hub.prepare("INSERT INTO meta (k, v) VALUES ('machines_latest', ?)").run(JSON.stringify({
    ts: 1_764_700_000,
    machines: [
      { id: "mac", label: "本机 Mac", online: true, load: [0.4], ncpu: 8, mem_free_mb: 4096, mem_total_mb: 16384, tmux: [] },
      { id: "ubuntu1", label: "Ubuntu 1", online: false, ncpu: 16, mem_free_mb: 2048, mem_total_mb: 32000, tmux: [] },
      { id: "ubuntu2", label: "Ubuntu 2", online: false, ncpu: 8, mem_free_mb: 1024, mem_total_mb: 16000, tmux: [] },
    ],
  }));
  hub.close();

  const calls: Array<{ alias: string; ip: string }> = [];
  const topology = await buildOperationsTopology([], [], {
    sshConfigPath,
    hubDbPath,
    tailscaleStatus: mode === "absent" ? null : {
      Self: {
        HostName: "dev-mac", DNSName: "dev-mac.tail.ts.net.", OS: "macOS",
        TailscaleIPs: ["100.64.0.10"], Online: true,
      },
      Peer: {
        u1: {
          HostName: "ubuntu1", DNSName: "ubuntu1.tail.ts.net.", OS: "linux",
          TailscaleIPs: [UBUNTU1_IP], Online: false, LastSeen: "2026-12-02T01:00:00Z",
        },
        u2: {
          HostName: "ubuntu2", DNSName: "ubuntu2.tail.ts.net.", OS: "linux",
          TailscaleIPs: [UBUNTU2_IP], Online: false, LastSeen: "2026-12-02T01:00:00Z",
        },
      },
    },
    tailscaleServe: null,
    probeFn: async () => ({ healthy: false, latencyMs: null }),
    remoteProbeFn: async (alias, ip) => {
      calls.push({ alias, ip });
      const script = alias.toLowerCase().includes("ubuntu2") || ip === UBUNTU2_IP ? ubuntu2Script : ubuntu1Script;
      return { ...parseRemoteHostSnapshot(alias, ip, script), reachable: true, hostAlias: alias, ip };
    },
  });

  assert.equal(topology.tailscaleAvailable, mode === "offline");
  assert.equal(Number.isNaN(Date.parse(topology.checkedAt)), false);
  for (const [alias, ip] of [["ubuntu1", UBUNTU1_IP], ["ubuntu2", UBUNTU2_IP]] as const) {
    const found = topology.machines.filter(machine => machine.ip === ip);
    assert.equal(found.length, 1, topology.machines.map(machine => `${machine.id}:${machine.ip}:alias=${machine.sshAlias}:online=${machine.online}`).join(" | "));
    assert.equal(found[0]?.online, true, alias);
    assert.equal(found[0]?.connection, "direct", alias);
    assert.equal(found[0]?.sshAlias, alias);
    const probes = calls.filter(call => call.alias.replace(/[^a-z0-9]/gi, "").toLowerCase() === alias);
    assert.deepEqual(probes, [{ alias, ip }]);
  }
  const ubuntu1 = topology.machines.find(machine => machine.ip === UBUNTU1_IP);
  assert.deepEqual(
    ubuntu1?.serveRoutes.map(route => route.publicUrl).sort(),
    [`https://${TAILNET_HOST}/`, `https://${TAILNET_HOST}:8443/`, `https://${TAILNET_HOST}:8445/`].sort(),
  );
  assert.equal(topology.machines.find(machine => machine.self)?.serveRoutes.some(route => route.publicUrl.includes(TAILNET_HOST)), false);
  assertTopologyServices(topology);
}

test("Tailscale 缺失时 SSH 别名补上 ubuntu1/ubuntu2 地址并挂上远端服务", async t => {
  await renderTopology(t, "absent");
});

test("Tailscale 把 ubuntu1/ubuntu2 标成离线时，SSH 探测仍让它们在线并排在基础设施前面", async t => {
  await renderTopology(t, "offline");
});

const WIN4090_IP = "100.97.225.91";

const win4090WindowsOut = [
  "===DOCKER===",
  "eakb-opensearch\tUp 18 hours (healthy)\t0.0.0.0:9200->9200/tcp, [::]:9200->9200/tcp\teakb-opensearch-ik:2.17.1",
  "eakb-postgres\tUp 18 hours (healthy)\t0.0.0.0:5432->5432/tcp\tpostgres:16-alpine",
  "eakb-redpanda\tUp 18 hours (healthy)\t0.0.0.0:18082->18082/tcp, 0.0.0.0:19092->19092/tcp\tredpandadata/redpanda:v24.2.8",
  "eakb-minio\tUp 18 hours (healthy)\t0.0.0.0:9000-9001->9000-9001/tcp\tbitnamilegacy/minio:2025.7.23",
  "===WIN_PROCS===",
  "0.0.0.0\t22\t5032\tsshd.exe\tC:\\WINDOWS\\System32\\OpenSSH\\sshd.exe",
  "0.0.0.0\t135\t2344\tsvchost.exe\tC:\\WINDOWS\\system32\\svchost.exe -k RPCSS -p",
  "::\t7897\t26528\tverge-mihomo.exe\tverge-mihomo.exe",
  "0.0.0.0\t1234\t22296\tLM Studio.exe\t\"D:\\lm-studio\\LM Studio\\LM Studio.exe\" --run-as-service",
  "0.0.0.0\t6768\t19544\tnode.exe\tnode.exe orcad-server.js --bind 0.0.0.0 --port 6768",
  "0.0.0.0\t47984\t9744\tsunshine.exe\t\"Sunshine.exe\"",
  "0.0.0.0\t47990\t9744\tsunshine.exe\t\"Sunshine.exe\"",
  "0.0.0.0\t49664\t1820\tlsass.exe\t",
  "===TAILSCALE_SERVE===",
  JSON.stringify({
    TCP: { 443: { HTTPS: true } },
    Web: {
      "desktop-3qq696s.taile7bb25.ts.net:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:8765" } },
      },
    },
  }),
  "===END===",
].join("\n");

const win4090WslOut = probeOutput({
  SYSTEMD_USER: [
    "pm2-boot.service     loaded failed failed  Restore GPU mode console and last selected mode after WSL boot",
    "quantlab-api.service loaded active running QuantLab Pro FastAPI Engine on Win4090 (Tailscale-only :8100)",
    "quantlab-mcp.service loaded active running QuantLab Pro Quant MCP Server on Win4090 (Tailscale-only :8101)",
    "quantlab-web.service loaded active running QuantLab Pro Institutional Terminal Web UI on Win4090 (Tailscale-only :3100)",
    "vk-worker.service    loaded active running Vibe Kanban WSL worker (Desktop pointed at Mac Remote/Relay)",
    "@pid\tvk-worker.service\t874",
    "@pid\tquantlab-api.service\t81059",
    "@pid\tquantlab-mcp.service\t81060",
    "@pid\tquantlab-web.service\t81061",
  ].join("\n"),
  SYSTEMD_SYSTEM: [
    "indextts25.service loaded active running Index-TTS speech synthesis",
    "wsl-pro.service    loaded activating auto-restart Bridge to Ubuntu Pro agent on Windows",
    "@pid\tindextts25.service\t45158",
  ].join("\n"),
  PORTS: [
    "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
    `LISTEN 0 2048 ${WIN4090_IP}:8100 0.0.0.0:* users:(("uvicorn",pid=81059,fd=15))`,
    `LISTEN 0 2048 ${WIN4090_IP}:8101 0.0.0.0:* users:(("python",pid=81060,fd=12))`,
    `LISTEN 0 511 ${WIN4090_IP}:3100 0.0.0.0:* users:(("next-server (v1",pid=81061,fd=21))`,
    'LISTEN 0 2048 0.0.0.0:7860 0.0.0.0:* users:(("python",pid=45158,fd=38))',
    'LISTEN 0 2048 0.0.0.0:8002 0.0.0.0:* users:(("python",pid=3559004,fd=29))',
    'LISTEN 0 2048 0.0.0.0:8200 0.0.0.0:* users:(("python",pid=1985625,fd=15))',
    'LISTEN 0 511 0.0.0.0:13001 0.0.0.0:* users:(("node",pid=874,fd=26))',
    'LISTEN 0 128 127.0.0.1:18188 0.0.0.0:* users:(("python",pid=2018965,fd=27))',
  ].join("\n"),
  PROCS: [
    "874\tnode\t/home/shinemo/penglei/hyper-vibekanban/packages/local-web\tnode vite.js --port 13001",
    "45158\tpython\t/home/shinemo/penglei/index-tts-2.5\tpython /home/shinemo/penglei/index-tts-2.5/webui.py --host 0.0.0.0 --port 7860",
    `81059\tuvicorn\t/home/shinemo/stock-research\tuvicorn quant_api.main:app --host ${WIN4090_IP} --port 8100`,
    `81060\tpython\t/home/shinemo/stock-research\tpython -m quant_mcp.server --host ${WIN4090_IP} --port 8101`,
    "81061\tnext-server\t/home/shinemo/stock-research/apps/web\tnext-server",
    "1985625\tpython\t/home/shinemo/penglei/gpu-mode-switcher\tpython -m uvicorn app.main:app --host 0.0.0.0 --port 8200",
    "2018965\tpython\t/home/shinemo/penglei/comfy-ui/ComfyUI\tpython main.py --listen 127.0.0.1 --port 18188",
    "3559004\tpython\t/home/shinemo/penglei/faster-whisper-asr\tpython server.py",
  ].join("\n"),
  TMUX: "dieying-render-18188",
});

test("Win4090 Windows + WSL2 自动回退并合并 Docker、Windows 进程、WSL 服务与 Tailscale Serve", async () => {
  clearRemoteDiscoveryCache();
  const seenCommands: string[] = [];
  const execFn: RemoteExecFn = async (_file, args) => {
    const cmd = args.join(" ");
    seenCommands.push(cmd);
    if (args.includes("powershell")) return { stdout: win4090WindowsOut, stderr: "" };
    if (cmd.includes("wsl.exe")) return { stdout: win4090WslOut, stderr: "" };
    const err = Object.assign(new Error("'export' is not recognized"), { code: 1, stderr: "'export' is not recognized" });
    throw err;
  };
  const snapshot = await probeRemoteHostServices("Win4090", WIN4090_IP, { execFn, bypassCache: true });
  assert.equal(snapshot.reachable, true);
  assert.equal(seenCommands.length, 3);
  assert.equal(snapshot.serveRoutes.length, 1);

  const entries = synthesizeRemoteDeployments(
    { ...linuxMachine("4090", WIN4090_IP), name: "4090（WSL）", sshAlias: "Win4090", os: "windows (WSL)" },
    snapshot,
    new Set(),
  );
  assertUnique(entries);
  assert.equal(entries.some(e => /svchost|sshd|verge-mihomo|lsass|wsl-pro/i.test(e.name)), false);

  assert.equal(only(entries, /Restore GPU mode console/).healthy, false);
  assert.equal(only(entries, /QuantLab Pro Institutional Terminal/).consoleUrl, `http://${WIN4090_IP}:3100`);
  assert.equal(only(entries, /QuantLab Pro FastAPI/).consoleUrl, `http://${WIN4090_IP}:8100`);
  assert.equal(only(entries, /QuantLab Pro Quant MCP/).consoleUrl, `http://${WIN4090_IP}:8101`);
  assert.equal(only(entries, /Vibe Kanban WSL/).consoleUrl, `http://${WIN4090_IP}:13001`);
  assert.equal(only(entries, /Index-TTS/).consoleUrl, `http://${WIN4090_IP}:7860`);
  assert.equal(only(entries, /Sunshine/).consoleUrl, `https://${WIN4090_IP}:47990`);
  assert.equal(only(entries, /LM Studio/).consoleUrl, `http://${WIN4090_IP}:1234`);
  assert.equal(only(entries, /Orca Server/).consoleUrl, `http://${WIN4090_IP}:6768`);
  assert.equal(only(entries, /eakb-minio/).consoleUrl, `http://${WIN4090_IP}:9001`);
  assert.equal(only(entries, /eakb-opensearch/).consoleUrl, `http://${WIN4090_IP}:9200`);
  assert.equal(only(entries, /gpu-mode-switcher/).consoleUrl, `http://${WIN4090_IP}:8200`);
  assert.equal(only(entries, /faster-whisper-asr/).consoleUrl, `http://${WIN4090_IP}:8002`);
  assert.equal(only(entries, /Tailscale Serve :443/).consoleUrl, "https://desktop-3qq696s.taile7bb25.ts.net/");
  assert.equal(only(entries, /ComfyUI/).hasConsole, false);
  assertInfra(only(entries, /eakb-postgres/));
  assertInfra(only(entries, /eakb-redpanda/));
  clearRemoteDiscoveryCache();
});

test("Tailscale 缺失时 hub.db 中的 4090（WSL）模糊匹配到 Win4090 并挂载全部服务", async t => {
  const directory = mkdtempSync(join(tmpdir(), "opc-win4090-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sshConfigPath = join(directory, "ssh_config");
  writeFileSync(sshConfigPath, `${SSH_CONFIG}\nHost Win4090\n  HostName ${WIN4090_IP}\n  User penglei\n`);
  const hubDbPath = join(directory, "hub.db");
  const hub = new DatabaseSync(hubDbPath);
  hub.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  hub.prepare("INSERT INTO meta (k, v) VALUES ('machines_latest', ?)").run(JSON.stringify({
    ts: 1_764_700_000,
    machines: [
      { id: "mac", label: "Mac（本机）", online: true, load: [0.4], ncpu: 8, mem_free_mb: 4096, mem_total_mb: 16384, tmux: [] },
      { id: "4090", label: "4090（WSL）", online: true, ncpu: 32, mem_free_mb: 8192, mem_total_mb: 32768, tmux: ["dieying-render-18188"] },
    ],
  }));
  hub.close();

  const topology = await buildOperationsTopology([], [], {
    sshConfigPath,
    hubDbPath,
    tailscaleStatus: null,
    tailscaleServe: null,
    probeFn: async () => ({ healthy: false, latencyMs: null }),
    remoteProbeFn: async (alias, ip) => {
      assert.equal(alias, "Win4090");
      assert.equal(ip, WIN4090_IP);
      return probeRemoteHostServices(alias, ip, {
        bypassCache: true,
        os: "windows",
        execFn: async (_file, args) => ({
          stdout: args.includes("powershell") ? win4090WindowsOut : win4090WslOut,
          stderr: "",
        }),
      });
    },
  });

  const m4090 = topology.machines.find(m => m.id === "4090");
  assert.ok(m4090);
  assert.equal(m4090.ip, WIN4090_IP);
  assert.equal(m4090.sshAlias, "Win4090");
  assert.equal(m4090.serveRoutes.length, 1);
  const rows = topology.deployments.filter(d => d.machineId === "4090");
  assert.ok(rows.length >= 16, `expected >= 16 services on 4090, got ${rows.length}`);
  assert.equal(rows[0]?.healthy, false);
  clearRemoteDiscoveryCache();
});
