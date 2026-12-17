import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_BACKOFF_CONFIG,
  clearBackoffState,
  formatCircuitOpenMessage,
  isSupervisedEnvironment,
  readBackoffState,
  recordStartupFailure,
  resolveBackoffConfig,
  waitInterruptible,
} from "./lib/startup-backoff.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opc-startup-backoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectedDelay(failures, config) {
  const raw = Math.round(config.baseDelayMs * Math.pow(2, Math.max(0, failures - 1)));
  return Math.min(config.maxDelayMs, raw);
}

test("DEFAULT_BACKOFF_CONFIG matches the launchd contract", () => {
  assert.deepEqual(DEFAULT_BACKOFF_CONFIG, {
    baseDelayMs: 15_000,
    maxDelayMs: 300_000,
    circuitThreshold: 5,
    staleResetMs: 1_800_000,
  });
  assert.throws(() => {
    DEFAULT_BACKOFF_CONFIG.baseDelayMs = 1;
  });
});

test("isSupervisedEnvironment gives explicit switches priority over launchd", () => {
  const launchd = {
    XPC_SERVICE_NAME: "local.ppeng.opc-os.canonical",
    LAUNCHD_JOB_LABEL: "local.ppeng.opc-os.canonical",
  };
  for (const value of ["1", "true", "yes", "TRUE", " Yes "]) {
    assert.equal(isSupervisedEnvironment({ ...launchd, ZOOM_SUPERVISED: value }), true, value);
    assert.equal(isSupervisedEnvironment({ ...launchd, OPC_SUPERVISED: value }), true, value);
  }
  for (const value of ["0", "false", "no", "NO", " False "]) {
    assert.equal(isSupervisedEnvironment({ ...launchd, ZOOM_SUPERVISED: value }), false, value);
    assert.equal(isSupervisedEnvironment({ ...launchd, OPC_SUPERVISED: value }), false, value);
  }
  assert.equal(isSupervisedEnvironment({ ...launchd, ZOOM_SUPERVISED: "0", OPC_SUPERVISED: "1" }), false);
  assert.equal(isSupervisedEnvironment({ ...launchd, ZOOM_SUPERVISED: "1", OPC_SUPERVISED: "0" }), true);
  assert.equal(isSupervisedEnvironment({ ...launchd, ZOOM_SUPERVISED: "maybe", OPC_SUPERVISED: "0" }), false);
  assert.equal(isSupervisedEnvironment({ ZOOM_SUPERVISED: "maybe", OPC_SUPERVISED: "yes" }), true);
  assert.equal(isSupervisedEnvironment(), isSupervisedEnvironment(process.env));
});

test("isSupervisedEnvironment auto-detects macOS launchd jobs", () => {
  assert.equal(isSupervisedEnvironment({}), false);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "" }), false);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "0" }), false);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "  0  " }), false);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "application.com.apple.Terminal" }), false);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "application." }), false);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "local.ppeng.opc-os.canonical" }), true);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "00" }), true);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "0", LAUNCHD_JOB_LABEL: "local.ppeng.opc-os.canonical" }), true);
  assert.equal(isSupervisedEnvironment({ XPC_SERVICE_NAME: "application.foo", LAUNCH_JOB_LABEL: "local.ppeng.opc-os.canonical" }), true);
  assert.equal(isSupervisedEnvironment({ LAUNCH_JOB_LABEL: "   " }), false);
  assert.equal(isSupervisedEnvironment({ LAUNCHD_JOB_LABEL: "" }), false);
  assert.equal(isSupervisedEnvironment({ LAUNCHD_JOB_LABEL: "0" }), true);
  assert.equal(isSupervisedEnvironment({ ZOOM_SUPERVISED: "maybe", XPC_SERVICE_NAME: "gui/501/local.ppeng" }), true);
});

test("resolveBackoffConfig reads finite overrides and keeps safe bounds", () => {
  assert.deepEqual(resolveBackoffConfig({}), DEFAULT_BACKOFF_CONFIG);
  assert.notEqual(resolveBackoffConfig({}), DEFAULT_BACKOFF_CONFIG);

  assert.deepEqual(resolveBackoffConfig({
    ZOOM_BACKOFF_BASE_MS: "20",
    ZOOM_BACKOFF_MAX_MS: "200",
    ZOOM_CIRCUIT_THRESHOLD: "3",
    ZOOM_BACKOFF_STALE_MS: "5000",
  }), {
    baseDelayMs: 20,
    maxDelayMs: 200,
    circuitThreshold: 3,
    staleResetMs: 5000,
  });

  assert.deepEqual(resolveBackoffConfig({
    ZOOM_BACKOFF_BASE_MS: "20",
    ZOOM_BACKOFF_MAX_MS: "0",
    ZOOM_CIRCUIT_THRESHOLD: "nope",
    ZOOM_BACKOFF_STALE_MS: "",
  }), {
    baseDelayMs: 20,
    maxDelayMs: DEFAULT_BACKOFF_CONFIG.maxDelayMs,
    circuitThreshold: DEFAULT_BACKOFF_CONFIG.circuitThreshold,
    staleResetMs: DEFAULT_BACKOFF_CONFIG.staleResetMs,
  });

  const rejected = resolveBackoffConfig({
    ZOOM_BACKOFF_BASE_MS: "-5",
    ZOOM_BACKOFF_MAX_MS: "Infinity",
    ZOOM_CIRCUIT_THRESHOLD: "NaN",
    ZOOM_BACKOFF_STALE_MS: "0",
  });
  assert.deepEqual(rejected, DEFAULT_BACKOFF_CONFIG);

  const clamped = resolveBackoffConfig({
    ZOOM_BACKOFF_BASE_MS: "1e20",
    ZOOM_BACKOFF_MAX_MS: "9000000000000",
    ZOOM_CIRCUIT_THRESHOLD: "3.4",
    ZOOM_BACKOFF_STALE_MS: "4000",
  });
  assert.equal(clamped.baseDelayMs, 2_147_483_647);
  assert.equal(clamped.maxDelayMs, 2_147_483_647);
  assert.equal(clamped.circuitThreshold, 3);
  assert.equal(clamped.staleResetMs, 4000);

  assert.equal(resolveBackoffConfig({ ZOOM_CIRCUIT_THRESHOLD: "0.4" }).circuitThreshold, DEFAULT_BACKOFF_CONFIG.circuitThreshold);
  assert.equal(resolveBackoffConfig({ ZOOM_CIRCUIT_THRESHOLD: "2.6" }).circuitThreshold, 3);
});

test("recordStartupFailure follows the exponential curve and caps at maxDelayMs", (t) => {
  const dir = tempDir(t);
  const stateFile = path.join(dir, "state.json");
  const config = { baseDelayMs: 20, maxDelayMs: 200, circuitThreshold: 20, staleResetMs: 1_000_000 };
  const delays = [];
  let now = 10_000;
  for (let failure = 1; failure <= 6; failure += 1) {
    const result = recordStartupFailure(stateFile, { reason: "db down", now, config, supervised: false });
    delays.push(result.delayMs);
    assert.equal(result.delayMs, expectedDelay(failure, config));
    assert.equal(result.state.consecutiveFailures, failure);
    assert.equal(result.state.circuitOpen, false);
    assert.equal(result.recommendedExitCode, 1);
    assert.equal(result.alreadyOpenWithinCooldown, false);
    assert.equal(result.state.nextRetryAt, now + result.delayMs);
    now += config.maxDelayMs;
  }
  assert.deepEqual(delays, [20, 40, 80, 160, 200, 200]);

  const defaultsFile = path.join(dir, "defaults.json");
  const defaultDelays = [];
  now = 0;
  for (let failure = 1; failure <= 7; failure += 1) {
    const result = recordStartupFailure(defaultsFile, { now, config: DEFAULT_BACKOFF_CONFIG });
    defaultDelays.push(result.delayMs);
    now += DEFAULT_BACKOFF_CONFIG.maxDelayMs;
  }
  assert.deepEqual(defaultDelays, [15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
});

test("recordStartupFailure resets a stale failure streak and circuit", (t) => {
  const stateFile = path.join(tempDir(t), "state.json");
  const config = { baseDelayMs: 20, maxDelayMs: 200, circuitThreshold: 3, staleResetMs: 5_000 };
  const first = recordStartupFailure(stateFile, { reason: "old", now: 1_000, config, supervised: true });
  const second = recordStartupFailure(stateFile, { reason: "old", now: 1_100, config, supervised: true });
  assert.equal(second.state.consecutiveFailures, 2);
  assert.equal(second.state.firstFailureAt, first.state.firstFailureAt);

  const boundary = recordStartupFailure(stateFile, { reason: "boundary", now: 1_100 + config.staleResetMs, config });
  assert.equal(boundary.state.consecutiveFailures, 3);
  assert.equal(boundary.state.circuitOpen, true);

  const resetAt = boundary.state.lastFailureAt + config.staleResetMs + 1;
  const reset = recordStartupFailure(stateFile, { reason: "fresh", now: resetAt, config, supervised: true });
  assert.equal(reset.state.consecutiveFailures, 1);
  assert.equal(reset.state.circuitOpen, false);
  assert.equal(reset.justOpenedCircuit, false);
  assert.equal(reset.state.openedAt, null);
  assert.equal(reset.state.firstFailureAt, resetAt);
  assert.equal(reset.state.lastReason, "fresh");
  assert.equal(reset.recommendedExitCode, 1);
  assert.equal(reset.delayMs, 20);
});

test("circuit breaker sets recommendedExitCode from supervision", (t) => {
  const dir = tempDir(t);
  const config = { baseDelayMs: 20, maxDelayMs: 200, circuitThreshold: 3, staleResetMs: 100_000 };

  const supervisedFile = path.join(dir, "supervised.json");
  let now = 50_000;
  const open = [];
  for (let i = 0; i < 3; i += 1) {
    open.push(recordStartupFailure(supervisedFile, { reason: "pg", now, config, supervised: true }));
    now += 10;
  }
  assert.equal(open[0].state.circuitOpen, false);
  assert.equal(open[0].recommendedExitCode, 1);
  assert.equal(open[1].recommendedExitCode, 1);
  assert.equal(open[2].state.circuitOpen, true);
  assert.equal(open[2].justOpenedCircuit, true);
  assert.equal(open[2].alreadyOpenWithinCooldown, false);
  assert.equal(open[2].recommendedExitCode, 0);
  assert.equal(open[2].state.openedAt, open[2].state.lastFailureAt);
  assert.equal(open[2].delayMs, 80);

  const later = recordStartupFailure(supervisedFile, { reason: "pg again", now: now + 500, config, supervised: true });
  assert.equal(later.justOpenedCircuit, false);
  assert.equal(later.state.circuitOpen, true);
  assert.equal(later.state.openedAt, open[2].state.openedAt);
  assert.equal(later.recommendedExitCode, 0);
  assert.equal(later.state.consecutiveFailures, 4);
  assert.equal(later.state.firstFailureAt, open[0].state.firstFailureAt);

  const legacyFile = path.join(dir, "legacy.json");
  now = 80_000;
  let legacyOpen;
  for (let i = 0; i < 3; i += 1) {
    legacyOpen = recordStartupFailure(legacyFile, { reason: "pg", now, config, supervised: false });
    now += 10;
  }
  assert.equal(legacyOpen.state.circuitOpen, true);
  assert.equal(legacyOpen.justOpenedCircuit, true);
  assert.equal(legacyOpen.recommendedExitCode, 1);
});

test("legacy KeepAlive=true throttles while the circuit stays inside maxDelayMs", (t) => {
  const stateFile = path.join(tempDir(t), "state.json");
  const config = { baseDelayMs: 20, maxDelayMs: 200, circuitThreshold: 3, staleResetMs: 100_000 };
  let now = 1_000;
  for (let i = 0; i < 3; i += 1) {
    recordStartupFailure(stateFile, { reason: "loop", now, config, supervised: false });
    now += 10;
  }
  const openedAt = now - 10;
  const elapsed = 80;
  const throttled = recordStartupFailure(stateFile, {
    reason: "still down",
    now: openedAt + elapsed,
    config,
    supervised: false,
  });
  assert.equal(throttled.state.circuitOpen, true);
  assert.equal(throttled.justOpenedCircuit, false);
  assert.equal(throttled.alreadyOpenWithinCooldown, true);
  assert.equal(throttled.cooldownRemainingMs, config.maxDelayMs - elapsed);
  assert.equal(throttled.recommendedExitCode, 1);
  assert.equal(throttled.state.nextRetryAt, openedAt + elapsed + throttled.cooldownRemainingMs);
  assert.equal(throttled.delayMs, expectedDelay(4, config));

  const released = recordStartupFailure(stateFile, {
    reason: "window elapsed",
    now: throttled.state.lastFailureAt + config.maxDelayMs,
    config,
    supervised: false,
  });
  assert.equal(released.alreadyOpenWithinCooldown, false);
  assert.equal(released.cooldownRemainingMs, 0);
  assert.equal(released.state.circuitOpen, true);
  assert.equal(released.recommendedExitCode, 1);
  assert.equal(released.state.nextRetryAt, released.state.lastFailureAt + released.delayMs);
});

test("state IO tolerates a missing file, corrupt JSON, and clear", (t) => {
  const dir = tempDir(t);
  const stateFile = path.join(dir, "nested", "startup-backoff.json");
  assert.equal(readBackoffState(stateFile), null);
  assert.equal(readBackoffState(""), null);
  assert.equal(clearBackoffState(stateFile), false);
  assert.equal(clearBackoffState(""), false);

  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, "{not json");
  assert.equal(readBackoffState(stateFile), null);
  fs.writeFileSync(stateFile, "[]\n");
  assert.equal(readBackoffState(stateFile), null);
  fs.writeFileSync(stateFile, "null");
  assert.equal(readBackoffState(stateFile), null);

  const recorded = recordStartupFailure(stateFile, {
    reason: "recovered",
    now: 42,
    config: { baseDelayMs: 20, maxDelayMs: 200, circuitThreshold: 3, staleResetMs: 9_000 },
    supervised: false,
  });
  assert.equal(recorded.state.consecutiveFailures, 1);
  assert.equal(recorded.state.version, 1);
  assert.deepEqual(readBackoffState(stateFile), recorded.state);
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(path.dirname(stateFile)).some((name) => name.endsWith(".tmp")), false);
  assert.match(fs.readFileSync(stateFile, "utf8"), /"version": 1/);

  assert.equal(clearBackoffState(stateFile), true);
  assert.equal(readBackoffState(stateFile), null);
  assert.equal(clearBackoffState(stateFile), false);

  const directory = path.join(dir, "not-a-file");
  fs.mkdirSync(directory);
  assert.equal(readBackoffState(directory), null);
});

test("waitInterruptible completes normally and stops on AbortSignal", async () => {
  assert.deepEqual(await waitInterruptible(0), { completed: true, aborted: false });
  assert.deepEqual(await waitInterruptible(-5), { completed: true, aborted: false });
  const preaborted = new AbortController();
  preaborted.abort();
  assert.deepEqual(await waitInterruptible(0, preaborted.signal), { completed: true, aborted: false });
  assert.deepEqual(await waitInterruptible(Number.NaN), { completed: true, aborted: false });

  const started = Date.now();
  const completed = await waitInterruptible(40);
  assert.deepEqual(completed, { completed: true, aborted: false });
  assert.ok(Date.now() - started >= 30);

  const early = new AbortController();
  early.abort();
  const earlyStarted = Date.now();
  assert.deepEqual(await waitInterruptible(5_000, early.signal), { completed: false, aborted: true });
  assert.ok(Date.now() - earlyStarted < 500);

  const controller = new AbortController();
  const pendingStarted = Date.now();
  const pending = waitInterruptible(5_000, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { completed: false, aborted: true });
  assert.ok(Date.now() - pendingStarted < 1_000);
});

test("formatCircuitOpenMessage prints the Chinese recovery commands", () => {
  const text = formatCircuitOpenMessage({
    state: { consecutiveFailures: 5, lastReason: "postgres down", circuitOpen: true },
    threshold: 5,
  });
  assert.match(text, /熔断/);
  assert.match(text, /连续失败 5 次/);
  assert.match(text, /阈值 5/);
  assert.match(text, /postgres down/);
  assert.match(text, /启动 OrbStack/);
  assert.match(text, /docker start opc-postgres/);
  assert.match(text, /launchctl kickstart -k gui\/\$\(id -u\)\/local\.ppeng\.opc-os\.canonical/);
  assert.match(text, /npm run opc:start/);

  const custom = formatCircuitOpenMessage({
    state: { consecutiveFailures: 3, lastReason: "" },
    threshold: 3,
    serviceLabel: "local.example.opc",
  });
  assert.match(custom, /未记录/);
  assert.match(custom, /launchctl kickstart -k gui\/\$\(id -u\)\/local\.example\.opc/);
});

test("backward clock skew clamps cooldownRemainingMs to maxDelayMs", (t) => {
  const stateFile = path.join(tempDir(t), "clock-skew.json");
  const config = { baseDelayMs: 50, maxDelayMs: 200, circuitThreshold: 2, staleResetMs: 10_000 };
  recordStartupFailure(stateFile, { reason: "f1", now: 10_000, config, supervised: true });
  recordStartupFailure(stateFile, { reason: "f2", now: 10_050, config, supervised: true });
  // Simulate backward clock jump (now < prev.lastFailureAt)
  const skewed = recordStartupFailure(stateFile, { reason: "f3", now: 5_000, config, supervised: true });
  assert.equal(skewed.alreadyOpenWithinCooldown, true);
  assert.equal(skewed.cooldownRemainingMs, 200);
});
