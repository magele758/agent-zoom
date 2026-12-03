import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { scanOwnedLocalRepos, scoreRepoRelevance, TaskRepoMatcher } from "./server/task-repo-matcher.ts";

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "task-repo-matcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function repo(root: string, dir: string, files: Record<string, string> = {}, remote = `https://github.com/magele758/${dir}.git`): string {
  const path = join(root, dir);
  mkdirSync(join(path, ".git"), { recursive: true });
  writeFileSync(join(path, ".git/config"), `# fixture\n[remote "upstream"]\n  url = https://github.com/magele758/upstream.git\n[remote "origin"]\n  url = ${remote}\n`);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text);
  return path;
}

function patrolFixture(t: TestContext) {
  const root = tempRoot(t);
  const descriptions = {
    "agent-chatroom": "Shared agent CLI and workflow dashboard",
    "my-raw-agent-sdk": "Claude Code style multi-agent runtime with SkillEvaluator and harness",
    "herdr-flow": "Evidence anchors and team formation",
    "context-graph": "Versioned knowledge graph with supersede semantics",
    "agent-sandbox-microvm": "Isolated execution through microvm runtimes",
    "password-one": "Encrypted credential vault",
  };
  for (const [name, description] of Object.entries(descriptions)) {
    repo(root, name, {
      "package.json": JSON.stringify({ name, description, keywords: ["agent", "cli"] }),
      "README.md": `# ${name}\n\n${description}\n\n## Quick Start\n\nRun the agent CLI.`,
    });
  }
  const fallbackRepoPath = join(root, "agent-chatroom");
  return { root, fallbackRepoPath, matcher: new TaskRepoMatcher({ devRoots: [root], fallbackRepoPath }) };
}

test("scans depth one, checks origin owner, and prefers canonical clone directories", (t) => {
  const root = tempRoot(t);
  const fallback = repo(root, "agent-chatroom", {}, "https://github.com/other/agent-chatroom.git");
  repo(root, "workspace-alias", {}, "ssh://git@github.com/magele758/Herdr-Flow.git");
  repo(root, "hf", {}, "https://github.com/magele758/herdr-flow");
  const canonical = repo(root, "herdr-flow", {}, "git@github.com:MaGeLe758/herdr-flow.git");
  repo(root, "cloud-agent-version", {}, "git@github.com:magele758/ppeng-agent-core.git");
  repo(root, "ppeng-agent-core", {}, "git@github.com:magele758/ppeng-agent-core.git");
  repo(root, "long-alias", {}, "https://github.com/magele758/no-local-canonical");
  repo(root, "short", {}, "https://github.com/magele758/no-local-canonical");
  repo(root, "foreign", {}, "https://github.com/other/foreign.git");
  repo(root, "wrong-host", {}, "https://github.com.example.com/magele758/wrong-host.git");
  for (const dir of ["new-eval-aBc123", "new-fix", "new-audit-fixes", "new-remove-confirm", "new-wt-label",
    "new-model-arcitecture", "vibe-kanban", ".worktrees", ".private", "node_modules", "nested/child"]) repo(root, dir);
  mkdirSync(join(root, "not-a-repo"));

  const profiles = scanOwnedLocalRepos({ devRoots: [root, root, join(root, "missing")], fallbackRepoPath: join(fallback, ".") });
  assert.deepEqual(profiles.map((profile) => profile.name), ["agent-chatroom", "herdr-flow", "ppeng-agent-core", "short"]);
  assert.equal(profiles[0].isFallback, true);
  assert.equal(profiles[1].repoPath, canonical);
  assert.equal(profiles[1].remoteSlug, "MaGeLe758/herdr-flow");
  assert.deepEqual(scanOwnedLocalRepos({ devRoots: [root], ownedRemoteOwner: "OTHER" }).map((p) => p.name), ["agent-chatroom", "foreign"]);
});

test("builds compact profiles using manifest precedence and cleaned README metadata", (t) => {
  const root = tempRoot(t);
  const path = repo(root, "graphs", {
    "package.json": JSON.stringify({ name: "@demo/graph", description: "Durable 知识图谱", keywords: ["context graph", "supersede", 40] }),
    "README.md": `# Graphs\n\n[![badge](https://badges.example/build)](https://example.com)\n\n## 记忆编排\n\nRead [the guide](https://example.com/guide).\n${"x".repeat(9000)}\n## outside-budget`,
    "pyproject.toml": "[project]\ndescription = 'Ignored Python description'",
    "LICENSE": "license",
    "package-lock.json": "{}",
  }, "https://github.com/magele758/context-graph.git");
  mkdirSync(join(path, "sandbox"));
  mkdirSync(join(path, "node_modules"));
  repo(root, "python-profile", {
    "package.json": "definitely not JSON",
    "pyproject.toml": "[tool.some-table]\ndescription = 'not the project'\n[project]\ndescription = 'Quantitative market research'",
  });
  repo(root, "rust-profile", { "Cargo.toml": '[package]\nname = "rust-profile"\ndescription = "Isolated runtime"' });
  repo(root, "readme-profile", {
    "README_CN.md": "中文标题\n========\n\n[![build](badge.svg)](https://example.com)\n\n### 字幕\n\n音视频翻译与字幕工具。\n\n第二段。",
  });
  repo(root, "broken-profile", { "package.json": "null" });

  const profiles = new Map(scanOwnedLocalRepos({ devRoots: [root] }).map((profile) => [profile.name, profile]));
  const graph = profiles.get("graphs")!;
  assert.deepEqual(graph.aliases, ["graphs", "context-graph", "@demo/graph"]);
  assert.equal(graph.description, "Durable 知识图谱");
  for (const word of ["context graph", "supersede", "记忆编排", "知识图谱"]) assert.ok(graph.keywords?.includes(word), word);
  assert.ok(!graph.keywords?.includes("outside budget"));
  assert.equal(graph.readmeExcerpt?.length, 1200);
  assert.match(graph.readmeExcerpt!, /Read the guide/);
  assert.doesNotMatch(graph.readmeExcerpt!, /https?:|badge/);
  assert.deepEqual(graph.topEntries, ["README.md", "package.json", "pyproject.toml", "sandbox"]);
  assert.equal(profiles.get("python-profile")?.description, "Quantitative market research");
  assert.equal(profiles.get("rust-profile")?.description, "Isolated runtime");
  assert.equal(profiles.get("readme-profile")?.description, "音视频翻译与字幕工具。");
  assert.equal(profiles.get("broken-profile")?.description, "");
});

test("routes umbrella patrol tasks by English identifiers and Chinese phrases", (t) => {
  const { root, matcher } = patrolFixture(t);
  for (const [title, description, expected, term] of [
    ["Prompt/Skill/Harness/Eval 巡检", "修复 SkillEvaluator 快照与演化原因账本", "my-raw-agent-sdk", "SkillEvaluator"],
    ["hflow 子 Agent 汇总", "检查盲审的证据锚点", "herdr-flow", "hflow"],
    ["知识图谱中的 context-graph", "supersede 旧记忆", "context-graph", "context-graph"],
    ["microvm 沙箱隔离环境", "检查 sandbox 生命周期", "agent-sandbox-microvm", "microvm"],
    ["优化统一执行工作台", "完善四态看板的派发单入口", "agent-chatroom", "统一执行工作台"],
  ]) {
    const result = matcher.resolveForTask({ project: "opc-os", title, description });
    assert.equal(result.source, "content_match", title);
    assert.equal(result.repoPath, join(root, expected), title);
    assert.equal(result.candidates[0]?.name, expected, title);
    assert.ok(result.matchedTerms.includes(term), result.reason);
    assert.match(result.reason, /命中：/);
  }
  const fallback = matcher.resolveForTask({ project: "opc-os", title: "更新项目说明", description: "agent CLI app src test prompt model docs", sourceRef: "opc-os" });
  assert.equal(fallback.source, "fallback");
  assert.equal(fallback.repoPath, join(root, "agent-chatroom"));
  assert.deepEqual(fallback.matchedTerms, []);
  assert.ok(!fallback.candidates.some((candidate) => candidate.name === "agent-chatroom"));

  // Daily-review sibling checklist bullets in description must NOT hijack unrelated tasks!
  const polluted = matcher.resolveForTask({
    project: "opc-os",
    title: "检查飞书机器人 Webhook 的关键词配置",
    description: [
      "- [ ] **给本地 Skill / Harness 增加演化原因账本**：修复 SkillEvaluator 评测",
      "- [ ] **审计 microvm 沙箱隔离环境**：测试 sandbox 启动",
    ].join("\n"),
  });
  assert.equal(polluted.repoPath, join(root, "agent-chatroom"));
  assert.notEqual(polluted.repoName, "my-raw-agent-sdk");
});

test("score uses weighted evidence, damps shared terms, and only enables present domain hints", () => {
  const profiles = [
    { name: "a", repoPath: "/a", keywords: ["akshare", "shared", "agent"] },
    { name: "b", repoPath: "/b", keywords: ["shared", "agent"] },
  ];
  const score = (fields: Partial<Parameters<typeof scoreRepoRelevance>[0]>) =>
    scoreRepoRelevance({ project: "default", title: "", ...fields }, profiles);
  const scores = [score({ title: "akshare" }), score({ tags: ["akshare"] }), score({ sourceRef: "akshare" }), score({ description: "akshare" })]
    .map(([candidate]) => candidate.score);
  assert.ok(scores.every((value, i) => i === 0 || scores[i - 1] > value));
  assert.equal(score({ title: "akshare agent shared" })[0].name, "a");
  assert.ok(score({ title: "shared" })[0].score < 10);
  assert.deepEqual(score({ title: "agent CLI Prompt microvm hflow" }), []);

  const aliases = [{ name: "zoom-workspace", repoPath: "/alias", remoteSlug: "owner/special-plugin", aliases: ["distinct-component"] }];
  assert.equal(scoreRepoRelevance({ project: "default", title: "patch special plugin" }, aliases)[0].score, 30);
  assert.equal(scoreRepoRelevance({ project: "default", title: "patch", description: "distinct-component" }, aliases)[0].score, 14);
  assert.deepEqual(scoreRepoRelevance({ project: "default", title: "indistinct-componentise" }, aliases), []);

  const many = Array.from({ length: 8 }, (_, i) => ({ name: `repo-${i}`, repoPath: `/repos/${i}`, keywords: ["repository-specific"] }));
  assert.deepEqual(scoreRepoRelevance({ project: "default", title: "repository-specific" }, many).map((c) => c.name),
    ["repo-0", "repo-1", "repo-2", "repo-3", "repo-4", "repo-5"]);
});

test("explicit cwd wins before scanning, then an exact project outranks content", (t) => {
  const { root, fallbackRepoPath } = patrolFixture(t);
  let loads = 0;
  const matcher = new TaskRepoMatcher({ devRoots: [root], fallbackRepoPath, extraProfiles: () => { loads++; return []; } });
  const input = { project: "password-one", title: "hflow evidence anchors" };
  const explicit = matcher.resolveForTask({ ...input, explicitCwd: "  /tmp/manual  " });
  assert.deepEqual(explicit, {
    repoPath: "/tmp/manual", repoName: "manual", source: "explicit", reason: "已手动指定工作目录", matchedTerms: [], candidates: [],
  });
  assert.equal(loads, 0);
  for (const project of ["password-one", "MAGELE758/password-one"]) {
    const exact = matcher.resolveForTask({ ...input, project, explicitCwd: "   " });
    assert.equal(exact.repoPath, join(root, "password-one"));
    assert.equal(exact.source, "project_exact");
    assert.deepEqual(exact.matchedTerms, [project]);
    assert.equal(exact.candidates[0]?.name, "herdr-flow");
  }
  assert.equal(matcher.resolveForTask({ ...input, project: "unknown" }).repoName, "herdr-flow");
  const legacy = new TaskRepoMatcher({ devRoots: [root], resolveProjectPath: () => "/legacy/binding" });
  assert.equal(legacy.resolveForTask(input).repoPath, "/legacy/binding");
  assert.equal(legacy.resolveForTask({ project: "default", title: "更新文档" }).repoPath, fallbackRepoPath);
  const noProfiles = new TaskRepoMatcher({ devRoots: [], resolveProjectPath: () => "/legacy/binding" });
  assert.equal(noProfiles.resolveForTask({ project: "default", title: "更新文档" }).source, "fallback");
  assert.equal(noProfiles.resolveForTask({ project: "default", title: "更新文档" }).repoPath, "/legacy/binding");
});

test("merges profiles by resolved path and honors cache expiry and explicit refresh", (t) => {
  const root = tempRoot(t);
  const path = repo(root, "agent-chatroom", { "package.json": '{"name":"local-alias","keywords":["local-keyword"]}' });
  let calls = 0;
  const matcher = new TaskRepoMatcher({
    devRoots: [root],
    extraProfiles: () => [{ name: "enriched", repoPath: `${path}/../agent-chatroom`, keywords: [`remote-keyword-${++calls}`], isFallback: false }],
  });
  const [profile] = matcher.getProfiles();
  assert.equal(matcher.getProfiles().length, 1);
  assert.equal(calls, 1);
  assert.equal(profile.repoPath, path);
  assert.equal(profile.isFallback, true);
  assert.ok(profile.aliases?.includes("local-alias"));
  assert.deepEqual(profile.keywords, ["local-keyword", "remote-keyword-1"]);
  assert.deepEqual(matcher.refreshProfiles()[0].keywords, ["local-keyword", "remote-keyword-2"]);

  const noCache = new TaskRepoMatcher({ devRoots: [], cacheTtlMs: 0, extraProfiles: () => { calls++; return []; } });
  noCache.getProfiles();
  noCache.getProfiles();
  assert.equal(calls, 4);
});

test("prefers a near-tied non-fallback but keeps a clearly stronger fallback", () => {
  const matcher = new TaskRepoMatcher({ devRoots: [], extraProfiles: () => [
    { name: "fallback", repoPath: "/fallback", isFallback: true, keywords: ["workbench"] },
    { name: "specialist", repoPath: "/specialist", keywords: ["supervisor"] },
  ] });
  assert.equal(matcher.resolveForTask({ project: "default", title: "workbench supervisor specialist" }).repoName, "specialist");
  assert.equal(matcher.resolveForTask({ project: "default", title: "workbench supervisor" }).repoName, "specialist");
  const result = matcher.resolveForTask({ project: "default", title: "workbench fallback supervisor" });
  assert.equal(result.source, "content_match");
  assert.equal(result.repoName, "fallback");
});
