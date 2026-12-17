/**
 * Wave 0 Contract Stub: Incremental frontend build freshness & dist integrity checker.
 *
 * Exports:
 * - STAMP_FILENAME: string (".opc-build-stamp.json")
 * - computeBuildFingerprint(rootDir): { fingerprint: string, fileCount: number, latestInputMtimeMs: number }
 * - verifyDistIntegrity(rootDir): { valid: boolean, reason?: string, indexPath: string, referencedAssets: string[], distMtimeMs: number }
 * - checkBuildFreshness(rootDir, { force }): {
 *     needsBuild: boolean,
 *     reason: string,
 *     fingerprint: string,
 *     fileCount: number,
 *     distValid: boolean,
 *     stampPath: string,
 *     canAdoptStamp?: boolean,
 *     referencedAssets?: string[],
 *   }
 * - writeBuildStamp(rootDir, fingerprint, referencedAssets?): string
 * - ensureWebBuild(rootDir, { force, skipBuild, runBuild, logger }): {
 *     built: boolean,
 *     skipped: boolean,
 *     reason: string,
 *     fingerprint: string,
 *   }
 */

export const STAMP_FILENAME = ".opc-build-stamp.json";

export function computeBuildFingerprint(_rootDir) {
  throw new Error("web-build-cache contract stub not implemented");
}

export function verifyDistIntegrity(_rootDir) {
  throw new Error("web-build-cache contract stub not implemented");
}

export function checkBuildFreshness(_rootDir, _options = {}) {
  throw new Error("web-build-cache contract stub not implemented");
}

export function writeBuildStamp(_rootDir, _fingerprint, _referencedAssets = []) {
  throw new Error("web-build-cache contract stub not implemented");
}

export function ensureWebBuild(_rootDir, _options = {}) {
  throw new Error("web-build-cache contract stub not implemented");
}
