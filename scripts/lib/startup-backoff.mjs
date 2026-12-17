/**
 * Wave 0 Contract Stub: LaunchAgent / supervised startup backoff & circuit breaker.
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

export const DEFAULT_BACKOFF_CONFIG = Object.freeze({
  baseDelayMs: 15_000,
  maxDelayMs: 300_000,
  circuitThreshold: 5,
  staleResetMs: 1_800_000,
});

export function isSupervisedEnvironment(_env = process.env) {
  throw new Error("startup-backoff contract stub not implemented");
}

export function resolveBackoffConfig(_env = process.env) {
  throw new Error("startup-backoff contract stub not implemented");
}

export function readBackoffState(_stateFile) {
  throw new Error("startup-backoff contract stub not implemented");
}

export function clearBackoffState(_stateFile) {
  throw new Error("startup-backoff contract stub not implemented");
}

export function recordStartupFailure(_stateFile, _options = {}) {
  throw new Error("startup-backoff contract stub not implemented");
}

export async function waitInterruptible(_ms, _signal) {
  throw new Error("startup-backoff contract stub not implemented");
}

export function formatCircuitOpenMessage(_options = {}) {
  throw new Error("startup-backoff contract stub not implemented");
}
