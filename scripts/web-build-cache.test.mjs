import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  STAMP_FILENAME,
  checkBuildFreshness,
  computeBuildFingerprint,
  ensureWebBuild,
  verifyDistIntegrity,
  writeBuildStamp,
} from "./lib/web-build-cache.mjs";

const INPUT_OLD = new Date("2020-01-01T00:00:00.000Z");
const DIST_NEW = new Date("2024-06-01T00:00:00.000Z");

const SOURCE_FILES = [
  "web/index.html",
  "web/src/main.tsx",
  "web/src/components/Button.tsx",
  "web/public/favicon.txt",
  "src/shared.ts",
  "src/types/shared-types.ts",
  "vite.config.ts",
  "tsconfig.json",
  "tsconfig.web.json",
  "package.json",
  "package-lock.json",
];

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opc-web-build-"));
}

function removeRoot(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function writeFile(root, rel, content) {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function setMtime(abs, date) {
  const seconds = date.getTime() / 1000;
  fs.utimesSync(abs, seconds, seconds);
}

function distHtml() {
  return `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css?family=A" />
    <link rel="icon" href="/favicon.txt" />
    <link rel="stylesheet" href="./assets/app.css#main" />
    <link rel="preload" href="//cdn.example/lib.js" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/app.js?v=1"></script>
    <script src="data:text/javascript,1"></script>
    <a href="#top">top</a>
  </body>
</html>
`;
}

function writeSources(root) {
  writeFile(root, "web/index.html", "<!doctype html><div id=\"root\"></div>\n");
  writeFile(root, "web/src/main.tsx", "export const screen = \"home\";\n");
  writeFile(root, "web/src/components/Button.tsx", "export const Button = () => null;\n");
  writeFile(root, "web/public/favicon.txt", "icon\n");
  writeFile(root, "src/shared.ts", "export const shared = 1;\n");
  writeFile(root, "src/types/shared-types.ts", "export type Id = string;\n");
  writeFile(root, "vite.config.ts", "export default { root: \"web\" };\n");
  writeFile(root, "tsconfig.json", "{ \"files\": [] }\n");
  writeFile(root, "tsconfig.web.json", "{ \"files\": [] }\n");
  writeFile(root, "package.json", "{ \"name\": \"fixture\" }\n");
  writeFile(root, "package-lock.json", "{ \"lockfileVersion\": 3 }\n");
  writeFile(root, "src/shared.test.ts", "throw new Error(\"nope\");\n");
  writeFile(root, "src/__tests__/hidden.ts", "export {};\n");
  writeFile(root, "src/node_modules/pkg/index.js", "module.exports = 1;\n");
  writeFile(root, "src/dist/junk.js", "junk\n");
}

function writeDist(root) {
  writeFile(root, "web/dist/index.html", distHtml());
  writeFile(root, "web/dist/assets/app.js", "console.log(1)\n");
  writeFile(root, "web/dist/assets/app.css", "body{}\n");
  writeFile(root, "web/dist/favicon.txt", "icon\n");
}

function stampSources(root, date) {
  for (const rel of SOURCE_FILES) setMtime(path.join(root, ...rel.split("/")), date);
}

function stampDist(root, date) {
  for (const rel of [
    "web/dist/index.html",
    "web/dist/assets/app.js",
    "web/dist/assets/app.css",
    "web/dist/favicon.txt",
  ]) {
    setMtime(path.join(root, ...rel.split("/")), date);
  }
}

function seed(root, { withDist = true, inputMtime = INPUT_OLD, distMtime = DIST_NEW } = {}) {
  writeSources(root);
  stampSources(root, inputMtime);
  if (withDist) {
    writeDist(root);
    stampDist(root, distMtime);
  }
  return root;
}

test("hashes the declared Vite inputs and ignores tests, dist, and node_modules", () => {
  const root = seed(makeRoot());
  try {
    const first = computeBuildFingerprint(root);
    const second = computeBuildFingerprint(root);
    assert.equal(first.fileCount, SOURCE_FILES.length);
    assert.equal(first.fingerprint, second.fingerprint);
    assert.equal(first.fingerprint.length, 64);
    assert.equal(first.latestInputMtimeMs, fs.statSync(path.join(root, "package.json")).mtimeMs);

    const excluded = [
      "src/shared.test.ts",
      "src/__tests__/hidden.ts",
      "src/node_modules/pkg/index.js",
      "src/dist/junk.js",
    ];
    for (const rel of excluded) fs.appendFileSync(path.join(root, ...rel.split("/")), "\nchanged\n");
    assert.equal(computeBuildFingerprint(root).fingerprint, first.fingerprint);

    fs.appendFileSync(path.join(root, "web/public/favicon.txt"), "\nchanged\n");
    assert.notEqual(computeBuildFingerprint(root).fingerprint, first.fingerprint);
  } finally {
    removeRoot(root);
  }
});

test("uses the latest input mtime across nested source files", () => {
  const root = seed(makeRoot());
  try {
    const newer = new Date("2023-03-03T00:00:00.000Z");
    setMtime(path.join(root, "src/types/shared-types.ts"), newer);
    const fingerprint = computeBuildFingerprint(root);
    assert.equal(
      fingerprint.latestInputMtimeMs,
      fs.statSync(path.join(root, "src/types/shared-types.ts")).mtimeMs,
    );
    assert.ok(fingerprint.latestInputMtimeMs > fs.statSync(path.join(root, "src/shared.ts")).mtimeMs);
  } finally {
    removeRoot(root);
  }
});

test("reports a missing dist and an empty index", () => {
  const root = seed(makeRoot(), { withDist: false });
  try {
    const missing = verifyDistIntegrity(root);
    assert.equal(missing.valid, false);
    assert.equal(missing.reason, "missing_index");
    assert.equal(missing.indexPath, path.join(root, "web/dist/index.html"));
    assert.deepEqual(missing.referencedAssets, []);
    assert.equal(missing.distMtimeMs, 0);

    const freshness = checkBuildFreshness(root);
    assert.equal(freshness.needsBuild, true);
    assert.equal(freshness.reason, "missing_index");
    assert.equal(freshness.distValid, false);
    assert.equal(freshness.fileCount, SOURCE_FILES.length);

    writeFile(root, "web/dist/index.html", "");
    const empty = verifyDistIntegrity(root);
    assert.equal(empty.valid, false);
    assert.equal(empty.reason, "empty_index");
  } finally {
    removeRoot(root);
  }
});

test("rejects a missing asset, an empty asset, and a path that escapes dist", () => {
  const root = seed(makeRoot(), { withDist: false });
  try {
    writeFile(root, "web/dist/index.html", "<script src=\"/assets/app.js\"></script>\n");
    const missing = verifyDistIntegrity(root);
    assert.equal(missing.valid, false);
    assert.equal(missing.reason, "asset_missing");
    assert.deepEqual(missing.referencedAssets, ["assets/app.js"]);

    writeFile(root, "web/dist/assets/app.js", "");
    const empty = verifyDistIntegrity(root);
    assert.equal(empty.valid, false);
    assert.equal(empty.reason, "asset_empty");

    writeFile(root, "web/dist/index.html", "<script src=\"/assets/../../package.json\"></script>\n");
    writeFile(root, "web/dist/assets/app.js", "console.log(1)\n");
    const escaped = verifyDistIntegrity(root);
    assert.equal(escaped.valid, false);
    assert.equal(escaped.reason, "asset_outside_dist");

    writeFile(root, "web/dist/index.html", "<script src=\"/%2e%2e/%2e%2e/package.json\"></script>\n");
    assert.equal(verifyDistIntegrity(root).reason, "asset_outside_dist");
  } finally {
    removeRoot(root);
  }
});

test("accepts local dist assets and ignores remote, data, hash, and protocol-relative URLs", () => {
  const root = seed(makeRoot());
  try {
    const integrity = verifyDistIntegrity(root);
    assert.equal(integrity.valid, true);
    assert.equal(integrity.reason, undefined);
    assert.deepEqual(integrity.referencedAssets, ["assets/app.css", "assets/app.js", "favicon.txt"]);
    const earliest = Math.min(
      fs.statSync(path.join(root, "web/dist/index.html")).mtimeMs,
      fs.statSync(path.join(root, "web/dist/assets/app.js")).mtimeMs,
      fs.statSync(path.join(root, "web/dist/assets/app.css")).mtimeMs,
      fs.statSync(path.join(root, "web/dist/favicon.txt")).mtimeMs,
    );
    assert.equal(integrity.distMtimeMs, earliest);
  } finally {
    removeRoot(root);
  }
});

test("distMtimeMs follows the earliest referenced asset, so a fresh index cannot hide a stale file", () => {
  const root = seed(makeRoot());
  try {
    const staleAsset = new Date("2019-01-01T00:00:00.000Z");
    const freshIndex = new Date("2024-01-01T00:00:00.000Z");
    setMtime(path.join(root, "web/dist/assets/app.js"), staleAsset);
    setMtime(path.join(root, "web/dist/index.html"), freshIndex);
    const integrity = verifyDistIntegrity(root);
    assert.equal(integrity.distMtimeMs, fs.statSync(path.join(root, "web/dist/assets/app.js")).mtimeMs);
    assert.ok(integrity.distMtimeMs < fs.statSync(path.join(root, "web/dist/index.html")).mtimeMs);

    const freshness = checkBuildFreshness(root);
    assert.equal(freshness.needsBuild, true);
    assert.equal(freshness.reason, "mtime_stale");
    assert.equal(freshness.canAdoptStamp, false);
  } finally {
    removeRoot(root);
  }
});

test("adopts a stamp when dist is newer than every input and no stamp exists", async () => {
  const root = seed(makeRoot());
  try {
    const before = checkBuildFreshness(root);
    assert.equal(before.needsBuild, false);
    assert.equal(before.reason, "mtime_fresh");
    assert.equal(before.canAdoptStamp, true);
    assert.equal(before.stampPath, path.join(root, "web/dist", STAMP_FILENAME));

    const logs = [];
    let builds = 0;
    const result = await ensureWebBuild(root, {
      runBuild: () => {
        builds += 1;
      },
      logger: {
        info(message) {
          logs.push(message);
        },
      },
    });
    assert.equal(builds, 0);
    assert.equal(result.built, false);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "mtime_fresh");
    assert.equal(logs.length, 1);
    assert.match(logs[0], /戳记/);

    const stamp = JSON.parse(fs.readFileSync(path.join(root, "web/dist", STAMP_FILENAME), "utf8"));
    assert.equal(stamp.version, 1);
    assert.equal(stamp.fingerprint, result.fingerprint);
    assert.deepEqual(stamp.assets, ["assets/app.css", "assets/app.js", "favicon.txt"]);
    assert.equal(Number.isNaN(Date.parse(stamp.builtAt)), false);
    assert.equal(
      fs.readdirSync(path.join(root, "web/dist")).some(name => name.endsWith(".tmp")),
      false,
    );

    const after = checkBuildFreshness(root);
    assert.equal(after.needsBuild, false);
    assert.equal(after.reason, "stamp_match");
    assert.equal(after.canAdoptStamp, false);
  } finally {
    removeRoot(root);
  }
});

test("skips the build when the stamp fingerprint matches", async () => {
  const root = seed(makeRoot());
  try {
    const fingerprint = computeBuildFingerprint(root);
    writeBuildStamp(root, fingerprint.fingerprint, ["assets/app.js"]);
    const logs = [];
    let builds = 0;
    const result = await ensureWebBuild(root, {
      runBuild: () => {
        builds += 1;
      },
      logger(message) {
        logs.push(message);
      },
    });
    assert.equal(builds, 0);
    assert.deepEqual(result, {
      built: false,
      skipped: true,
      reason: "stamp_match",
      fingerprint: fingerprint.fingerprint,
    });
    assert.match(logs[0], /stamp_match/);
    const stamp = JSON.parse(fs.readFileSync(path.join(root, "web/dist", STAMP_FILENAME), "utf8"));
    assert.deepEqual(stamp.assets, ["assets/app.js"]);
  } finally {
    removeRoot(root);
  }
});

test("treats a damaged stamp as invalid and a different fingerprint as changed", () => {
  const root = seed(makeRoot());
  try {
    const stampPath = path.join(root, "web/dist", STAMP_FILENAME);
    fs.writeFileSync(stampPath, "{");
    assert.equal(checkBuildFreshness(root).reason, "stamp_invalid");

    fs.writeFileSync(stampPath, JSON.stringify({ version: 2, fingerprint: "abc" }));
    assert.equal(checkBuildFreshness(root).reason, "stamp_invalid");

    fs.writeFileSync(stampPath, "");
    assert.equal(checkBuildFreshness(root).reason, "stamp_invalid");

    const current = computeBuildFingerprint(root).fingerprint;
    writeBuildStamp(root, `${current}ff`, []);
    const changed = checkBuildFreshness(root);
    assert.equal(changed.needsBuild, true);
    assert.equal(changed.reason, "fingerprint_changed");
  } finally {
    removeRoot(root);
  }
});

test("rebuilds when inputs are newer than an unstamped dist", async () => {
  const root = seed(makeRoot(), { inputMtime: DIST_NEW, distMtime: INPUT_OLD });
  try {
    const freshness = checkBuildFreshness(root);
    assert.equal(freshness.needsBuild, true);
    assert.equal(freshness.reason, "mtime_stale");

    let builds = 0;
    const result = await ensureWebBuild(root, {
      runBuild() {
        builds += 1;
      },
    });
    assert.equal(builds, 1);
    assert.equal(result.built, true);
    assert.equal(result.skipped, false);
    assert.equal(result.reason, "mtime_stale");
    const stamp = JSON.parse(fs.readFileSync(path.join(root, "web/dist", STAMP_FILENAME), "utf8"));
    assert.equal(stamp.fingerprint, result.fingerprint);
  } finally {
    removeRoot(root);
  }
});

for (const rel of [
  "web/index.html",
  "web/src/main.tsx",
  "src/shared.ts",
  "vite.config.ts",
  "package.json",
]) {
  test(`editing ${rel} invalidates the stamp and rebuilds`, async () => {
    const root = seed(makeRoot());
    try {
      const before = computeBuildFingerprint(root);
      writeBuildStamp(root, before.fingerprint, ["assets/app.js"]);
      fs.appendFileSync(path.join(root, ...rel.split("/")), "\n/* changed */\n");
      const freshness = checkBuildFreshness(root);
      assert.equal(freshness.needsBuild, true);
      assert.equal(freshness.reason, "fingerprint_changed");
      assert.notEqual(freshness.fingerprint, before.fingerprint);

      let builds = 0;
      const result = await ensureWebBuild(root, {
        runBuild() {
          builds += 1;
        },
      });
      assert.equal(builds, 1);
      assert.equal(result.built, true);
      assert.equal(result.reason, "fingerprint_changed");
      assert.equal(result.fingerprint, computeBuildFingerprint(root).fingerprint);
    } finally {
      removeRoot(root);
    }
  });
}

test("force rebuilds even when the stamp matches", async () => {
  const root = seed(makeRoot());
  try {
    const fingerprint = computeBuildFingerprint(root);
    writeBuildStamp(root, fingerprint.fingerprint, []);
    const forced = checkBuildFreshness(root, { force: true });
    assert.equal(forced.needsBuild, true);
    assert.equal(forced.reason, "forced");
    assert.equal(forced.distValid, true);

    let builds = 0;
    const result = await ensureWebBuild(root, {
      force: true,
      skipBuild: true,
      runBuild() {
        builds += 1;
      },
    });
    assert.equal(builds, 1);
    assert.equal(result.built, true);
    assert.equal(result.skipped, false);
    assert.equal(result.reason, "forced");
  } finally {
    removeRoot(root);
  }
});

test("skipBuild returns without building when dist is valid and throws in Chinese when it is not", async () => {
  const validRoot = seed(makeRoot(), { inputMtime: DIST_NEW, distMtime: INPUT_OLD });
  try {
    let builds = 0;
    const skipped = await ensureWebBuild(validRoot, {
      skipBuild: true,
      runBuild() {
        builds += 1;
      },
    });
    assert.equal(builds, 0);
    assert.equal(skipped.built, false);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, "skip_flag");
  } finally {
    removeRoot(validRoot);
  }

  const missingRoot = seed(makeRoot(), { withDist: false });
  try {
    await assert.rejects(
      () => ensureWebBuild(missingRoot, { skipBuild: true, runBuild() {} }),
      /无法跳过前端构建/,
    );
  } finally {
    removeRoot(missingRoot);
  }
});

test("throws in Chinese when a build is required and runBuild is missing or leaves dist invalid", async () => {
  const staleRoot = seed(makeRoot(), { inputMtime: DIST_NEW, distMtime: INPUT_OLD });
  try {
    await assert.rejects(() => ensureWebBuild(staleRoot), /未提供 runBuild/);
    assert.equal(fs.existsSync(path.join(staleRoot, "web/dist", STAMP_FILENAME)), false);
  } finally {
    removeRoot(staleRoot);
  }

  const missingRoot = seed(makeRoot(), { withDist: false });
  try {
    await assert.rejects(
      () => ensureWebBuild(missingRoot, { runBuild() {} }),
      /产物仍无效/,
    );
    assert.equal(fs.existsSync(path.join(missingRoot, "web/dist", STAMP_FILENAME)), false);
  } finally {
    removeRoot(missingRoot);
  }
});

test("runBuild can repair a missing dist and then the stamp matches", async () => {
  const root = seed(makeRoot(), { withDist: false });
  try {
    const result = await ensureWebBuild(root, {
      runBuild() {
        writeDist(root);
      },
    });
    assert.equal(result.built, true);
    assert.equal(result.skipped, false);
    assert.equal(result.reason, "missing_index");
    const again = await ensureWebBuild(root, {
      runBuild() {
        throw new Error("should not rebuild");
      },
    });
    assert.equal(again.skipped, true);
    assert.equal(again.reason, "stamp_match");
  } finally {
    removeRoot(root);
  }
});

test("hashes symlinked src and web/src trees the same way as real directories", () => {
  const realRoot = seed(makeRoot());
  const linkedRoot = makeRoot();
  try {
    writeSources(linkedRoot);
    fs.rmSync(path.join(linkedRoot, "src"), { recursive: true, force: true });
    fs.rmSync(path.join(linkedRoot, "web/src"), { recursive: true, force: true });
    fs.symlinkSync(path.join(realRoot, "src"), path.join(linkedRoot, "src"), "dir");
    fs.symlinkSync(path.join(realRoot, "web/src"), path.join(linkedRoot, "web/src"), "dir");
    stampSources(linkedRoot, INPUT_OLD);

    const realFingerprint = computeBuildFingerprint(realRoot);
    const linkedFingerprint = computeBuildFingerprint(linkedRoot);
    assert.equal(linkedFingerprint.fileCount, realFingerprint.fileCount);
    assert.equal(linkedFingerprint.fingerprint, realFingerprint.fingerprint);

    fs.appendFileSync(path.join(realRoot, "src/shared.ts"), "\nexport const extra = 2;\n");
    fs.appendFileSync(path.join(realRoot, "web/src/main.tsx"), "\nexport const extra = 3;\n");
    const changed = computeBuildFingerprint(linkedRoot);
    assert.notEqual(changed.fingerprint, linkedFingerprint.fingerprint);
    assert.equal(changed.fingerprint, computeBuildFingerprint(realRoot).fingerprint);
  } finally {
    removeRoot(realRoot);
    removeRoot(linkedRoot);
  }
});

test("a cyclic symlink inside src finishes and does not duplicate files", () => {
  const root = seed(makeRoot());
  try {
    const before = computeBuildFingerprint(root);
    fs.symlinkSync(path.join(root, "src"), path.join(root, "src/self"), "dir");
    fs.symlinkSync(path.join(root, "src/types"), path.join(root, "src/types/again"), "dir");
    const after = computeBuildFingerprint(root);
    assert.equal(after.fileCount, before.fileCount);
    assert.equal(after.fingerprint, before.fingerprint);
  } finally {
    removeRoot(root);
  }
});

test("cross-linked source directories are walked once per cycle and still include both files", () => {
  const root = makeRoot();
  try {
    writeFile(root, "src/a/one.ts", "export const one = 1;\n");
    writeFile(root, "src/b/two.ts", "export const two = 2;\n");
    fs.symlinkSync(path.join(root, "src/b"), path.join(root, "src/a/to-b"), "dir");
    fs.symlinkSync(path.join(root, "src/a"), path.join(root, "src/b/to-a"), "dir");
    const fingerprint = computeBuildFingerprint(root);
    assert.equal(fingerprint.fileCount, 2);
    assert.equal(fingerprint.fingerprint.length, 64);
  } finally {
    removeRoot(root);
  }
});

test("writeBuildStamp replaces the stamp atomically and keeps the caller asset list", () => {
  const root = seed(makeRoot());
  try {
    const stampPath = writeBuildStamp(root, "abc123", ["assets/app.js", "favicon.txt"]);
    assert.equal(stampPath, path.join(root, "web/dist", STAMP_FILENAME));
    const first = fs.readFileSync(stampPath, "utf8");
    writeBuildStamp(root, "def456", ["assets/app.css"]);
    const second = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    assert.equal(second.version, 1);
    assert.equal(second.fingerprint, "def456");
    assert.deepEqual(second.assets, ["assets/app.css"]);
    assert.notEqual(first.includes("\"def456\""), true);
    assert.equal(
      fs.readdirSync(path.join(root, "web/dist")).filter(name => name.includes(".tmp")).length,
      0,
    );
  } finally {
    removeRoot(root);
  }
});

test("tracks vite.config.js and a nested public file as build inputs", () => {
  const root = seed(makeRoot());
  try {
    const before = computeBuildFingerprint(root).fingerprint;
    writeFile(root, "vite.config.js", "export default {};\n");
    const withConfig = computeBuildFingerprint(root).fingerprint;
    assert.notEqual(withConfig, before);
    writeFile(root, "web/public/icons/logo.txt", "logo\n");
    assert.notEqual(computeBuildFingerprint(root).fingerprint, withConfig);
  } finally {
    removeRoot(root);
  }
});
