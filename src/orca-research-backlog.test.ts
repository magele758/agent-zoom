import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ensureOrcaResearchBacklogTasks,
  ORCA_RESEARCH_BACKLOG_SPECS,
  ORCA_RESEARCH_DOC_PATH,
  PPENG_PROJECT,
} from "./server/orca-research-backlog.ts";
import type { PlanningTask } from "./task-planning-types.ts";

type BacklogStore = Parameters<typeof ensureOrcaResearchBacklogTasks>[0];
type TestStore = BacklogStore & { updateStatus(id: string, status: "archived"): unknown };

/** 轻量内存 store：仅实现 backlog 种子依赖的 listTasks / createTask，避免 strip-only 下加载带参数属性的真实 store。 */
function makeFakeStore(): TestStore {
  const rows: PlanningTask[] = [];
  return {
    listTasks: () => rows.map((r) => ({ ...r, subtasks: [], subtaskStats: { total: 0, done: 0 } })) as never,
    createTask: (input: Record<string, unknown>) => {
      const row = {
        id: `tsk_${rows.length + 1}`,
        parentId: null,
        dueAt: null,
        assigneeId: null,
        assigneeName: null,
        dependsOn: [],
        ...input,
      } as unknown as PlanningTask;
      rows.push(row);
      return row;
    },
    updateStatus: (id, status) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.status = status;
    },
  } as TestStore;
}

async function makeStore(): Promise<TestStore> {
  try {
    const [{ ProvidersStore }, { TaskPlanningStore }] = await Promise.all([
      import("./server/providers.ts"),
      import("./server/task-planning.ts"),
    ]);
    const db = new DatabaseSync(":memory:");
    return new TaskPlanningStore(db, new ProvidersStore(db), { listAgents: () => [] }) as unknown as TestStore;
  } catch (err) {
    // node --experimental-strip-types 不支持真实 store 的 TS 参数属性，回退内存 store；tsx 下走真实 SQLite。
    if ((err as { code?: string }).code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return makeFakeStore();
    throw err;
  }
}

function pipelineOf(metadata: Record<string, unknown>): Record<string, unknown> {
  return metadata.pipeline as Record<string, unknown>;
}

test("创建 P0/P1/P2 三项课题且字段完整", async () => {
  const store = await makeStore();
  const { created, existing } = ensureOrcaResearchBacklogTasks(store);
  assert.equal(created.length, 3);
  assert.equal(existing.length, 0);
  assert.deepEqual(
    created.map((t) => t.sourceRef),
    ["research:orca-memory-identity:p0", "research:orca-memory-identity:p1", "research:orca-memory-identity:p2"],
  );

  for (const task of created) {
    assert.equal(task.status, "todo");
    assert.equal(task.assigneeType, "human");
    assert.ok(task.title.length > 0 && task.description.length > 0);
    assert.ok(task.verifyCommand.length > 0);
    assert.ok(task.tags.includes("orca-research"));
    assert.equal(pipelineOf(task.metadata).autoQueue, false);
    assert.equal(task.metadata.researchDoc, ORCA_RESEARCH_DOC_PATH);
    assert.ok(task.description.includes(ORCA_RESEARCH_DOC_PATH));
  }
});

test("ppeng-agent-core 课题: complex、autoQueue=false 且内置能力评估门禁", async () => {
  const store = await makeStore();
  const { created } = ensureOrcaResearchBacklogTasks(store);
  const gated = created.filter((t) => t.project === PPENG_PROJECT);
  assert.equal(gated.length, 2);
  for (const task of gated) {
    const pipe = pipelineOf(task.metadata);
    assert.equal(pipe.complexity, "complex");
    assert.equal(pipe.riskTier, "high");
    assert.equal(pipe.autoQueue, false);
    assert.equal(task.metadata.evalGated, true);
    assert.match(task.description, /hflow rules check --repo <repo_path> --stage closeout\|release/);
    assert.match(task.description, /agent-eval\/runner\.mjs --mode fast --exit-on-fail --out/);
    assert.match(task.description, /禁止夜间自动队列盲跑/);
    assert.match(task.verifyCommand, /core-unit\.mjs/);
  }
  const p0 = created.find((t) => t.sourceRef?.endsWith(":p0"));
  assert.ok(p0);
  assert.notEqual(p0.project, PPENG_PROJECT);
});

test("ensureOrcaResearchBacklogTasks 幂等：重复调用不重复创建", async () => {
  const store = await makeStore();
  const first = ensureOrcaResearchBacklogTasks(store);
  const second = ensureOrcaResearchBacklogTasks(store);
  assert.equal(first.created.length, 3);
  assert.equal(second.created.length, 0);
  assert.deepEqual(
    second.existing.map((t) => t.id).sort(),
    first.created.map((t) => t.id).sort(),
  );
  const all = store.listTasks({ includeSubtasks: true }).filter((t) => t.sourceRef?.startsWith("research:orca-memory-identity:"));
  assert.equal(all.length, 3);

  // 已归档任务同样视为已存在
  store.updateStatus(first.created[0].id, "archived");
  assert.equal(ensureOrcaResearchBacklogTasks(store).created.length, 0);
});

test("规格常量与研究文档引用存在", () => {
  assert.equal(ORCA_RESEARCH_BACKLOG_SPECS.length, 3);
  assert.equal(new Set(ORCA_RESEARCH_BACKLOG_SPECS.map((s) => s.sourceRef)).size, 3);
  assert.ok(ORCA_RESEARCH_BACKLOG_SPECS.every((s) => s.evalGated === (s.project === PPENG_PROJECT)));

  const docUrl = new URL(`../${ORCA_RESEARCH_DOC_PATH}`, import.meta.url);
  assert.ok(existsSync(docUrl), `${ORCA_RESEARCH_DOC_PATH} 应存在`);
  const doc = readFileSync(docUrl, "utf8");
  for (const spec of ORCA_RESEARCH_BACKLOG_SPECS) {
    assert.ok(doc.includes(spec.sourceRef), `文档应引用 ${spec.sourceRef}`);
  }
  for (const keyword of ["SOUL.md", "MEMORY.md", "turnEnded", "deletion-suppression", "Prompt Cache"]) {
    assert.ok(doc.includes(keyword), `文档应包含 ${keyword}`);
  }
});
