/**
 * LaunchAgent / supervised startup backoff & circuit breaker.
 *
 * Exports:
 * - DEFAULT_BACKOFF_CONFIG: { baseDelayMs, maxDelayMs, circuitThreshold, staleResetMs }
 * - isSupervisedEnvironment(env): boolean
 * - resolveBackoffConfig(env): { baseDelayMs, maxDelayMs, circuitThreshold, staleResetMs }
 * - readBackoffState(stateFile): object | null
 * - clearBackoffState(stateFile): boolean
 * - recordStartupFailure(stateFile, { reason, now, config, supervised }): {
 *     state: {
 *       version: 1,
 *       consecutiveFailures: number,
 *       firstFailureAt: number,
 *       lastFailureAt: number,
 *       lastReason: string,
 *       circuitOpen: boolean,
 *       openedAt: number | null,
 *       nextRetryAt: number | null,
 *     },
 *     delayMs: number,
 *     justOpenedCircuit: boolean,
 *     alreadyOpenWithinCooldown: boolean,
 *     cooldownRemainingMs: number,
 *     recommendedExitCode: number,
 *   }
 * - waitInterruptible(ms, signal?): Promise<{ completed: boolean, aborted: boolean }>
 * - formatCircuitOpenMessage({ state, threshold, serviceLabel }): string
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TRUE_FLAGS = new Set(["1", "true", "yes"]);
const FALSE_FLAGS = new Set(["0", "false", "no"]);
const DEFAULT_SERVICE_LABEL = "local.ppeng.opc-os.canonical";

/** Inclusive safety clamps. Small test values (base=20, max=200, threshold=3) stay intact. */
const LIMITS = {
  baseDelayMs: { min: 1, max: 2_147_483_647 },
  maxDelayMs: { min: 1, max: 2_147_483_647 },
  circuitThreshold: { min: 1, max: 1_000_000 },
  staleResetMs: { min: 1, max: 2_147_483_647 },
};

export const DEFAULT_BACKOFF_CONFIG = Object.freeze({
  baseDelayMs: 15_000,
  maxDelayMs: 300_000,
  circuitThreshold: 5,
  staleResetMs: 1_800_000,
});

function explicitSupervision(value) {
  if (value == null) return undefined;
  const text = String(value).trim().toLowerCase();
  if (!text) return undefined;
  if (TRUE_FLAGS.has(text)) return true;
  if (FALSE_FLAGS.has(text)) return false;
  return undefined;
}

function isLaunchdXpc(value) {
  if (value == null) return false;
  const text = String(value).trim();
  return text !== "" && text !== "0" && !text.startsWith("application.");
}

function hasJobLabel(env) {
  return [env.LAUNCHD_JOB_LABEL, env.LAUNCH_JOB_LABEL].some((value) => {
    if (value == null) return false;
    return String(value).trim() !== "";
  });
}

export function isSupervisedEnvironment(env = process.env) {
  const source = env ?? {};
  const explicit = [source.ZOOM_SUPERVISED, source.OPC_SUPERVISED]
    .map((value) => explicitSupervision(value))
    .find((value) => value !== undefined);
  if (explicit !== undefined) return explicit;
  return isLaunchdXpc(source.XPC_SERVICE_NAME) || hasJobLabel(source);
}

function readBounded(raw, fallback, bounds, integer) {
  if (raw == null) return fallback;
  if (typeof raw === "string" && raw.trim() === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value) || value <= 0) return fallback;
  const next = integer ? Math.round(value) : value;
  if (!Number.isFinite(next) || next <= 0) return fallback;
  return Math.min(bounds.max, Math.max(bounds.min, next));
}

export function resolveBackoffConfig(env = process.env) {
  const source = env ?? {};
  return {
    baseDelayMs: readBounded(source.ZOOM_BACKOFF_BASE_MS, DEFAULT_BACKOFF_CONFIG.baseDelayMs, LIMITS.baseDelayMs, false),
    maxDelayMs: readBounded(source.ZOOM_BACKOFF_MAX_MS, DEFAULT_BACKOFF_CONFIG.maxDelayMs, LIMITS.maxDelayMs, false),
    circuitThreshold: readBounded(
      source.ZOOM_CIRCUIT_THRESHOLD,
      DEFAULT_BACKOFF_CONFIG.circuitThreshold,
      LIMITS.circuitThreshold,
      true,
    ),
    staleResetMs: readBounded(source.ZOOM_BACKOFF_STALE_MS, DEFAULT_BACKOFF_CONFIG.staleResetMs, LIMITS.staleResetMs, false),
  };
}

function normalizeConfig(config) {
  const source = config && typeof config === "object" ? config : {};
  return {
    baseDelayMs: readBounded(source.baseDelayMs, DEFAULT_BACKOFF_CONFIG.baseDelayMs, LIMITS.baseDelayMs, false),
    maxDelayMs: readBounded(source.maxDelayMs, DEFAULT_BACKOFF_CONFIG.maxDelayMs, LIMITS.maxDelayMs, false),
    circuitThreshold: readBounded(
      source.circuitThreshold,
      DEFAULT_BACKOFF_CONFIG.circuitThreshold,
      LIMITS.circuitThreshold,
      true,
    ),
    staleResetMs: readBounded(source.staleResetMs, DEFAULT_BACKOFF_CONFIG.staleResetMs, LIMITS.staleResetMs, false),
  };
}

export function readBackoffState(stateFile) {
  if (!stateFile) return null;
  try {
    let text = readFileSync(stateFile, "utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearBackoffState(stateFile) {
  if (!stateFile) return false;
  try {
    unlinkSync(stateFile);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
}

function writeStateAtomic(stateFile, state) {
  const dir = path.dirname(stateFile);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(stateFile)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  try {
    writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, stateFile);
    chmodSync(stateFile, 0o600);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file may already have been renamed.
    }
    throw error;
  }
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

export function recordStartupFailure(stateFile, options = {}) {
  const { reason = "", now = Date.now(), config = DEFAULT_BACKOFF_CONFIG, supervised = false } = options ?? {};
  const resolved = normalizeConfig(config);
  const timestamp = Number.isFinite(now) ? now : Date.now();
  const prev = readBackoffState(stateFile);
  const prevLast = finiteOrNull(prev?.lastFailureAt);
  const stale = prevLast != null && timestamp - prevLast > resolved.staleResetMs;
  const continuing = prev && !stale;

  const prevCount = continuing && Number.isFinite(prev.consecutiveFailures) && prev.consecutiveFailures > 0
    ? Math.floor(prev.consecutiveFailures)
    : 0;
  const wasOpen = Boolean(continuing && prev.circuitOpen === true);
  const consecutiveFailures = prevCount + 1;
  const delayMs = Math.min(
    resolved.maxDelayMs,
    Math.round(resolved.baseDelayMs * Math.pow(2, Math.max(0, consecutiveFailures - 1))),
  );
  const circuitOpen = consecutiveFailures >= resolved.circuitThreshold;
  const justOpenedCircuit = circuitOpen && !wasOpen;
  const elapsed = prevLast == null ? Number.POSITIVE_INFINITY : Math.max(0, timestamp - prevLast);
  const alreadyOpenWithinCooldown = wasOpen && elapsed < resolved.maxDelayMs;
  const cooldownRemainingMs = alreadyOpenWithinCooldown
    ? Math.min(resolved.maxDelayMs, Math.max(0, resolved.maxDelayMs - elapsed))
    : 0;
  const firstFailureAt = continuing && Number.isFinite(prev.firstFailureAt) ? prev.firstFailureAt : timestamp;
  const openedAt = circuitOpen
    ? (wasOpen && Number.isFinite(prev?.openedAt) ? prev.openedAt : timestamp)
    : null;
  const retryInMs = alreadyOpenWithinCooldown ? cooldownRemainingMs : delayMs;
  const state = {
    version: 1,
    consecutiveFailures,
    firstFailureAt,
    lastFailureAt: timestamp,
    lastReason: reason == null ? "" : String(reason),
    circuitOpen,
    openedAt,
    nextRetryAt: timestamp + retryInMs,
  };

  writeStateAtomic(stateFile, state);

  return {
    state,
    delayMs,
    justOpenedCircuit,
    alreadyOpenWithinCooldown,
    cooldownRemainingMs,
    recommendedExitCode: supervised && circuitOpen ? 0 : 1,
  };
}

export async function waitInterruptible(ms, signal) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return { completed: true, aborted: false };
  }
  if (signal?.aborted) {
    return { completed: false, aborted: true };
  }
  try {
    await delay(ms, undefined, { signal });
    return { completed: true, aborted: false };
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
      return { completed: false, aborted: true };
    }
    throw error;
  }
}

export function formatCircuitOpenMessage(options = {}) {
  const {
    state = null,
    threshold = DEFAULT_BACKOFF_CONFIG.circuitThreshold,
    serviceLabel = DEFAULT_SERVICE_LABEL,
  } = options ?? {};
  const label = String(serviceLabel ?? "").trim() || DEFAULT_SERVICE_LABEL;
  const failures = Number.isFinite(state?.consecutiveFailures) ? String(state.consecutiveFailures) : "未知";
  const limit = Number.isFinite(threshold) ? String(threshold) : String(DEFAULT_BACKOFF_CONFIG.circuitThreshold);
  const reason = state?.lastReason ? String(state.lastReason) : "未记录";
  return [
    `OPC OS 启动熔断已打开：连续失败 ${failures} 次，达到阈值 ${limit}。`,
    "受 launchd 托管时请以退出码 0 结束（KeepAlive.SuccessfulExit=false），彻底停止死循环重启。",
    `最近失败原因：${reason}`,
    "恢复步骤：",
    "1. 启动 OrbStack，确认 Docker 引擎可用",
    "2. docker start opc-postgres",
    `3. launchctl kickstart -k gui/$(id -u)/${label}`,
    "4. npm run opc:start",
  ].join("\n");
}
