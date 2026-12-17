/**
 * Wave 0 Contract Stub: PostgreSQL dependency preflight probe & diagnostics.
 *
 * Exports:
 * - parsePgEndpoint(pgUrl): { host, port, database, user, urlRedacted, isLocal } | null
 * - probeTcpPort({ host, port, timeoutMs }): Promise<{ reachable, code?, message?, latencyMs }>
 * - inspectLocalDockerPostgres({ container, timeoutMs, execFn }):
 *     { dockerAvailable, dockerError?, container, containerExists, containerRunning, pgReady }
 * - checkPgDependency({ pgUrl, container, timeoutMs, inspectDocker, probeTcp, inspectDockerFn }):
 *     Promise<{
 *       configured: boolean,
 *       ok: boolean,
 *       endpoint?: { host, port, database, user, urlRedacted, isLocal },
 *       latencyMs?: number,
 *       code?: string,
 *       cause?: 'invalid_url' | 'docker_daemon_down' | 'container_stopped' | 'container_missing' | 'pg_not_ready' | 'connection_refused' | 'timeout' | 'unreachable',
 *       docker?: { dockerAvailable, dockerError?, container, containerExists, containerRunning, pgReady },
 *       message?: string,
 *       hints?: string[],
 *     }>
 * - formatPgDiagnostic(result): string
 */

export function parsePgEndpoint(_pgUrl) {
  throw new Error("pg-preflight contract stub not implemented");
}

export async function probeTcpPort(_options) {
  throw new Error("pg-preflight contract stub not implemented");
}

export function inspectLocalDockerPostgres(_options = {}) {
  throw new Error("pg-preflight contract stub not implemented");
}

export async function checkPgDependency(_options = {}) {
  throw new Error("pg-preflight contract stub not implemented");
}

export function formatPgDiagnostic(_result) {
  throw new Error("pg-preflight contract stub not implemented");
}
