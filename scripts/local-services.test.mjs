import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_THROTTLE_INTERVAL,
  MIN_THROTTLE_INTERVAL,
  assertSafeToOverwritePlist,
  buildLaunchAgentPlist,
  clampThrottleInterval,
  escapeXml,
  getServiceDefinitions,
  isMainModule,
  parseCliArgs,
  runCli,
} from "./local-services.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT_PATH = join(ROOT, "scripts", "local-services.mjs");
const UNCONDITIONAL_KEEP_ALIVE_RE = /<key>KeepAlive<\/key>\s*<true\s*\/>/;
const SUCCESSFUL_EXIT_FALSE_RE =
  /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\s*\/>\s*<\/dict>/;
const KEEP_ALIVE_FALSE_RE = /<key>KeepAlive<\/key>\s*<false\s*\/>/;
const THROTTLE_INTERVAL_RE = /<key>ThrottleInterval<\/key>\s*<integer>(-?\d+)<\/integer>/;

function extractThrottleInterval(xml) {
  const match = xml.match(THROTTLE_INTERVAL_RE);
  assert.ok(match, "plist 应包含 <key>ThrottleInterval</key><integer>...</integer>");
  return Number(match[1]);
}

function snapshotLaunchAgentsDir(dir) {
  if (!existsSync(dir)) return { exists: false, entries: [] };
  const entries = readdirSync(dir)
    .sort()
    .map((name) => {
      const info = statSync(join(dir, name));
      return { name, size: info.size, mtimeMs: info.mtimeMs };
    });
  return { exists: true, entries };
}

test("exports safety constants and guards main entrypoint on import", () => {
  assert.equal(MIN_THROTTLE_INTERVAL, 30);
  assert.equal(DEFAULT_THROTTLE_INTERVAL, 60);
  assert.equal(isMainModule(pathToFileURL(SCRIPT_PATH).href, process.argv[1]), false);
  assert.equal(isMainModule(pathToFileURL(SCRIPT_PATH).href, SCRIPT_PATH), true);
  assert.equal(isMainModule("", SCRIPT_PATH), false);
  assert.equal(isMainModule(pathToFileURL(SCRIPT_PATH).href, ""), false);
});

test("escapeXml escapes all XML 1.0 special characters", () => {
  assert.equal(
    escapeXml(`a & b < c > d "e" 'f'`),
    "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;",
  );
  assert.equal(escapeXml(60), "60");
  assert.equal(escapeXml("/opt/homebrew/bin/node"), "/opt/homebrew/bin/node");
});

test("buildLaunchAgentPlist enforces safe KeepAlive and ThrottleInterval policies", () => {
  const daemonXml = buildLaunchAgentPlist({
    label: "local.ppeng.test.daemon",
    programArguments: ["/opt/homebrew/bin/node", "/workspace/app.mjs"],
    workingDirectory: "/workspace",
    // Even if a caller passes a legacy keepAlive flag, unconditional KeepAlive=true is forbidden.
    keepAlive: true,
    throttleInterval: 10,
    environmentVariables: {
      PATH: "/opt/homebrew/bin:/usr/bin",
      PORT: "8791",
      SKIP_ME: undefined,
      SKIP_NULL: null,
    },
    stdoutPath: "/workspace/logs/daemon.log",
    stderrPath: "/workspace/logs/daemon.error.log",
  });

  assert.doesNotMatch(daemonXml, UNCONDITIONAL_KEEP_ALIVE_RE);
  assert.match(daemonXml, SUCCESSFUL_EXIT_FALSE_RE);
  assert.equal(extractThrottleInterval(daemonXml), 30);
  assert.match(daemonXml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(daemonXml, /<key>WorkingDirectory<\/key>\s*<string>\/workspace<\/string>/);
  assert.match(daemonXml, /<key>PORT<\/key>\s*<string>8791<\/string>/);
  assert.doesNotMatch(daemonXml, /SKIP_ME|SKIP_NULL/);

  const oneshotXml = buildLaunchAgentPlist({
    label: "local.ppeng.test.oneshot",
    programArguments: ["/bin/bash", "/workspace/boot.sh"],
    oneshot: true,
    keepAlive: true,
  });

  assert.doesNotMatch(oneshotXml, UNCONDITIONAL_KEEP_ALIVE_RE);
  assert.doesNotMatch(oneshotXml, SUCCESSFUL_EXIT_FALSE_RE);
  assert.match(oneshotXml, KEEP_ALIVE_FALSE_RE);
  assert.equal(extractThrottleInterval(oneshotXml), 60);
  assert.doesNotMatch(oneshotXml, /<key>WorkingDirectory<\/key>/);
  assert.doesNotMatch(oneshotXml, /<key>EnvironmentVariables<\/key>/);
  assert.doesNotMatch(oneshotXml, /<key>StandardOutPath<\/key>/);
  assert.doesNotMatch(oneshotXml, /<key>StandardErrorPath<\/key>/);

  const manualStartXml = buildLaunchAgentPlist({
    label: "local.ppeng.test.manual",
    programArguments: ["/usr/bin/true"],
    runAtLoad: false,
    throttleInterval: 120,
  });
  assert.match(manualStartXml, /<key>RunAtLoad<\/key>\s*<false\/>/);
  assert.equal(extractThrottleInterval(manualStartXml), 120);

  assert.equal(clampThrottleInterval(undefined), 60);
  assert.equal(clampThrottleInterval(0), 30);
  assert.equal(clampThrottleInterval(-10), 30);
  assert.equal(clampThrottleInterval(29.9), 30);
  assert.equal(clampThrottleInterval(30), 30);
  assert.equal(clampThrottleInterval(95), 95);

  assert.throws(() => buildLaunchAgentPlist({ label: "", programArguments: ["/bin/echo"] }));
  assert.throws(() => buildLaunchAgentPlist({ label: "x", programArguments: [] }));
  assert.throws(() => clampThrottleInterval("not-a-number"));
  assert.throws(() => clampThrottleInterval(""));
});

test("getServiceDefinitions supports chatroom, opc-os, and all profiles with safe policies", () => {
  const opts = {
    root: "/tmp/opc-os-repo",
    nodePath: "/opt/homebrew/bin/node",
    homeDir: "/Users/tester",
    logsDir: "/tmp/opc-os-logs",
    extraEnv: { OPC_TEST_FLAG: "yes" },
  };

  const chatroom = getServiceDefinitions({ ...opts, profile: "chatroom" });
  const defaultProfile = getServiceDefinitions(opts);
  assert.deepEqual(
    chatroom.map((s) => s.label),
    ["local.ppeng.agent-chatroom.server", "local.ppeng.agent-chatroom.web"],
  );
  assert.deepEqual(
    defaultProfile.map((s) => s.label),
    chatroom.map((s) => s.label),
  );

  const opcOs = getServiceDefinitions({ ...opts, profile: "opc-os" });
  assert.deepEqual(
    opcOs.map((s) => s.label),
    ["local.ppeng.opc-os.canonical", "local.ppeng.opc-os.companions"],
  );

  const all = getServiceDefinitions({ ...opts, profile: "all" });
  assert.deepEqual(
    all.map((s) => s.label),
    [
      "local.ppeng.agent-chatroom.server",
      "local.ppeng.agent-chatroom.web",
      "local.ppeng.opc-os.canonical",
      "local.ppeng.opc-os.companions",
    ],
  );

  for (const service of all) {
    const xml = buildLaunchAgentPlist(service);
    assert.doesNotMatch(xml, UNCONDITIONAL_KEEP_ALIVE_RE, `${service.label} 绝不能包含 KeepAlive=true`);
    const throttle = extractThrottleInterval(xml);
    assert.ok(throttle >= MIN_THROTTLE_INTERVAL, `${service.label} ThrottleInterval 必须 >= 30`);
    assert.equal(throttle, DEFAULT_THROTTLE_INTERVAL);
    assert.equal(service.environmentVariables.OPC_TEST_FLAG, "yes");

    if (service.label === "local.ppeng.opc-os.companions") {
      assert.equal(service.oneshot, true);
      assert.match(xml, KEEP_ALIVE_FALSE_RE);
      assert.ok(service.programArguments.includes(join("/tmp/opc-os-repo", "scripts", "opc-companions-boot.sh")));
    } else {
      assert.equal(service.oneshot, false);
      assert.match(xml, SUCCESSFUL_EXIT_FALSE_RE);
    }

    if (service.label === "local.ppeng.opc-os.canonical") {
      assert.equal(service.environmentVariables.ZOOM_SUPERVISED, "1");
      assert.match(xml, /<key>ZOOM_SUPERVISED<\/key>\s*<string>1<\/string>/);
      assert.deepEqual(service.programArguments, [
        "/opt/homebrew/bin/node",
        join("/tmp/opc-os-repo", "scripts", "zoom-local.mjs"),
      ]);
    }
  }

  // Configurable companions boot script path (.sh and direct binary)
  const customShell = getServiceDefinitions({
    ...opts,
    profile: "opc-os",
    companionsScript: "/opt/custom/companions-boot.sh",
  });
  assert.deepEqual(customShell[1].programArguments, ["/bin/bash", "/opt/custom/companions-boot.sh"]);

  const customBin = getServiceDefinitions({
    ...opts,
    profile: "opc-os",
    companionsScript: "/opt/custom/companions-boot",
  });
  assert.deepEqual(customBin[1].programArguments, ["/opt/custom/companions-boot"]);

  assert.throws(() => getServiceDefinitions({ ...opts, profile: "invalid" }), RangeError);
});

test("buildLaunchAgentPlist properly escapes special XML characters and passes plutil -lint on darwin", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), "local-services-plist-lint-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const services = getServiceDefinitions({
    root: "/tmp/opc-os-repo",
    nodePath: "/opt/homebrew/bin/node",
    homeDir: sandbox,
    logsDir: join(sandbox, "logs"),
    profile: "all",
  });

  const specialSpec = {
    label: "local.ppeng.test.xml-escape",
    programArguments: [
      "/opt/homebrew/bin/node",
      `/tmp/dir & "quoted" <tag> 'single'/script.mjs`,
      "--flag=a&b<c>d",
    ],
    workingDirectory: `/tmp/O'Brien & Co <dev>`,
    oneshot: false,
    throttleInterval: 45,
    environmentVariables: {
      PATH: "/opt/homebrew/bin:/usr/bin",
      SPECIAL_VAL: `x&y<z>"q"'s'`,
    },
    stdoutPath: `/tmp/logs/out & "1".log`,
    stderrPath: `/tmp/logs/err <2> 'x'.log`,
  };
  const specialXml = buildLaunchAgentPlist(specialSpec);
  assert.ok(specialXml.includes("&amp;"));
  assert.ok(specialXml.includes("&lt;tag&gt;"));
  assert.ok(specialXml.includes("&quot;quoted&quot;"));
  assert.ok(specialXml.includes("&apos;single&apos;"));
  assert.doesNotMatch(specialXml, UNCONDITIONAL_KEEP_ALIVE_RE);

  const itemsToLint = [
    ...services.map((service) => ({
      filename: `${service.label}.plist`,
      xml: buildLaunchAgentPlist(service),
    })),
    { filename: "special-escape.plist", xml: specialXml },
  ];

  for (const item of itemsToLint) {
    const filePath = join(sandbox, item.filename);
    await writeFile(filePath, item.xml, "utf8");
    if (process.platform === "darwin") {
      const output = execFileSync("plutil", ["-lint", filePath], { encoding: "utf8" });
      assert.match(output, /OK/, `plutil -lint 失败 (${item.filename}): ${output}`);
    }
  }
});

test("parseCliArgs parses all supported flags and validates errors", () => {
  assert.deepEqual(parseCliArgs([]), {
    stop: false,
    dryRun: false,
    renderOnly: false,
    profile: "chatroom",
    throttleInterval: 60,
    help: false,
    outputDir: null,
    companionsScript: null,
  });

  assert.deepEqual(
    parseCliArgs([
      "--dry-run",
      "--profile",
      "opc-os",
      "--throttle",
      "10",
      "--output-dir",
      "/tmp/out",
      "--companions-script=/tmp/boot.sh",
    ]),
    {
      stop: false,
      dryRun: true,
      renderOnly: false,
      profile: "opc-os",
      throttleInterval: 30,
      help: false,
      outputDir: "/tmp/out",
      companionsScript: "/tmp/boot.sh",
    },
  );

  assert.equal(parseCliArgs(["--profile=all", "--throttle=90"]).throttleInterval, 90);
  assert.equal(parseCliArgs(["--profile=all"]).profile, "all");
  assert.equal(parseCliArgs(["--stop"]).stop, true);
  assert.equal(parseCliArgs(["--render-only"]).renderOnly, true);
  assert.equal(parseCliArgs(["--help"]).help, true);
  assert.equal(parseCliArgs(["-h"]).help, true);

  assert.throws(() => parseCliArgs(["--profile", "unknown"]));
  assert.throws(() => parseCliArgs(["--profile"]));
  assert.throws(() => parseCliArgs(["--throttle", "abc"]));
  assert.throws(() => parseCliArgs(["--throttle="]));
  assert.throws(() => parseCliArgs(["--throttle"]));
  assert.throws(() => parseCliArgs(["--unknown-flag"]));
  assert.throws(() => parseCliArgs(["--render-only", "--stop"]));
});

test("runCli --render-only writes plists with overwrite safety and never calls launchctl", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), "local-services-render-only-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const outDir = join(sandbox, "LaunchAgents");
  const logsDir = join(sandbox, "logs");
  const fakeRoot = join(sandbox, "my-repo");
  const logs = [];
  let execCalls = 0;

  const result = await runCli(
    ["--render-only", "--profile", "all", "--throttle", "15", "--output-dir", outDir],
    {
      root: fakeRoot,
      homeDir: sandbox,
      logsDir,
      nodePath: "/opt/homebrew/bin/node",
      log: (msg) => logs.push(msg),
      execFile: () => {
        execCalls++;
        throw new Error("render-only 绝不能调用 execFile / launchctl");
      },
    },
  );

  assert.equal(result.mode, "render-only");
  assert.equal(execCalls, 0);
  assert.equal(result.plists.length, 4);

  for (const item of result.plists) {
    const fileStat = await stat(item.plistPath);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const content = await readFile(item.plistPath, "utf8");
    assert.doesNotMatch(content, UNCONDITIONAL_KEEP_ALIVE_RE);
    assert.equal(extractThrottleInterval(content), 30);
    if (process.platform === "darwin") {
      const lint = execFileSync("plutil", ["-lint", item.plistPath], { encoding: "utf8" });
      assert.match(lint, /OK/);
    }
  }

  // Same-project overwrite succeeds
  await runCli(["--render-only", "--profile", "opc-os", "--output-dir", outDir], {
    root: fakeRoot,
    homeDir: sandbox,
    logsDir,
    nodePath: "/opt/homebrew/bin/node",
    log: () => {},
    execFile: () => {
      execCalls++;
    },
  });
  assert.equal(execCalls, 0);

  // Foreign-project plist must never be overwritten
  const foreignPath = join(outDir, "local.ppeng.opc-os.canonical.plist");
  const foreignContent = "<plist><dict><key>WorkingDirectory</key><string>/other/project</string></dict></plist>\n";
  await writeFile(foreignPath, foreignContent, "utf8");

  assert.throws(() => assertSafeToOverwritePlist(foreignPath, fakeRoot), /已有其他项目的配置，拒绝覆盖/);
  await assert.rejects(
    runCli(["--render-only", "--profile", "opc-os", "--output-dir", outDir], {
      root: fakeRoot,
      homeDir: sandbox,
      logsDir,
      nodePath: "/opt/homebrew/bin/node",
      log: () => {},
      execFile: () => {
        execCalls++;
      },
    }),
    /已有其他项目的配置，拒绝覆盖/,
  );
  assert.equal(await readFile(foreignPath, "utf8"), foreignContent);
  assert.equal(execCalls, 0);
});

test("runCli supports --help, --dry-run --stop, and enforces darwin guard in live mode without calling launchctl", async () => {
  const logs = [];
  let execCalls = 0;
  const neverExec = () => {
    execCalls++;
    throw new Error("不应调用 execFile / launchctl");
  };

  const helpRes = await runCli(["--help"], { log: (msg) => logs.push(msg), execFile: neverExec });
  assert.equal(helpRes.mode, "help");
  assert.match(logs.at(-1), /--dry-run/);
  assert.match(logs.at(-1), /--render-only/);

  const dryStopRes = await runCli(["--dry-run", "--stop", "--profile", "opc-os"], {
    root: "/tmp/opc-os-repo",
    homeDir: "/tmp/fake-home",
    platform: "linux",
    log: (msg) => logs.push(msg),
    execFile: neverExec,
  });
  assert.equal(dryStopRes.mode, "dry-run-stop");
  assert.equal(dryStopRes.services.length, 2);

  await assert.rejects(
    runCli(["--profile", "opc-os"], {
      root: "/tmp/opc-os-repo",
      homeDir: "/tmp/fake-home",
      platform: "linux",
      log: () => {},
      execFile: neverExec,
    }),
    /仅配置当前 Mac/,
  );

  assert.equal(execCalls, 0);
});

test("CLI subprocess --dry-run --profile all exits 0 and does not modify ~/Library/LaunchAgents", () => {
  const launchAgentsDir = join(homedir(), "Library", "LaunchAgents");
  const before = snapshotLaunchAgentsDir(launchAgentsDir);

  const proc = spawnSync(process.execPath, [SCRIPT_PATH, "--dry-run", "--profile", "all"], {
    cwd: ROOT,
    encoding: "utf8",
  });

  const after = snapshotLaunchAgentsDir(launchAgentsDir);

  assert.equal(proc.status, 0, `退出码非 0: stderr=${proc.stderr}`);
  assert.equal(proc.stderr, "");
  assert.match(proc.stdout, /local\.ppeng\.agent-chatroom\.server/);
  assert.match(proc.stdout, /local\.ppeng\.agent-chatroom\.web/);
  assert.match(proc.stdout, /local\.ppeng\.opc-os\.canonical/);
  assert.match(proc.stdout, /local\.ppeng\.opc-os\.companions/);
  assert.match(proc.stdout, /<key>ZOOM_SUPERVISED<\/key>\s*<string>1<\/string>/);
  assert.match(proc.stdout, SUCCESSFUL_EXIT_FALSE_RE);
  assert.match(proc.stdout, KEEP_ALIVE_FALSE_RE);
  assert.match(proc.stdout, /<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/);
  assert.doesNotMatch(proc.stdout, UNCONDITIONAL_KEEP_ALIVE_RE);
  assert.deepEqual(after, before, "~/Library/LaunchAgents 在 --dry-run 下绝不能被修改");
});
