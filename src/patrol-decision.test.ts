import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import { ProductDepartment } from "./domains/product/index.ts";
import { StrategyDepartment } from "./domains/strategy/index.ts";
import { OpcKernel } from "./kernel/index.ts";
import { OpportunityStore } from "./server/autonomy.ts";
import { HomeRoomBridge } from "./server/home-room.ts";
import { ApiError, openStore } from "./server/logic.ts";
import { patrolAlertFingerprint, TaskPlanningStore } from "./server/task-planning.ts";
import { addZoomRoutes } from "./server/zoom-http.ts";
import { ZoomStore } from "./server/zoom.ts";

function fixture() {
  const db = new DatabaseSync(":memory:");
  const kernel = new OpcKernel(db);
  const tasks = new TaskPlanningStore(db);
  new ProductDepartment({ kernel, taskPlanning: tasks, strategy: new StrategyDepartment(kernel) });
  const first = tasks.createTask({ project: "巡检项目", title: "第一次构建失败", status: "failed" });
  const second = tasks.createTask({ project: "巡检项目", title: "第二次构建失败", status: "failed" });
  const report = tasks.runPatrol();
  const [packet] = kernel.decisions.list({status: "pending"});
  assert.ok(packet);
  assert.equal(packet.actionBlockReason, undefined);
  return { db, kernel, tasks, first, second, packet, report };
}

test("task changes after a founder opens a patrol block the single and batch handlers before any task is changed", async t => {
  const { db, kernel, tasks, first, second, packet } = fixture();
  t.after(() => db.close());
  // A new attempt can fail again with exactly the same status and project.
  db.prepare("UPDATE opc_planning_tasks SET updated_at='2030-01-01T00:00:00.000Z' WHERE id=?").run(second.id);
  const reason = kernel.decisions.get(packet.id)?.actionBlockReason;
  assert.ok(reason?.includes(second.title));
  assert.equal(kernel.decisions.list({ status: "pending" })[0].actionBlockReason, reason);
  await assert.rejects(kernel.decisions.resolve(packet.id, { optionId: "archive", expectedUpdatedAt: packet.updatedAt }),
    {status: 409, code: "decision_action_blocked", message: reason});
  const batch = await kernel.decisions.batchResolve({ ids: [packet.id], action: "recommended" });
  assert.equal(batch.failedCount, 1);
  assert.equal(batch.results[0].reason, reason);
  assert.equal(kernel.decisions.get(packet.id)?.status, "pending");
  assert.equal(tasks.getTask(first.id).status, "failed");
  assert.equal(tasks.getTask(second.id).status, "failed");
  assert.equal(kernel.events.list({topic: "product.feature_ready"}).length, 0);
});

test("unique legacy scope can act, while extra reports, crossed ids, extraneous task ids and moved tasks block action", async t => {
  const { db, kernel, tasks, first, packet, report } = fixture();
  t.after(() => db.close());
  const setOptions = db.prepare("UPDATE opc_decision_packets SET options_json=? WHERE id=?");
  const legacy = packet.options.map(o => ({...o, payload: {taskIds: o.payload?.taskIds}}));
  setOptions.run(JSON.stringify(legacy), packet.id);
  // Historical packets predate both the exact run ID and the fingerprint.
  db.prepare("UPDATE opc_decision_packets SET tags_json=? WHERE id=?")
    .run(JSON.stringify(packet.tags.filter(tag => !tag.startsWith("fp:"))), packet.id);
  assert.equal(kernel.decisions.get(packet.id)?.actionBlockReason, undefined);
  // A new report owns the same daily pending packet. Exact source IDs disambiguate the two runs.
  const secondReport = tasks.runPatrol();
  const exact = kernel.decisions.get(packet.id)!;
  assert.equal(exact.options[0].payload?.patrolRunId, secondReport.id);
  assert.equal(exact.actionBlockReason, undefined);
  setOptions.run(JSON.stringify(legacy), packet.id);
  assert.ok(kernel.decisions.get(packet.id)?.actionBlockReason);
  await assert.rejects(kernel.decisions.resolve(packet.id, {optionId: "snooze"}), {code: "decision_action_blocked"});
  const changed = exact.options.map((o, i) => i === 0 ? {...o, payload: {...o.payload, patrolRunId: report.id}} : o);
  setOptions.run(JSON.stringify(changed), packet.id);
  assert.ok(kernel.decisions.get(packet.id)?.actionBlockReason);
  const enlarged = exact.options.map(o => ({...o, payload: {...o.payload, taskId: "unrelated"}}));
  setOptions.run(JSON.stringify(enlarged), packet.id);
  assert.ok(kernel.decisions.get(packet.id)?.actionBlockReason);
  setOptions.run(JSON.stringify(exact.options), packet.id);
  db.prepare("UPDATE opc_planning_tasks SET project='别的项目' WHERE id=?").run(first.id);
  assert.ok(kernel.decisions.get(packet.id)?.actionBlockReason);
  db.prepare("UPDATE opc_planning_tasks SET project=?, status='todo' WHERE id=?").run(first.project, first.id);
  assert.ok(kernel.decisions.get(packet.id)?.actionBlockReason);
  db.prepare("UPDATE opc_planning_tasks SET status='failed' WHERE id=?").run(first.id);
  const settled = await kernel.decisions.resolve(packet.id, {optionId: "requeue", expectedUpdatedAt: exact.updatedAt});
  assert.equal(settled.status, "approved");
  assert.equal(settled.actionBlockReason, undefined);
  assert.equal(tasks.getTask(first.id).status, "todo");
});

test("exact decision GET authenticates, returns the requested packet, and keeps the policy route distinct", async t => {
  const {db, kernel, packet} = fixture();
  t.after(() => db.close());
  const app = new Hono();
  kernel.registerRoutes(app, c => {
    if (!c.req.header("authorization")) throw new ApiError(401, "unauthorized", "请登录");
    return {id: "founder", name: "founder"};
  });
  app.onError((err, c) => c.json({error: err.message}, err instanceof ApiError && err.status === 404 ? 404 : 401));
  const path = "/api/opc/kernel/decisions/";
  const headers = {authorization: "test"};
  assert.equal((await app.request(path + packet.id)).status, 401);
  assert.equal((await (await app.request(path + packet.id, {headers})).json()).packet.id, packet.id);
  assert.ok((await (await app.request(path + "policy", {headers})).json()).policy);
  assert.equal((await app.request(path + "missing", {headers})).status, 404);
});

test("batch actions keep the revision actually selected when a fresh patrol reuses the same pending packet id", async t => {
  const {db, kernel, tasks, packet} = fixture();
  t.after(() => db.close());
  const newTask = tasks.createTask({ project: "巡检项目", title: "新的告警范围", status: "failed" });
  tasks.runPatrol();
  const next = kernel.decisions.get(packet.id)!;
  assert.equal(next.actionBlockReason, undefined);
  assert.notEqual(packet.updatedAt, next.updatedAt);
  const request = {ids: [packet.id], action: "reject" as const};
  const stale = await kernel.decisions.batchResolve({...request, expectedUpdatedAtById: {[packet.id]: packet.updatedAt}});
  assert.equal(stale.skippedCount, 1);
  assert.match(stale.results[0].reason || "", /内容已有更新/);
  assert.equal(tasks.getTask(newTask.id).status, "failed");
  const current = await kernel.decisions.batchResolve({...request, expectedUpdatedAtById: {[packet.id]: next.updatedAt}});
  assert.equal(current.resolvedCount, 1);
  assert.equal(tasks.getTask(newTask.id).status, "archived");
});

test("patrol fingerprints ignore alert order and duplicates and reflect task status and reason", () => {
  const failed = { taskId: "a", status: "failed", reason: "failed" } as const;
  const stale = { taskId: "b", status: "todo", reason: "stale" } as const;
  const alerts = [failed, stale];
  const fp = patrolAlertFingerprint(alerts);
  assert.match(fp, /^[0-9a-f]{12}$/);
  assert.equal(patrolAlertFingerprint([stale, failed, stale]), fp);
  assert.notEqual(patrolAlertFingerprint([failed]), fp);
  assert.notEqual(patrolAlertFingerprint([failed, { ...stale, status: "in_progress" }]), fp);
  assert.notEqual(patrolAlertFingerprint([{ ...failed, reason: "stale" }, stale]), fp);
});

test("same-day patrols record every run and send only changed alert sets to Zoom", t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T01:00:00.000Z") });
  const store = openStore(":memory:", { pgUrl: "" });
  const { db } = store;
  t.after(() => db.close());
  const { taskPlanning, company } = addZoomRoutes(new Hono(), store, {
    opportunities: new OpportunityStore(db),
    homeRooms: new HomeRoomBridge(store),
    user: () => store.localUser(),
  });
  const registerZoomTask = t.mock.method(ZoomStore.prototype, "register");
  const questions = db.prepare("SELECT id, event_key, body FROM zoom_messages WHERE kind='question' ORDER BY seq");
  const ageTask = db.prepare("UPDATE opc_planning_tasks SET updated_at=? WHERE id=?");
  for (let i = 0; i < 8; i++) {
    const task = taskPlanning.createTask({ project: "待办项目", title: `滞留任务 ${i + 1}`, status: "todo" });
    ageTask.run("2026-11-30T05:00:00.000Z", task.id);
  }
  const failed = taskPlanning.createTask({ project: "构建项目", title: "构建异常", status: "failed" });

  const first = taskPlanning.runPatrol({ notifyZoom: true });
  const fp = patrolAlertFingerprint(first.alerts);
  const [message] = questions.all();
  const [packet] = company.kernel.decisions.list({ status: "pending" });
  assert.equal(first.notifiedZoom, true);
  assert.equal(first.staleCount, 8);
  assert.equal(message?.event_key, `patrol-report-2026-12-11-${fp}`);
  assert.match(String(message.body).split("\n")[1], /构建异常/);
  assert.equal(String(message.body).match(/滞留任务 \d+/g)?.length, 7);
  assert.ok(packet?.tags.includes(`fp:${fp}`));
  assert.match(packet.backgroundSummary, /2\s*个项目/);
  assert.match(packet.backgroundSummary.split("\n")[2], new RegExp(failed.title));

  t.mock.timers.tick(6 * 60 * 60 * 1000);
  const repeated = taskPlanning.runPatrol({ notifyZoom: true });
  assert.equal(repeated.notifiedZoom, false);
  assert.equal(repeated.staleTasks[0].staleDays, first.staleTasks[0].staleDays + 1);
  assert.equal(patrolAlertFingerprint(repeated.alerts), fp);
  assert.equal(registerZoomTask.mock.callCount(), 1);
  assert.deepEqual(questions.all(), [message]);
  assert.deepEqual(taskPlanning.listPatrolHistory().map(({ id, notifiedZoom }) => [id, notifiedZoom]), [
    [repeated.id, false],
    [first.id, true],
  ]);
  assert.equal(company.kernel.decisions.get(packet.id)?.updatedAt, packet.updatedAt);

  const forced = taskPlanning.runPatrol({ notifyZoom: true, forceNotify: true });
  assert.equal(forced.notifiedZoom, true);
  assert.equal(registerZoomTask.mock.callCount(), 2);
  assert.deepEqual(questions.all(), [message]);

  const added = taskPlanning.createTask({ project: "构建项目", title: "新增构建异常", status: "failed" });
  const changed = taskPlanning.runPatrol({ notifyZoom: true });
  const changedFp = patrolAlertFingerprint(changed.alerts);
  const next = company.kernel.decisions.get(packet.id);
  assert.equal(changed.notifiedZoom, true);
  assert.notEqual(changedFp, fp);
  assert.equal(questions.all().length, 2);
  assert.equal(questions.all()[1].event_key, `patrol-report-2026-12-11-${changedFp}`);
  assert.ok(next && next.tags.includes(`fp:${changedFp}`));
  assert.notEqual(next.updatedAt, packet.updatedAt);
  assert.ok((next.options[0].payload?.taskIds as string[]).includes(added.id));

  const stillChanged = taskPlanning.runPatrol({ notifyZoom: true });
  assert.equal(stillChanged.notifiedZoom, false);
  assert.equal(registerZoomTask.mock.callCount(), 3);

  taskPlanning.updateStatus(added.id, "archived");
  const reverted = taskPlanning.runPatrol({ notifyZoom: true });
  assert.equal(reverted.notifiedZoom, true);
  assert.equal(patrolAlertFingerprint(reverted.alerts), fp);
  assert.equal(registerZoomTask.mock.callCount(), 4);
  assert.equal(questions.all().length, 2);
  assert.deepEqual(questions.all()[0], message);

  t.mock.timers.tick(24 * 60 * 60 * 1000);
  const nextDay = taskPlanning.runPatrol({ notifyZoom: true });
  assert.equal(nextDay.notifiedZoom, true);
  assert.equal(questions.all()[2]?.event_key, `patrol-report-2026-12-12-${fp}`);
});

test("identical patrol decisions keep their revision and stay superseded", async t => {
  const { db, kernel, tasks, packet } = fixture();
  t.after(() => db.close());
  tasks.runPatrol();
  const repeated = kernel.decisions.get(packet.id);
  assert.equal(repeated?.updatedAt, packet.updatedAt);
  assert.deepEqual(repeated?.options, packet.options);
  assert.equal(kernel.events.list({ topic: "decision.proposed" }).length, 1);

  const superseded = kernel.decisions.supersede(packet.id, { expectedUpdatedAt: packet.updatedAt });
  tasks.runPatrol();
  assert.deepEqual(kernel.decisions.get(packet.id), superseded);
  assert.deepEqual(kernel.decisions.list({ status: "all" }).map(({ id }) => id), [packet.id]);
  assert.equal(kernel.events.list({ topic: "decision.proposed" }).length, 1);
});

test("new patrol scope opens a decision when the previous scope was snoozed", async t => {
  const { db, kernel, tasks, packet } = fixture();
  t.after(() => db.close());
  await kernel.decisions.resolve(packet.id, { optionId: "snooze" });
  const added = tasks.createTask({ project: "巡检项目", title: "暂缓后新增失败", status: "failed" });
  const report = tasks.runPatrol();
  const [next] = kernel.decisions.list({ status: "pending" });
  assert.ok(next?.tags.includes(`fp:${patrolAlertFingerprint(report.alerts)}`));
  assert.notEqual(next.id, packet.id);
  assert.deepEqual(next.options[0].payload?.taskIds, [added.id]);
  tasks.runPatrol();
  assert.equal(kernel.decisions.get(next.id)?.updatedAt, next.updatedAt);
});
