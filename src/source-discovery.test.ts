import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { OpportunityStore } from "./server/autonomy.ts";
import { openDatabase } from "./server/db.ts";
import { SourceDiscovery } from "./server/source-discovery.ts";
import { LocalDemoExecutor } from "./server/workflow/executor.ts";
import { WorkflowService } from "./server/workflow/service.ts";

const project = "产品/问候示例";
const targetRepo = "owner/greeting";
const referenceRepo = "owner/reference";
const journalDay = "2026-11-20";
const journalQuote = "发布页的问候语应统一展示 OPC OS，并支持通过测试检查。";
const targetQuote = "当前的发布页只显示一条通用问候语，没有包含产品名称。";
const upstreamQuote = "上游模板给问候语加上产品名称，并在部署前检查文本内容。";
const extraJournalText = "这条无关的个人记录请留在本地。";
const draftTitle = "为发布页问候语添加 OPC OS 产品名";
const acceptance = "运行目标仓库的问候语测试，应读取并匹配带产品名的文本。";

function git(directory: string, ...args: string[]) {
  return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();
}

function makeRepo(path: string, name: string, files: Record<string, string>) {
  mkdirSync(path);
  git(path, "init", "-q");
  git(path, "remote", "add", "origin", `https://github.com/${name}.git`);
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(path, file), contents);
  git(path, "add", ".");
  git(path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
  return git(path, "rev-parse", "HEAD");
}

function fixture(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "opc-source-discovery-")));
  const workspace = join(directory, "workspace");
  const reference = join(directory, "reference");
  const journalDir = join(directory, "journal");
  const database = join(directory, "database.db");
  const configFile = join(directory, "discovery.json");
  mkdirSync(journalDir);
  writeFileSync(join(journalDir, `${journalDay}.md`), `# 每日复盘\n${journalQuote}\n${extraJournalText}\n`);
  const targetHead = makeRepo(workspace, targetRepo, {
    "README.md": targetQuote,
    "greeting.txt": "Hello there\n",
    "greeting.test.mjs": `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
test("greeting includes the product name", () => {
  assert.equal(readFileSync("greeting.txt", "utf8"), "Hello, OPC OS!\\n");
});`,
  });
  const referenceHead = makeRepo(reference, referenceRepo, { "README.md": upstreamQuote });
  const config = {
    journalDir,
    journalTerms: ["问候语"],
    projects: [{ project, repo: targetRepo, files: ["README.md"] }],
    references: [{ path: reference, repo: referenceRepo, files: ["README.md"] }],
    draftPlan: true,
  };
  writeFileSync(configFile, JSON.stringify(config));

  let db = openDatabase(database);
  const attemptRoot = join(directory, "attempts");
  const runner = (kind: "implement" | "review") => [process.execPath,
    fileURLToPath(new URL(`../scripts/workflow-demo-${kind}.mjs`, import.meta.url))];
  const start = () => {
    const workflow = new WorkflowService(db, {
      workspace, projectWorkspaces: { [project]: workspace }, attemptRoot,
      boardUrl: "http://localhost", backendKey: "source-discovery-test",
      implement: runner("implement"), review: runner("review"),
    }, new LocalDemoExecutor(attemptRoot));
    return { db, workflow, opportunities: new OpportunityStore(db, workflow) };
  };
  const restart = () => {
    db.close();
    db = openDatabase(database);
    return start();
  };
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { ...start(), restart, configFile, config, workspace, reference, targetHead, referenceHead, journalDir };
}

type DiscoveryInput = Parameters<NonNullable<ConstructorParameters<typeof SourceDiscovery>[3]>>[0];

function propose(input: DiscoveryInput) {
  const target = input.targets.find(item => item.project === project);
  const source = input.sources.find(item => item.id.startsWith("journal:"));
  assert.ok(target);
  assert.ok(source);
  return { candidate: {
    project, sourceId: source.id, sourceQuote: journalQuote,
    targetEvidenceId: target.evidence[0].id, targetQuote,
    title: draftTitle,
    rationale: "发布页需要统一显示产品名称，目标仓库的通用文本可以小范围替换。",
    acceptance,
  } };
}

test("资料预览只读，带原文候选可复核、重启去重并在审批后隔离实现与评审", async t => {
  const setup = fixture(t);
  const { configFile, workspace, reference, targetHead, referenceHead } = setup;
  let { db, opportunities, workflow } = setup;
  let modelCalls = 0;
  const model = async (input: DiscoveryInput) => {
    modelCalls++;
    assert.deepEqual(input.targets.map(item => [item.project, item.repo]), [[project, targetRepo]]);
    assert.deepEqual(input.sources.map(item => item.text), [journalQuote, upstreamQuote]);
    assert.equal(input.sources[1].reference, `https://github.com/${referenceRepo}/blob/${referenceHead}/README.md`);
    assert.equal(input.targets[0].evidence[0].text, targetQuote);
    assert.doesNotMatch(JSON.stringify(input), new RegExp(extraJournalText));
    return propose(input);
  };
  const discovery = new SourceDiscovery(db, opportunities, configFile, model);
  writeFileSync(join(reference, "README.md"), "未提交的上游工作区内容");
  const draft = await discovery.scan(true);
  assert.equal(draft.status, "preview");
  assert.equal(draft.candidate?.project, project);
  const evidence = [`daily-review-learning/${journalDay}.md#L2`, `https://github.com/${targetRepo}/blob/${targetHead}/README.md`];
  assert.deepEqual(draft.candidate?.evidence, evidence);
  assert.equal(opportunities.list().opportunities.length, 0);
  assert.equal(workflow.list().length, 0);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='opc_source_discovery'").get(), undefined);

  const scan = await discovery.scan();
  assert.equal(scan.status, "plan");
  assert.ok(scan.runId);
  const runId = scan.runId;
  let run = workflow.get(runId);
  assert.equal(opportunities.list().opportunities.length, 1);
  assert.equal(run.workspace, workspace);
  assert.equal(run.request.projectKey, project);
  assert.equal(run.request.goal, draftTitle);
  assert.ok(run.request.context.includes(acceptance));
  assert.ok(evidence.every(reference => run.request.constraints.some(item => item.includes(reference))));
  assert.equal(run.summary.phase, "planning");
  assert.equal(run.summary.turn, "human");
  await workflow.tick();
  assert.equal(workflow.get(runId).attempts.length, 0);

  ({ db, opportunities, workflow } = setup.restart());
  const restarted = new SourceDiscovery(db, opportunities, configFile, model);
  assert.deepEqual(await restarted.scan(), { status: "unchanged" });
  assert.equal(modelCalls, 2);
  assert.equal(opportunities.list().opportunities.length, 1);
  assert.equal(workflow.list().length, 1);

  run = workflow.get(runId);
  const plan = run.cards.find(card => card.kind === "plan" && card.status === "open");
  assert.ok(plan);
  workflow.decide(runId, { cardId: plan.id, revision: plan.revision, action: "approve" }, "test-founder");
  const deadline = Date.now() + 5000;
  while (run.summary.phase !== "acceptance" && Date.now() < deadline) {
    await workflow.tick();
    run = workflow.get(runId);
    assert.ok(run.attempts.every(attempt => attempt.state !== "failed"), JSON.stringify(run.attempts));
    await delay(25);
  }
  assert.equal(run.summary.phase, "acceptance");
  assert.deepEqual(run.attempts.map(attempt => [attempt.nodeId, attempt.state]), [["implement", "succeeded"], ["review", "succeeded"]]);
  assert.notEqual(run.attempts[0].worktree, run.attempts[1].worktree);
  assert.match(run.attempts[0].evidence?.patch ?? "", /\+Hello, OPC OS!/);
  assert.equal(run.attempts[1].evidence?.patch, "");
  assert.equal(readFileSync(join(workspace, "greeting.txt"), "utf8"), "Hello there\n");
  assert.equal(git(workspace, "rev-parse", "HEAD"), targetHead);
  const final = run.cards.find(card => card.kind === "final" && card.status === "open");
  assert.ok(final);
  workflow.decide(runId, { cardId: final.id, revision: final.revision, action: "approve" }, "test-founder");
  assert.equal(workflow.get(runId).summary.phase, "complete");
});

test("资料发现拒绝模型编造的来源原文、目标仓库与目标原文", async t => {
  const { db, opportunities, workflow, configFile, config } = fixture(t);
  for (const alternatives of [
    { sourceQuote: "这行由模型编造，没有出现在资料里。" },
    { project: "不存在/另一个仓库" },
    { targetQuote: "这行由模型编造，没有出现在基线仓库。" },
  ]) {
    const discovery = new SourceDiscovery(db, opportunities, configFile, async input => {
      const { candidate } = propose(input);
      return { candidate: { ...candidate, ...alternatives } };
    });
    await assert.rejects(discovery.scan(), { code: "source_discovery_evidence", status: 422 });
  }
  assert.equal(opportunities.list().opportunities.length, 0);
  assert.equal(workflow.list().length, 0);
  assert.equal(db.prepare("SELECT * FROM opc_source_discovery").all().length, 0);

  writeFileSync(configFile, JSON.stringify({ ...config, projects: [{ ...config.projects[0], project: "未绑定/仓库" }] }));
  const discovery = new SourceDiscovery(db, opportunities, configFile, async () => {
    assert.fail("未绑定工作区时应先阻止模型生成提案");
  });
  await assert.rejects(discovery.scan(true), { code: "source_discovery_workspace", status: 409 });
});

test("已采用的资料不重复提案，项目重新绑定也不能误派旧候选", async t => {
  const { db, opportunities, configFile, config, reference } = fixture(t);
  writeFileSync(configFile, JSON.stringify({ ...config, draftPlan: false }));
  const first = await new SourceDiscovery(db, opportunities, configFile, async input => propose(input)).scan();
  assert.equal(first.status, "queued");
  assert.ok(first.opportunityId);
  const next = new SourceDiscovery(db, opportunities, configFile, async input => {
    assert.ok(input.targets[0].usedSourceIds?.includes(input.sources[0].id));
    return { candidate: null };
  });
  assert.equal((await next.scan(true)).status, "no_candidate");

  const rebound = new OpportunityStore(db, new WorkflowService(db, {
    workspace: reference, projectWorkspaces: { [project]: reference }, attemptRoot: join(reference, "attempts"),
    boardUrl: "http://localhost", backendKey: "rebound", implement: ["fixture-implement"], review: ["fixture-review"],
  }, new LocalDemoExecutor(join(reference, "attempts"))));
  assert.throws(() => rebound.select(project), { code: "source_discovery_rebound", status: 409 });
  assert.deepEqual(rebound.advanceDispatch(first.opportunityId), { runId: null, status: "queue" });
  assert.match(rebound.projectInfo(project).problem ?? "", /本地目标已变更/);
});

test("资料发现按已排队和已选标题去重", async t => {
  const { db, opportunities, configFile, config } = fixture(t);
  writeFileSync(configFile, JSON.stringify({ ...config, draftPlan: false }));
  const manual = (sourceId: string, title: string) => opportunities.add({
    project, sourceId, kind: "feature", title,
    rationale: "来源提供了可复现的请求", evidence: ["fixture/README.md#request"],
  });
  manual("manual:schema-json", "Expose schema --json for CLI-Anything");
  manual("manual:describe-json", "Expose describe --json for CLI-Anything");
  assert.equal(opportunities.select(project)?.state, "selected");
  let seen: string[] = [];
  const scan = await new SourceDiscovery(db, opportunities, configFile, async input => {
    seen = input.targets[0]?.existingTitles ?? [];
    const { candidate } = propose(input);
    return { candidate: { ...candidate, title: "Expose --help --json for CLI-Anything" } };
  }).scan();
  assert.equal(scan.status, "no_candidate");
  assert.ok(seen.includes("Expose schema --json for CLI-Anything"));
  assert.ok(seen.includes("Expose describe --json for CLI-Anything"));
  assert.equal(opportunities.list().opportunities.length, 2);
});

test("排队达到上限后跳过提案，预览仍可生成", async t => {
  const { db, opportunities, configFile, config, journalDir } = fixture(t);
  writeFileSync(configFile, JSON.stringify({ ...config, draftPlan: false, maxQueuedPerProject: 1 }));
  const fresh = "问候语也可以通过 schema --json 输出给调用方。";
  let calls = 0;
  const discovery = new SourceDiscovery(db, opportunities, configFile, async input => {
    calls += 1;
    const source = input.sources.find(item => item.text.includes("schema --json"));
    if (!source) return propose(input);
    const { candidate } = propose(input);
    return { candidate: { ...candidate, sourceId: source.id, sourceQuote: fresh, title: "为问候语补充独立 JSON 说明文档" } };
  });
  const first = await discovery.scan();
  assert.equal(first.status, "queued");
  assert.equal(calls, 1);
  writeFileSync(join(journalDir, `${journalDay}.md`), `# 每日复盘\n${journalQuote}\n${fresh}\n`);
  assert.equal((await discovery.scan()).status, "no_candidate");
  assert.equal(calls, 1);
  const preview = await discovery.scan(true);
  assert.equal(preview.status, "preview");
  assert.equal(preview.candidate?.title, "为问候语补充独立 JSON 说明文档");
  assert.equal(calls, 2);
  assert.equal(opportunities.list().opportunities.length, 1);
});

test("autoSelect 开启自动选题并推进已排队候选", async t => {
  const { db, opportunities, configFile, config } = fixture(t);
  writeFileSync(configFile, JSON.stringify({ ...config, draftPlan: false }));
  const first = await new SourceDiscovery(db, opportunities, configFile, async input => propose(input)).scan();
  assert.equal(first.status, "queued");
  assert.equal(opportunities.projectInfo(project).enabled, false);
  writeFileSync(configFile, JSON.stringify({ ...config, draftPlan: false, autoSelect: true }));
  const second = await new SourceDiscovery(db, opportunities, configFile, async () => ({ candidate: null })).scan();
  assert.equal(second.status, "no_candidate");
  assert.equal(opportunities.projectInfo(project).enabled, true);
  const item = opportunities.list().opportunities.find(row => row.id === first.opportunityId);
  assert.equal(item?.state, "selected");
  assert.ok(item?.runId);
});

test("原文核对接受 Markdown 和标点差异，仍拒绝编造引用", async t => {
  const { db, opportunities, configFile } = fixture(t);
  const accepted = await new SourceDiscovery(db, opportunities, configFile, async input => {
    const { candidate } = propose(input);
    return { candidate: {
      ...candidate,
      sourceQuote: `“**${journalQuote}**”`,
      targetQuote: `\`${targetQuote}\``,
    } };
  }).scan(true);
  assert.equal(accepted.status, "preview");
  assert.equal(accepted.candidate?.title, draftTitle);
  await assert.rejects(new SourceDiscovery(db, opportunities, configFile, async input => {
    const { candidate } = propose(input);
    return { candidate: { ...candidate, sourceQuote: "“**这行由模型编造，没有出现在资料里。**”" } };
  }).scan(true), { code: "source_discovery_evidence", status: 422 });
  assert.equal(opportunities.list().opportunities.length, 0);
});
