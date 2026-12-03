import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCli } from "./evolution-ledger.mjs";

function invoke(args, cwd) {
  let stdout = "";
  let stderr = "";
  const code = runCli(args, {
    cwd,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

function initTempGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "opc-evl-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# temp repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("CLI supports record, outcome, validate, query, show, and strict cross-model drift gating", (t) => {
  const dir = initTempGitRepo(t);

  const rec1 = invoke(
    [
      "record",
      "--json",
      "--id",
      "evl_cli_rule_1",
      "--target-kind",
      "agents_rule",
      "--path",
      "AGENTS.md",
      "--rule-key",
      "agents.verify.before-merge",
      "--cluster",
      "skipped-verify-on-merge",
      "--problem",
      "模型在未运行 typecheck 的情况下直接合并分支",
      "--rationale",
      "在 AGENTS.md 中强制要求合并前附带退出码为 0 的硬验收记录",
      "--predicted",
      "合并前必须先通过 npm run typecheck",
      "--failure-title",
      "未执行验收直接合入坏代码",
      "--failure-trace",
      "TS2307 error after blind merge",
      "--exit-code",
      "2",
      "--model",
      "claude-opus-5-5",
      "--verify",
      "npm run typecheck",
    ],
    dir,
  );
  assert.equal(rec1.code, 0, rec1.stderr);
  const rec1Json = JSON.parse(rec1.stdout);
  assert.equal(rec1Json.created, true);
  assert.equal(rec1Json.entry.id, "evl_cli_rule_1");

  // Outcome update
  const out = invoke(
    ["outcome", "evl_cli_rule_1", "--json", "--observed", "后续 15 次任务合并前均先通过 typecheck"],
    dir,
  );
  assert.equal(out.code, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).entry.observedOutcome, "后续 15 次任务合并前均先通过 typecheck");

  // Strict conflict check against another unverified model exits with code 2 (drift gate)
  const drift = invoke(["conflicts", "--json", "--target-model", "gpt-6.2", "--strict"], dir);
  assert.equal(drift.code, 2);
  const driftJson = JSON.parse(drift.stdout);
  assert.equal(driftJson.ok, false);
  assert.equal(driftJson.conflicts[0].kind, "cross_model_drift");

  // Cross-model pass validation clears the drift gate
  const val = invoke(
    [
      "validate",
      "evl_cli_rule_1",
      "--json",
      "--model",
      "gpt-6.2",
      "--status",
      "pass",
      "--observed",
      "在 GPT-6.2 上复测 5 次均遵守合并前 typecheck 规则",
    ],
    dir,
  );
  assert.equal(val.code, 0, val.stderr);

  const afterVal = invoke(["conflicts", "--json", "--target-model", "gpt-6.2", "--strict"], dir);
  assert.equal(afterVal.code, 0);
  assert.equal(JSON.parse(afterVal.stdout).conflictCount, 0);

  // Recording a parallel conflicting rule with same ruleKey (without --supersedes) triggers exit code 2
  const rec2 = invoke(
    [
      "record",
      "--json",
      "--id",
      "evl_cli_rule_2",
      "--target-kind",
      "agents_rule",
      "--path",
      "AGENTS.md",
      "--rule-key",
      "agents.verify.before-merge",
      "--cluster",
      "skipped-verify-on-merge",
      "--problem",
      "冲突的并行规则条目",
      "--rationale",
      "未声明 supersedes 直接写入相同 ruleKey",
      "--predicted",
      "测试冲突检测",
      "--observed",
      "已观测",
      "--failure-title",
      "冲突测试",
      "--failure-trace",
      "duplicate rule key",
      "--model",
      "gpt-6.2",
    ],
    dir,
  );
  assert.equal(rec2.code, 0, rec2.stderr);

  const conflictRes = invoke(["conflicts", "--json", "--strict"], dir);
  assert.equal(conflictRes.code, 2);
  assert.equal(JSON.parse(conflictRes.stdout).conflicts.some((c) => c.kind === "rule_key_conflict"), true);

  // Query & show work as expected
  const queryRes = invoke(["query", "--json", "--path", "AGENTS.md", "--q", "typecheck"], dir);
  assert.equal(queryRes.code, 0);
  assert.equal(JSON.parse(queryRes.stdout).entries.length, 1);

  const showRes = invoke(["show", "evl_cli_rule_1", "--json"], dir);
  assert.equal(showRes.code, 0);
  assert.equal(JSON.parse(showRes.stdout).entry.id, "evl_cli_rule_1");

  // Invalid query filter values fail with exit code 1
  const badStatus = invoke(["query", "--status", "bogus"], dir);
  assert.equal(badStatus.code, 1);
  assert.match(badStatus.stderr, /无效的 --status/);
});

test("CLI check-diff --staged --strict enforces newly staged SIM entries for governed files only", (t) => {
  const dir = initTempGitRepo(t);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });

  // Non-governed source file passes immediately
  writeFileSync(join(dir, "src/feature.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "src/feature.ts"], { cwd: dir });
  const nonGov = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(nonGov.code, 0);
  assert.equal(JSON.parse(nonGov.stdout).ok, true);

  // Staging a governed script without a SIM ledger entry fails with exit code 2
  writeFileSync(join(dir, "scripts/runner.mjs"), "console.log('hi');\n", "utf8");
  execFileSync("git", ["add", "scripts/runner.mjs"], { cwd: dir });
  const missingEntry = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(missingEntry.code, 2);
  assert.deepEqual(JSON.parse(missingEntry.stdout).uncoveredPaths, ["scripts/runner.mjs"]);

  // Recording entry on disk WITHOUT staging the ledger file still fails --staged --strict
  const rec = invoke(
    [
      "record",
      "--id",
      "evl_runner_1",
      "--target-kind",
      "harness_script",
      "--path",
      "scripts/runner.mjs",
      "--cluster",
      "runner-init",
      "--problem",
      "缺少执行脚本入口",
      "--rationale",
      "提供最小可复现 runner",
      "--predicted",
      "脚本可执行",
      "--observed",
      "node scripts/runner.mjs 输出 hi",
      "--failure-title",
      "runner missing",
      "--failure-trace",
      "ENOENT scripts/runner.mjs",
      "--model",
      "gemini-4-neon",
    ],
    dir,
  );
  assert.equal(rec.code, 0, rec.stderr);

  const unstagedLedger = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(unstagedLedger.code, 2);

  // Staging the ledger file makes --staged --strict pass with exit code 0
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  const stagedOk = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(stagedOk.code, 0, stagedOk.stderr);
  assert.deepEqual(JSON.parse(stagedOk.stdout).coveredBy, { "scripts/runner.mjs": ["evl_runner_1"] });

  // Commit both, then modify scripts/runner.mjs again without a new ledger entry -> must fail again!
  execFileSync("git", ["commit", "-q", "-m", "add runner and ledger"], { cwd: dir });
  writeFileSync(join(dir, "scripts/runner.mjs"), "console.log('hi v2');\n", "utf8");
  execFileSync("git", ["add", "scripts/runner.mjs"], { cwd: dir });
  const secondEditBlocked = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(secondEditBlocked.code, 2);

  // Recording a superseding entry and staging it passes again
  const rec2 = invoke(
    [
      "record",
      "--id",
      "evl_runner_2",
      "--target-kind",
      "harness_script",
      "--path",
      "scripts/runner.mjs",
      "--cluster",
      "runner-v2",
      "--problem",
      "输出缺少版本标识",
      "--rationale",
      "补充 v2 标识便于排查",
      "--predicted",
      "输出包含 v2",
      "--observed",
      "实测输出 hi v2",
      "--failure-title",
      "日志无法区分版本",
      "--failure-trace",
      "stdout='hi' ambiguous",
      "--model",
      "gemini-4-neon",
      "--supersedes",
      "evl_runner_1",
    ],
    dir,
  );
  assert.equal(rec2.code, 0, rec2.stderr);
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  const secondEditPass = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(secondEditPass.code, 0, secondEditPass.stderr);
  assert.deepEqual(JSON.parse(secondEditPass.stdout).coveredBy, { "scripts/runner.mjs": ["evl_runner_2"] });

  // Staged UTF-8 / space filename (including trailing space) is preserved accurately via git -z
  execFileSync("git", ["commit", "-q", "-m", "v2 runner"], { cwd: dir });
  const utf8Path = "scripts/测试 runner.mjs ";
  writeFileSync(join(dir, utf8Path), "console.log('utf8');\n", "utf8");
  execFileSync("git", ["add", utf8Path], { cwd: dir });
  const utf8Missing = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(utf8Missing.code, 2);
  assert.deepEqual(JSON.parse(utf8Missing.stdout).uncoveredPaths, [utf8Path]);

  // Corrupt unstaged working-tree ledger does NOT break --staged check against valid staged index
  const recUtf8 = invoke(
    [
      "record",
      "--id",
      "evl_utf8_1",
      "--target-kind",
      "harness_script",
      "--path",
      utf8Path,
      "--cluster",
      "utf8-path",
      "--problem",
      "含中文和尾空格路径",
      "--rationale",
      "验证 -z 不裁切尾空格",
      "--predicted",
      "精准覆盖",
      "--observed",
      "已覆盖",
      "--failure-title",
      "path trimmed",
      "--failure-trace",
      "trimmed path mismatch",
      "--model",
      "gemini-4-neon",
    ],
    dir,
  );
  assert.equal(recUtf8.code, 0, recUtf8.stderr);
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  writeFileSync(join(dir, "docs/harness/evolution-ledger.jsonl"), "{corrupt unstaged json\n", "utf8");
  const stagedIgnoresCorruptWorktree = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(stagedIgnoresCorruptWorktree.code, 0, stagedIgnoresCorruptWorktree.stderr);
  assert.deepEqual(JSON.parse(stagedIgnoresCorruptWorktree.stdout).coveredBy, { [utf8Path]: ["evl_utf8_1"] });

  // Unstaged working-tree symlink replacing the ledger path must NOT redirect --staged away from the Git index path
  const outsideFile = join(dir, "..", `outside-ledger-${Date.now()}.jsonl`);
  writeFileSync(outsideFile, "{outside corrupt\n", "utf8");
  t.after(() => rmSync(outsideFile, { force: true }));
  rmSync(join(dir, "docs/harness/evolution-ledger.jsonl"), { force: true });
  symlinkSync(outsideFile, join(dir, "docs/harness/evolution-ledger.jsonl"));
  const stagedIgnoresSymlink = invoke(
    ["check-diff", "--staged", "--strict", "--json", "--file", "docs/harness/evolution-ledger.jsonl"],
    dir,
  );
  assert.equal(stagedIgnoresSymlink.code, 0, stagedIgnoresSymlink.stderr);
  assert.deepEqual(JSON.parse(stagedIgnoresSymlink.stdout).coveredBy, { [utf8Path]: ["evl_utf8_1"] });

  // Restore clean worktree & commit, then verify: (1) timestamp-only edit cannot satisfy staged coverage,
  // and (2) deleting a governed file ALSO requires ledger coverage!
  execFileSync("git", ["checkout", "--", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "add utf8 script"], { cwd: dir });
  execFileSync("git", ["rm", "-q", utf8Path], { cwd: dir });
  const ledgerPath = join(dir, "docs/harness/evolution-ledger.jsonl");
  const lines = execFileSync("git", ["show", "HEAD:docs/harness/evolution-ledger.jsonl"], { cwd: dir, encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  lines[lines.length - 1].updatedAt = "2026-12-03T11:59:59.000Z";
  lines[lines.length - 1].author = "different-author-only";
  writeFileSync(ledgerPath, lines.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  const deletionAndTimestampOnly = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(deletionAndTimestampOnly.code, 2);
  assert.deepEqual(JSON.parse(deletionAndTimestampOnly.stdout).uncoveredPaths, [utf8Path]);

  // Reordering modelValidations (including Unicode-equivalent model names like NFD vs NFC and equal-timestamp ties)
  // must ALSO be rejected as non-substantive by --staged --strict
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: dir });
  const val1 = invoke(
    ["validate", "evl_utf8_1", "--model", "model-a\u0301", "--status", "pass", "--observed", "ok-nfd"],
    dir,
  );
  assert.equal(val1.code, 0, val1.stderr);
  const val2 = invoke(
    ["validate", "evl_utf8_1", "--model", "model-\u00e1", "--status", "pass", "--observed", "ok-nfc"],
    dir,
  );
  assert.equal(val2.code, 0, val2.stderr);
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "record two Unicode-equivalent model validations"], { cwd: dir });
  execFileSync("git", ["rm", "-q", utf8Path], { cwd: dir });
  const valLines = execFileSync("git", ["show", "HEAD:docs/harness/evolution-ledger.jsonl"], { cwd: dir, encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  valLines[valLines.length - 1].modelValidations.reverse();
  writeFileSync(ledgerPath, valLines.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  const validationReorderOnly = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(validationReorderOnly.code, 2);
  assert.deepEqual(JSON.parse(validationReorderOnly.stdout).uncoveredPaths, [utf8Path]);

  // CLI supersession via backdated --json-input must monotonically bump superseded entry's updatedAt
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: dir });
  const futureOld = JSON.parse(
    execFileSync("git", ["show", "HEAD:docs/harness/evolution-ledger.jsonl"], { cwd: dir, encoding: "utf8" })
      .trim()
      .split("\n")
      .find((line) => JSON.parse(line).id === "evl_runner_2"),
  );
  const backdatedPayload = join(dir, "backdated-supersede.json");
  writeFileSync(
    backdatedPayload,
    JSON.stringify({
      id: "evl_runner_backdated",
      targetKind: "harness_script",
      targetPaths: ["scripts/runner.mjs"],
      problemCluster: "runner-backdated",
      problemDescription: "验证回填历史时间 supersession 时被替代条目时间戳单调递增",
      rationale: "防止同步时因旧时间戳覆盖而撤销 supersession",
      predictedOutcome: "被替代条目 updatedAt 严格大于旧值",
      observedOutcome: "已校验",
      failureCase: { title: "backdated supersede", failureTrace: "updatedAt regressed" },
      evalContext: { model: "gemini-4-neon" },
      supersedes: ["evl_runner_2"],
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
    }),
    "utf8",
  );
  const backdatedRec = invoke(["record", "--json-input", backdatedPayload, "--json"], dir);
  assert.equal(backdatedRec.code, 0, backdatedRec.stderr);
  const supersededShow = invoke(["show", "evl_runner_2", "--json"], dir);
  assert.equal(supersededShow.code, 0, supersededShow.stderr);
  const supersededAfter = JSON.parse(supersededShow.stdout).entry;
  assert.equal(supersededAfter.status, "superseded");
  assert.ok(
    Date.parse(supersededAfter.updatedAt) > Date.parse(futureOld.updatedAt),
    `expected ${supersededAfter.updatedAt} > ${futureOld.updatedAt}`,
  );
  rmSync(backdatedPayload, { force: true });

  // --base validates staged paths against the staged index ledger even if the worktree ledger was reverted
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: dir });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  writeFileSync(join(dir, "scripts/runner.mjs"), "console.log('hi v3');\n", "utf8");
  execFileSync("git", ["add", "scripts/runner.mjs"], { cwd: dir });
  const recV3 = invoke(
    [
      "record",
      "--id",
      "evl_runner_3",
      "--target-kind",
      "harness_script",
      "--path",
      "scripts/runner.mjs",
      "--cluster",
      "runner-v3",
      "--problem",
      "v3 迭代验证 staged ledger",
      "--rationale",
      "验证 --base 按索引校验暂存改动",
      "--predicted",
      "通过 --base 校验",
      "--observed",
      "已覆盖",
      "--failure-title",
      "reverted worktree ledger",
      "--failure-trace",
      "base missed staged ledger",
      "--model",
      "gemini-4-neon",
      "--supersedes",
      "evl_runner_2",
    ],
    dir,
  );
  assert.equal(recV3.code, 0, recV3.stderr);
  execFileSync("git", ["add", "docs/harness/evolution-ledger.jsonl"], { cwd: dir });
  // Revert ONLY the working-tree ledger file while preserving the staged index ledger (:0:)
  writeFileSync(
    ledgerPath,
    execFileSync("git", ["show", "HEAD:docs/harness/evolution-ledger.jsonl"], { cwd: dir, encoding: "utf8" }),
    "utf8",
  );
  const baseStagedLedgerPass = invoke(["check-diff", "--base", baseSha, "--strict", "--json"], dir);
  assert.equal(baseStagedLedgerPass.code, 0, baseStagedLedgerPass.stderr);
  assert.deepEqual(JSON.parse(baseStagedLedgerPass.stdout).coveredBy, { "scripts/runner.mjs": ["evl_runner_3"] });

  // Diverged base branch: --base uses merge-base(base, HEAD) so commits on base branch do NOT taint PR coverage
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: dir });
  const mainBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-q", "-b", "feature/diverged-pr"], { cwd: dir });
  writeFileSync(join(dir, "src/pr-only.ts"), "export const pr = 1;\n", "utf8");
  execFileSync("git", ["add", "src/pr-only.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "pr non-governed change"], { cwd: dir });
  execFileSync("git", ["checkout", "-q", mainBranch], { cwd: dir });
  writeFileSync(join(dir, "scripts/main-only-governed.mjs"), "console.log('main');\n", "utf8");
  execFileSync("git", ["add", "scripts/main-only-governed.mjs"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "main diverged governed file"], { cwd: dir });
  execFileSync("git", ["checkout", "-q", "feature/diverged-pr"], { cwd: dir });
  const divergedRes = invoke(["check-diff", "--base", mainBranch, "--strict", "--json"], dir);
  assert.equal(divergedRes.code, 0, divergedRes.stderr);
  assert.deepEqual(JSON.parse(divergedRes.stdout).governedPaths, []);
  execFileSync("git", ["checkout", "-q", mainBranch], { cwd: dir });
  execFileSync("git", ["branch", "-q", "-D", "feature/diverged-pr"], { cwd: dir });

  // Missing common ancestor (e.g., shallow clone / orphan history) fails explicitly instead of falling back to target tip
  execFileSync("git", ["checkout", "-q", "--orphan", "feature/orphan-branch"], { cwd: dir });
  execFileSync("git", ["rm", "-rf", "-q", "."], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "orphan\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "orphan root"], { cwd: dir });
  const orphanBaseErr = invoke(["check-diff", "--base", mainBranch, "--strict", "--json"], dir);
  assert.equal(orphanBaseErr.code, 1);
  assert.match(orphanBaseErr.stderr, /merge-base/);
  execFileSync("git", ["checkout", "-q", mainBranch], { cwd: dir });
  execFileSync("git", ["branch", "-q", "-D", "feature/orphan-branch"], { cwd: dir });

  // Renaming a governed file into a non-governed directory still flags the governed source removal via --no-renames
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: dir });
  execFileSync("git", ["mv", "scripts/runner.mjs", "src/moved-runner.mjs"], { cwd: dir });
  const renameOutOfGoverned = invoke(["check-diff", "--staged", "--strict", "--json"], dir);
  assert.equal(renameOutOfGoverned.code, 2);
  assert.deepEqual(JSON.parse(renameOutOfGoverned.stdout).uncoveredPaths, ["scripts/runner.mjs"]);

  // Empty/invalid CLI flags must be rejected explicitly on a clean valid ledger (assert exact full stderr strings)
  execFileSync("git", ["reset", "--hard", "-q", "HEAD"], { cwd: dir });
  const assertFlagRejected = (args, expectedMessage) => {
    const res = invoke(args, dir);
    assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}, got ${res.code}`);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr, `错误：${expectedMessage}\n`);
  };
  assertFlagRejected(["check-diff", "--base", "", "--strict"], "--base 不能为空白值");
  assertFlagRejected(["check-diff", "--base", "   ", "--strict"], "--base 不能为空白值");
  assertFlagRejected(["check-diff", "--paths", "", "--strict"], "--paths 不能为空白值");
  assertFlagRejected(["check-diff", "--paths", "scripts/runner.mjs,,", "--strict"], "--paths 包含空项");
  assertFlagRejected(["check-diff", "--path", "  ", "--strict"], "--path 不能为空白值");
  assertFlagRejected(["check-diff", "--file", "", "--staged", "--strict"], "--file 不能为空白值");
  assertFlagRejected(["query", "--status", ""], "--status 不能为空白值");
  assertFlagRejected(["query", "--path", "  "], "--path 不能为空白值");
  assertFlagRejected(["query", "--target-model", ""], "--target-model 不能为空白值");
  assertFlagRejected(["conflicts", "--target-model", "  "], "--target-model 不能为空白值");
  assertFlagRejected(["conflicts", "--path", ""], "--path 不能为空白值");
  assertFlagRejected(["show", "   "], "用法: show <id>");
  assertFlagRejected(["show", "evl_runner_2", "unexpected_extra"], "用法: show <id>");
  assertFlagRejected(
    ["record", "--json-input", "dummy.json", "--supersedes", "evl_runner_1,,evl_runner_2"],
    "--json-input 不能与单字段选项 --supersedes 混用",
  );
  assertFlagRejected(
    ["record", "--json-input", "dummy.json", "--keep-superseded-active"],
    "--json-input 不能与单字段选项 --keep-superseded-active 混用",
  );

  // Unknown extra keys in JSONL are rejected consistently with TypeScript strict schema
  const extraKeyLine = JSON.stringify({ ...lines[0], unexpectedKey: true });
  writeFileSync(ledgerPath, extraKeyLine + "\n", "utf8");
  const badKeyQuery = invoke(["query", "--file", ledgerPath], dir);
  assert.equal(badKeyQuery.code, 1);
  assert.match(badKeyQuery.stderr, /未定义字段/);

  // Persisted JSONL line without id is rejected instead of minting a random ID per read
  const { id: _omittedId, ...withoutId } = lines[0];
  writeFileSync(ledgerPath, JSON.stringify(withoutId) + "\n", "utf8");
  const missingIdQuery = invoke(["query", "--file", ledgerPath], dir);
  assert.equal(missingIdQuery.code, 1);
  assert.match(missingIdQuery.stderr, /缺少必填字段：id/);
});
