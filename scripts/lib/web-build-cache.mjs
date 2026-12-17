/**
 * Incremental frontend build freshness and dist integrity.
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
 * - ensureWebBuild(rootDir, { force, skipBuild, runBuild, logger }): Promise<{
 *     built: boolean,
 *     skipped: boolean,
 *     reason: string,
 *     fingerprint: string,
 *   }>
 *
 * Dist reasons: missing_index | empty_index | asset_missing | asset_empty | asset_outside_dist
 * Freshness reasons: forced | stamp_match | stamp_invalid | fingerprint_changed | mtime_fresh | mtime_stale
 * ensureWebBuild also returns skip_flag when skipBuild is set and force is not.
 * distMtimeMs is the earliest mtime of index.html and its referenced local assets.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STAMP_FILENAME = ".opc-build-stamp.json";

const ROOT_CONFIGS = [
  "vite.config.ts",
  "vite.config.mjs",
  "vite.config.js",
  "tsconfig.json",
  "tsconfig.web.json",
  "package.json",
  "package-lock.json",
];

const SKIP_DIR_NAMES = new Set(["node_modules", "dist", ".git"]);

function tryStat(absPath) {
  try {
    return fs.statSync(absPath);
  } catch {
    return null;
  }
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join("/");
}

function isTestFile(name) {
  return name.includes(".test.");
}

function addFile(out, rootDir, absPath, stat) {
  out.push({
    rel: toPosixRel(rootDir, absPath),
    abs: absPath,
    mtimeMs: stat.mtimeMs,
  });
}

/**
 * Walk a directory that may itself be a symlink. statSync follows links so a
 * symlinked source tree is hashed as a real directory. `seen` records real
 * directory paths for the whole fingerprint so a cycle, or two links to the
 * same directory, is walked once.
 */
function walkDir(absDir, rootDir, out, seen, skipTests) {
  let realDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch {
    return;
  }
  if (seen.has(realDir)) return;
  seen.add(realDir);

  let names;
  try {
    names = fs.readdirSync(absDir).sort();
  } catch {
    return;
  }

  for (const name of names) {
    if (SKIP_DIR_NAMES.has(name)) continue;
    if (skipTests && (name === "__tests__" || isTestFile(name))) continue;

    const absPath = path.join(absDir, name);
    const stat = tryStat(absPath);
    if (!stat) continue;

    if (stat.isDirectory()) {
      walkDir(absPath, rootDir, out, seen, skipTests);
      continue;
    }
    if (!stat.isFile()) continue;
    if (skipTests && isTestFile(name)) continue;
    addFile(out, rootDir, absPath, stat);
  }
}

function collectInputFiles(rootDir) {
  const files = [];
  const indexPath = path.join(rootDir, "web", "index.html");
  const indexStat = tryStat(indexPath);
  if (indexStat?.isFile()) addFile(files, rootDir, indexPath, indexStat);

  const seen = new Set();
  for (const rel of ["src", "web/src", "web/public"]) {
    const absDir = path.join(rootDir, ...rel.split("/"));
    const stat = tryStat(absDir);
    if (!stat?.isDirectory()) continue;
    walkDir(absDir, rootDir, files, seen, rel === "src");
  }

  for (const rel of ROOT_CONFIGS) {
    const absPath = path.join(rootDir, rel);
    const stat = tryStat(absPath);
    if (stat?.isFile()) addFile(files, rootDir, absPath, stat);
  }

  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  return files;
}

export function computeBuildFingerprint(rootDir) {
  const root = path.resolve(rootDir);
  const files = collectInputFiles(root);
  const hash = createHash("sha256");
  let latestInputMtimeMs = 0;

  for (const file of files) {
    if (file.mtimeMs > latestInputMtimeMs) latestInputMtimeMs = file.mtimeMs;
    hash.update(file.rel);
    hash.update("\0");
    hash.update(fs.readFileSync(file.abs));
    hash.update("\0");
  }

  return {
    fingerprint: hash.digest("hex"),
    fileCount: files.length,
    latestInputMtimeMs,
  };
}

function emptyIntegrity(indexPath, reason) {
  return {
    valid: false,
    reason,
    indexPath,
    referencedAssets: [],
    distMtimeMs: 0,
  };
}

function extractLocalRefs(html) {
  const refs = [];
  const attrRe = /(?:^|[^A-Za-z0-9_-])(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of html.matchAll(attrRe)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("//")) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    refs.push(raw);
  }
  return refs;
}

function resolveDistAsset(distDir, url) {
  const withoutHash = url.split("#", 1)[0];
  const withoutQuery = withoutHash.split("?", 1)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return { ok: false, reason: "asset_outside_dist" };
  }
  if (!decoded) return { ok: false, reason: "asset_missing" };

  const relativeUrl = decoded.startsWith("/") ? decoded.slice(1) : decoded;
  const target = path.resolve(distDir, relativeUrl);
  const rel = path.relative(distDir, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, reason: "asset_outside_dist" };
  }
  return { ok: true, abs: target, rel: rel.split(path.sep).join("/") };
}

export function verifyDistIntegrity(rootDir) {
  const root = path.resolve(rootDir);
  const distDir = path.resolve(root, "web", "dist");
  const indexPath = path.join(distDir, "index.html");
  const indexStat = tryStat(indexPath);
  if (!indexStat?.isFile()) return emptyIntegrity(indexPath, "missing_index");
  if (indexStat.size <= 0) return emptyIntegrity(indexPath, "empty_index");

  let html;
  try {
    html = fs.readFileSync(indexPath, "utf8");
  } catch {
    return emptyIntegrity(indexPath, "missing_index");
  }

  const referenced = [];
  const seen = new Set();
  let reason;
  let earliest = indexStat.mtimeMs;

  for (const url of extractLocalRefs(html)) {
    const resolved = resolveDistAsset(distDir, url);
    if (!resolved.ok) {
      reason ??= resolved.reason;
      continue;
    }
    if (seen.has(resolved.rel)) continue;
    seen.add(resolved.rel);
    referenced.push(resolved.rel);

    const assetStat = tryStat(resolved.abs);
    if (!assetStat?.isFile()) {
      reason ??= "asset_missing";
      continue;
    }
    if (assetStat.mtimeMs < earliest) earliest = assetStat.mtimeMs;
    if (assetStat.size <= 0) reason ??= "asset_empty";
  }

  referenced.sort();
  if (reason) {
    return {
      valid: false,
      reason,
      indexPath,
      referencedAssets: referenced,
      distMtimeMs: earliest,
    };
  }

  return {
    valid: true,
    indexPath,
    referencedAssets: referenced,
    distMtimeMs: earliest,
  };
}

function stampFilePath(rootDir) {
  return path.join(path.resolve(rootDir), "web", "dist", STAMP_FILENAME);
}

function readStamp(stampPath) {
  const stat = tryStat(stampPath);
  if (!stat) return { state: "absent" };
  if (!stat.isFile() || stat.size <= 0) return { state: "invalid" };

  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.fingerprint !== "string"
    ) {
      return { state: "invalid" };
    }
    return { state: "ok", stamp: parsed };
  } catch {
    return { state: "invalid" };
  }
}

function freshnessResult(fields) {
  return {
    needsBuild: fields.needsBuild,
    reason: fields.reason,
    fingerprint: fields.fingerprint,
    fileCount: fields.fileCount,
    distValid: fields.distValid,
    stampPath: fields.stampPath,
    canAdoptStamp: fields.canAdoptStamp === true,
    referencedAssets: fields.referencedAssets ?? [],
  };
}

export function checkBuildFreshness(rootDir, options = {}) {
  const force = options.force === true;
  const fingerprint = computeBuildFingerprint(rootDir);
  const dist = verifyDistIntegrity(rootDir);
  const stampPath = stampFilePath(rootDir);
  const base = {
    fingerprint: fingerprint.fingerprint,
    fileCount: fingerprint.fileCount,
    distValid: dist.valid,
    stampPath,
    referencedAssets: dist.referencedAssets,
  };

  if (force) {
    return freshnessResult({ ...base, needsBuild: true, reason: "forced" });
  }
  if (!dist.valid) {
    return freshnessResult({ ...base, needsBuild: true, reason: dist.reason });
  }

  const stamp = readStamp(stampPath);
  if (stamp.state === "invalid") {
    return freshnessResult({ ...base, needsBuild: true, reason: "stamp_invalid" });
  }
  if (stamp.state === "ok" && stamp.stamp.fingerprint === fingerprint.fingerprint) {
    return freshnessResult({ ...base, needsBuild: false, reason: "stamp_match" });
  }
  if (stamp.state === "ok") {
    return freshnessResult({ ...base, needsBuild: true, reason: "fingerprint_changed" });
  }
  if (dist.distMtimeMs >= fingerprint.latestInputMtimeMs) {
    return freshnessResult({
      ...base,
      needsBuild: false,
      reason: "mtime_fresh",
      canAdoptStamp: true,
    });
  }
  return freshnessResult({ ...base, needsBuild: true, reason: "mtime_stale" });
}

export function writeBuildStamp(rootDir, fingerprint, referencedAssets = []) {
  const root = path.resolve(rootDir);
  const distDir = path.join(root, "web", "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const stampPath = path.join(distDir, STAMP_FILENAME);
  const payload = {
    version: 1,
    fingerprint,
    builtAt: new Date().toISOString(),
    assets: Array.isArray(referencedAssets) ? [...referencedAssets] : [],
  };
  const tmpPath = path.join(
    distDir,
    `.${STAMP_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, stampPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // The temp file may already have been renamed.
    }
    throw error;
  }
  return stampPath;
}

function emitLog(logger, message) {
  if (logger == null) return;
  if (typeof logger === "function") {
    logger(message);
    return;
  }
  if (typeof logger.info === "function") {
    logger.info(message);
    return;
  }
  if (typeof logger.log === "function") logger.log(message);
}

export async function ensureWebBuild(rootDir, options = {}) {
  const { force = false, skipBuild = false, runBuild, logger } = options;
  const freshness = checkBuildFreshness(rootDir, { force });

  if (skipBuild && force !== true) {
    if (!freshness.distValid) {
      throw new Error(`无法跳过前端构建：web/dist 产物无效（${freshness.reason}）`);
    }
    return {
      built: false,
      skipped: true,
      reason: "skip_flag",
      fingerprint: freshness.fingerprint,
    };
  }

  if (!freshness.needsBuild) {
    if (freshness.canAdoptStamp) {
      writeBuildStamp(rootDir, freshness.fingerprint, freshness.referencedAssets ?? []);
      emitLog(logger, `dist 仍新鲜，已补写构建戳记 ${STAMP_FILENAME}`);
    } else {
      emitLog(logger, `跳过前端构建：${freshness.reason}`);
    }
    return {
      built: false,
      skipped: true,
      reason: freshness.reason,
      fingerprint: freshness.fingerprint,
    };
  }

  if (typeof runBuild !== "function") {
    throw new Error("需要重新构建 web/dist，但未提供 runBuild()");
  }

  emitLog(logger, `开始前端构建：${freshness.reason}`);
  const fingerprintBeforeBuild = freshness.fingerprint;
  await Promise.resolve(runBuild());

  const dist = verifyDistIntegrity(rootDir);
  const fingerprintAfterBuild = computeBuildFingerprint(rootDir);
  if (!dist.valid) {
    throw new Error(`前端构建完成，但 web/dist 产物仍无效（${dist.reason}）`);
  }
  if (fingerprintAfterBuild.fingerprint === fingerprintBeforeBuild) {
    writeBuildStamp(rootDir, fingerprintBeforeBuild, dist.referencedAssets);
  } else {
    emitLog(logger, "构建期间检测到源码变更，跳过写入构建戳记以便下次重构建");
  }
  return {
    built: true,
    skipped: false,
    reason: freshness.reason,
    fingerprint: fingerprintBeforeBuild,
  };
}
