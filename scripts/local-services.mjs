import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const MIN_THROTTLE_INTERVAL = 30;
export const DEFAULT_THROTTLE_INTERVAL = 60;
export const VALID_PROFILES = Object.freeze(["chatroom", "opc-os", "all"]);

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
const SYSTEM_PATH_SEGMENTS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

/**
 * Check whether the given module URL is the current Node.js entrypoint.
 * Handles macOS /var -> /private/var symlinks cleanly.
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!metaUrl || !argv1) return false;
  try {
    const modulePath = resolve(fileURLToPath(metaUrl));
    const entryPath = resolve(argv1);
    if (modulePath === entryPath) return true;
    try {
      return realpathSync(modulePath) === realpathSync(entryPath);
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

/**
 * Escape text for safe inclusion inside XML 1.0 text nodes / plist strings.
 */
export function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Normalize and clamp launchd ThrottleInterval so it can never fall below
 * MIN_THROTTLE_INTERVAL (30s). Defaults to DEFAULT_THROTTLE_INTERVAL (60s).
 */
export function clampThrottleInterval(value) {
  if (value === undefined || value === null) {
    return DEFAULT_THROTTLE_INTERVAL;
  }
  const numeric = typeof value === "number" ? value : Number(String(value).trim());
  if (typeof value === "string" && value.trim() === "") {
    throw new RangeError("throttleInterval 必须是有效数字");
  }
  if (!Number.isFinite(numeric)) {
    throw new RangeError(`无效的 throttleInterval: ${value}`);
  }
  return Math.max(MIN_THROTTLE_INTERVAL, Math.floor(numeric));
}

function buildDefaultPath(nodePath, homeDir) {
  const segments = [
    nodePath ? dirname(nodePath) : null,
    homeDir ? join(homeDir, ".local", "bin") : null,
    ...SYSTEM_PATH_SEGMENTS,
  ].filter(Boolean);
  return [...new Set(segments)].join(":");
}

function sanitizeEnvMap(env) {
  if (!env || typeof env !== "object") return {};
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key || value === undefined || value === null) continue;
    clean[key] = String(value);
  }
  return clean;
}

/**
 * Build a properly indented macOS LaunchAgent XML plist string with enforced
 * crash-loop safety invariants:
 * - Permanent daemon (`oneshot: false`): KeepAlive = { SuccessfulExit: false }
 *   (NEVER unconditional KeepAlive = true, so exit 0 / circuit-breaker exit 0
 *   will not trigger an infinite launchd restart loop).
 * - Oneshot boot loader (`oneshot: true`): KeepAlive = false.
 * - ThrottleInterval is always clamped to >= 30s (default 60s).
 */
export function buildLaunchAgentPlist(spec) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("buildLaunchAgentPlist 需要传入配置对象");
  }
  const label = typeof spec.label === "string" ? spec.label.trim() : "";
  if (!label) {
    throw new TypeError("LaunchAgent plist 缺少非空 label");
  }
  if (!Array.isArray(spec.programArguments) || spec.programArguments.length === 0) {
    throw new TypeError(`LaunchAgent ${label} 缺少非空 programArguments`);
  }

  const programArguments = spec.programArguments.map((arg) => String(arg));
  const runAtLoad = spec.runAtLoad !== false;
  const oneshot = Boolean(spec.oneshot);
  const throttleInterval = clampThrottleInterval(spec.throttleInterval);
  const envVars = sanitizeEnvMap(spec.environmentVariables);
  const envEntries = Object.entries(envVars);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "  <dict>",
    "    <key>Label</key>",
    `    <string>${escapeXml(label)}</string>`,
    "    <key>ProgramArguments</key>",
    "    <array>",
    ...programArguments.map((arg) => `      <string>${escapeXml(arg)}</string>`),
    "    </array>",
  ];

  if (spec.workingDirectory !== undefined && spec.workingDirectory !== null && String(spec.workingDirectory) !== "") {
    lines.push("    <key>WorkingDirectory</key>");
    lines.push(`    <string>${escapeXml(spec.workingDirectory)}</string>`);
  }

  lines.push("    <key>RunAtLoad</key>");
  lines.push(runAtLoad ? "    <true/>" : "    <false/>");

  // Safety policy invariant: never emit unconditional <key>KeepAlive</key><true/>.
  lines.push("    <key>KeepAlive</key>");
  if (oneshot) {
    lines.push("    <false/>");
  } else {
    lines.push("    <dict>");
    lines.push("      <key>SuccessfulExit</key>");
    lines.push("      <false/>");
    lines.push("    </dict>");
  }

  lines.push("    <key>ThrottleInterval</key>");
  lines.push(`    <integer>${throttleInterval}</integer>`);

  if (envEntries.length > 0) {
    lines.push("    <key>EnvironmentVariables</key>");
    lines.push("    <dict>");
    for (const [key, value] of envEntries) {
      lines.push(`      <key>${escapeXml(key)}</key>`);
      lines.push(`      <string>${escapeXml(value)}</string>`);
    }
    lines.push("    </dict>");
  }

  if (spec.stdoutPath !== undefined && spec.stdoutPath !== null && String(spec.stdoutPath) !== "") {
    lines.push("    <key>StandardOutPath</key>");
    lines.push(`    <string>${escapeXml(spec.stdoutPath)}</string>`);
  }

  if (spec.stderrPath !== undefined && spec.stderrPath !== null && String(spec.stderrPath) !== "") {
    lines.push("    <key>StandardErrorPath</key>");
    lines.push(`    <string>${escapeXml(spec.stderrPath)}</string>`);
  }

  lines.push("  </dict>");
  lines.push("</plist>");
  return `${lines.join("\n")}\n`;
}

/**
 * Return LaunchAgent service definitions for the requested profile.
 *
 * Profiles:
 * - 'chatroom' (legacy default): agent-chatroom server + web
 * - 'opc-os': opc-os canonical daemon + opc-os companions oneshot loader
 * - 'all': all 4 services
 */
export function getServiceDefinitions({
  root = DEFAULT_ROOT,
  nodePath = process.execPath,
  homeDir = homedir(),
  logsDir,
  profile = "chatroom",
  extraEnv = {},
  throttleInterval = DEFAULT_THROTTLE_INTERVAL,
  companionsScript,
  companionsBootScript,
  launchAgentsDir,
} = {}) {
  if (!VALID_PROFILES.includes(profile)) {
    throw new RangeError(
      `不支持的 profile: ${profile}（可选值: ${VALID_PROFILES.join(", ")}）`,
    );
  }

  const resolvedRoot = resolve(root);
  const resolvedLogsDir = logsDir ? resolve(logsDir) : join(resolvedRoot, "data", "service-logs");
  const resolvedLaunchAgentsDir = launchAgentsDir
    ? resolve(launchAgentsDir)
    : join(homeDir, "Library", "LaunchAgents");
  const safeThrottle = clampThrottleInterval(throttleInterval);
  const defaultPath = buildDefaultPath(nodePath, homeDir);
  const cleanExtraEnv = sanitizeEnvMap(extraEnv);

  const customCompanions = companionsScript ?? companionsBootScript;
  const resolvedCompanionsScript = customCompanions
    ? resolve(resolvedRoot, customCompanions)
    : join(resolvedRoot, "scripts", "opc-companions-boot.sh");
  const companionsProgramArgs = resolvedCompanionsScript.endsWith(".sh")
    ? ["/bin/bash", resolvedCompanionsScript]
    : [resolvedCompanionsScript];

  const chatroomServices = [
    {
      name: "server",
      profile: "chatroom",
      label: "local.ppeng.agent-chatroom.server",
      plistPath: join(resolvedLaunchAgentsDir, "local.ppeng.agent-chatroom.server.plist"),
      programArguments: [
        nodePath,
        join(resolvedRoot, "node_modules", "tsx", "dist", "cli.mjs"),
        "src/server/index.ts",
      ],
      workingDirectory: resolvedRoot,
      runAtLoad: true,
      oneshot: false,
      throttleInterval: safeThrottle,
      environmentVariables: {
        PATH: defaultPath,
        PORT: "8791",
        ...cleanExtraEnv,
      },
      stdoutPath: join(resolvedLogsDir, "server.log"),
      stderrPath: join(resolvedLogsDir, "server.error.log"),
    },
    {
      name: "web",
      profile: "chatroom",
      label: "local.ppeng.agent-chatroom.web",
      plistPath: join(resolvedLaunchAgentsDir, "local.ppeng.agent-chatroom.web.plist"),
      programArguments: [
        nodePath,
        join(resolvedRoot, "node_modules", "vite", "bin", "vite.js"),
        "preview",
        "--host",
        "127.0.0.1",
        "--port",
        "5173",
        "--strictPort",
      ],
      workingDirectory: resolvedRoot,
      runAtLoad: true,
      oneshot: false,
      throttleInterval: safeThrottle,
      environmentVariables: {
        PATH: defaultPath,
        PORT: "8791",
        ...cleanExtraEnv,
      },
      stdoutPath: join(resolvedLogsDir, "web.log"),
      stderrPath: join(resolvedLogsDir, "web.error.log"),
    },
  ];

  const opcOsServices = [
    {
      name: "opc-os-canonical",
      profile: "opc-os",
      label: "local.ppeng.opc-os.canonical",
      plistPath: join(resolvedLaunchAgentsDir, "local.ppeng.opc-os.canonical.plist"),
      programArguments: [nodePath, join(resolvedRoot, "scripts", "zoom-local.mjs")],
      workingDirectory: resolvedRoot,
      runAtLoad: true,
      oneshot: false,
      throttleInterval: safeThrottle,
      environmentVariables: {
        PATH: defaultPath,
        ...cleanExtraEnv,
        ZOOM_SUPERVISED: "1",
      },
      stdoutPath: join(resolvedLogsDir, "opc-os-canonical.log"),
      stderrPath: join(resolvedLogsDir, "opc-os-canonical.error.log"),
    },
    {
      name: "opc-os-companions",
      profile: "opc-os",
      label: "local.ppeng.opc-os.companions",
      plistPath: join(resolvedLaunchAgentsDir, "local.ppeng.opc-os.companions.plist"),
      programArguments: companionsProgramArgs,
      workingDirectory: resolvedRoot,
      runAtLoad: true,
      oneshot: true,
      throttleInterval: safeThrottle,
      environmentVariables: {
        PATH: defaultPath,
        ...cleanExtraEnv,
      },
      stdoutPath: join(resolvedLogsDir, "opc-os-companions.log"),
      stderrPath: join(resolvedLogsDir, "opc-os-companions.error.log"),
    },
  ];

  if (profile === "chatroom") return chatroomServices;
  if (profile === "opc-os") return opcOsServices;
  return [...chatroomServices, ...opcOsServices];
}

/**
 * Parse CLI arguments for scripts/local-services.mjs.
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const result = {
    stop: false,
    dryRun: false,
    renderOnly: false,
    profile: "chatroom",
    throttleInterval: DEFAULT_THROTTLE_INTERVAL,
    help: false,
    outputDir: null,
    companionsScript: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--stop") {
      result.stop = true;
      continue;
    }
    if (arg === "--dry-run") {
      result.dryRun = true;
      continue;
    }
    if (arg === "--render-only") {
      result.renderOnly = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      result.help = true;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const value = arg === "--profile" ? argv[++i] : arg.slice("--profile=".length);
      if (!value || !VALID_PROFILES.includes(value)) {
        throw new Error(
          `无效的 --profile 值: ${value ?? "(空)"}（可选: ${VALID_PROFILES.join(" | ")}）`,
        );
      }
      result.profile = value;
      continue;
    }
    if (arg === "--throttle" || arg.startsWith("--throttle=")) {
      const raw = arg === "--throttle" ? argv[++i] : arg.slice("--throttle=".length);
      if (raw === undefined || raw.trim() === "") {
        throw new Error("--throttle 需要指定秒数（最小 30，默认 60）");
      }
      const parsed = Number(raw.trim());
      if (!Number.isFinite(parsed)) {
        throw new Error(`无效的 --throttle 秒数: ${raw}`);
      }
      result.throttleInterval = clampThrottleInterval(parsed);
      continue;
    }
    if (arg === "--output-dir" || arg.startsWith("--output-dir=")) {
      const value = arg === "--output-dir" ? argv[++i] : arg.slice("--output-dir=".length);
      if (!value || !value.trim()) {
        throw new Error("--output-dir 需要指定目录路径");
      }
      result.outputDir = value;
      continue;
    }
    if (arg === "--companions-script" || arg.startsWith("--companions-script=")) {
      const value =
        arg === "--companions-script" ? argv[++i] : arg.slice("--companions-script=".length);
      if (!value || !value.trim()) {
        throw new Error("--companions-script 需要指定脚本路径");
      }
      result.companionsScript = value;
      continue;
    }
    throw new Error(`未知参数: ${arg}（使用 --help 查看用法）`);
  }

  if (result.renderOnly && result.stop) {
    throw new Error("--render-only 不能与 --stop 同时使用");
  }

  return result;
}

export function formatUsage() {
  return [
    "用法: node scripts/local-services.mjs [选项]",
    "",
    "选项:",
    "  --profile <chatroom|opc-os|all>  选择服务组（默认: chatroom）",
    "  --throttle <seconds>             LaunchAgent ThrottleInterval 秒数（强制 >= 30，默认 60）",
    "  --dry-run                        仅打印将生成的 plist，不写盘、不调用 launchctl",
    "  --render-only                    仅写入 plist 静态配置，不调用 launchctl bootstrap",
    "  --stop                           停用并卸载所选 profile 的 LaunchAgent 服务",
    "  --output-dir <dir>               自定义 plist 写入目录（默认 ~/Library/LaunchAgents）",
    "  --companions-script <path>       自定义 opc-os.companions 启动脚本路径",
    "  -h, --help                       显示帮助信息",
  ].join("\n");
}

/**
 * Prevent accidentally overwriting a LaunchAgent plist managed by another
 * repository or project.
 */
export function assertSafeToOverwritePlist(plistPath, root) {
  if (!existsSync(plistPath)) return;
  const existing = readFileSync(plistPath, "utf8");
  const resolvedRoot = resolve(root);
  if (!existing.includes(escapeXml(resolvedRoot)) && !existing.includes(resolvedRoot)) {
    throw new Error(`已有其他项目的配置，拒绝覆盖 ${plistPath}`);
  }
}

/**
 * Execute the CLI workflow. All side-effect dependencies can be injected for
 * safe unit testing without touching the host's launchd or LaunchAgents.
 */
export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const args = parseCliArgs(argv);
  const log = deps.log ?? ((msg) => console.log(msg));

  if (args.help) {
    log(formatUsage());
    return { mode: "help", args, services: [], plists: [] };
  }

  const root = resolve(deps.root ?? DEFAULT_ROOT);
  const nodePath = deps.nodePath ?? process.execPath;
  const homeDir = deps.homeDir ?? homedir();
  const logsDir = deps.logsDir ? resolve(deps.logsDir) : join(root, "data", "service-logs");
  const launchAgentsDir = args.outputDir
    ? resolve(args.outputDir)
    : deps.launchAgentsDir
      ? resolve(deps.launchAgentsDir)
      : join(homeDir, "Library", "LaunchAgents");

  const services = getServiceDefinitions({
    root,
    nodePath,
    homeDir,
    logsDir,
    profile: args.profile,
    extraEnv: deps.extraEnv ?? {},
    throttleInterval: args.throttleInterval,
    companionsScript: args.companionsScript ?? deps.companionsScript,
    launchAgentsDir,
  });

  if (args.dryRun) {
    if (args.stop) {
      for (const service of services) {
        log(`[dry-run] 将停用 ${service.label} (${service.plistPath})`);
      }
      return { mode: "dry-run-stop", args, services, plists: [] };
    }
    const plists = services.map((service) => {
      const xml = buildLaunchAgentPlist(service);
      log(`# ${service.label} -> ${service.plistPath}\n${xml}`);
      return { label: service.label, plistPath: service.plistPath, xml };
    });
    return { mode: "dry-run", args, services, plists };
  }

  if (args.renderOnly) {
    mkdirSync(launchAgentsDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    const plists = [];
    for (const service of services) {
      assertSafeToOverwritePlist(service.plistPath, root);
      const xml = buildLaunchAgentPlist(service);
      writeFileSync(service.plistPath, xml, { mode: 0o600 });
      log(`已写入 ${service.label} -> ${service.plistPath}（render-only，未加载到 launchd）`);
      plists.push({ label: service.label, plistPath: service.plistPath, xml });
    }
    return { mode: "render-only", args, services, plists };
  }

  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error("本脚本仅配置当前 Mac 的 launchd 服务");
  }

  const execFile = deps.execFile ?? execFileSync;
  const uid = deps.getuid ? deps.getuid() : process.getuid();
  const domain = `gui/${uid}`;

  if (args.stop) {
    for (const service of services) {
      try {
        execFile("launchctl", ["bootout", `${domain}/${service.label}`], { stdio: "pipe" });
      } catch {
        // Service may not be currently loaded.
      }
      execFile("launchctl", ["disable", `${domain}/${service.label}`]);
      log(`已停用 ${service.label}`);
    }
    return { mode: "stop", args, services, plists: [] };
  }

  mkdirSync(launchAgentsDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const plists = [];
  for (const service of services) {
    assertSafeToOverwritePlist(service.plistPath, root);
    const xml = buildLaunchAgentPlist(service);
    try {
      execFile("launchctl", ["bootout", `${domain}/${service.label}`], { stdio: "pipe" });
    } catch {
      // Service may not be currently loaded.
    }
    writeFileSync(service.plistPath, xml, { mode: 0o600 });
    execFile("launchctl", ["enable", `${domain}/${service.label}`]);
    // bootout may return before launchd has finished removing the old job.
    for (let attempt = 0; ; attempt++) {
      try {
        execFile("launchctl", ["bootstrap", domain, service.plistPath], { stdio: "pipe" });
        break;
      } catch (error) {
        if (attempt >= 19) throw error;
        await (deps.sleep ?? delay)(250);
      }
    }
    const policySummary = service.oneshot
      ? `登录时一次性执行、不自动重启，ThrottleInterval=${service.throttleInterval}s`
      : `登录启动、异常退出后退避重启，ThrottleInterval=${service.throttleInterval}s`;
    log(`已启动 ${service.label}（${policySummary}），日志 ${service.stdoutPath}`);
    plists.push({ label: service.label, plistPath: service.plistPath, xml });
  }

  return { mode: "bootstrap", args, services, plists };
}

if (isMainModule(import.meta.url)) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
