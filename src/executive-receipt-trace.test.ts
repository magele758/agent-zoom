import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import { OpportunityStore } from "./server/autonomy.ts";
import { ExecutiveReceiptTracer, type TraceTask } from "./server/executive-receipt-trace.ts";
import { HomeRoomBridge } from "./server/home-room.ts";
import { openStore } from "./server/logic.ts";
import { patrolAlertFingerprint } from "./server/task-planning.ts";
import { addZoomRoutes } from "./server/zoom-http.ts";
import { ZoomStore } from "./server/zoom.ts";
import type { ZoomMessage } from "./zoom-types.ts";

const day = "2026-11-24";
const observedUpdatedAt = "2026-11-23T02:00:00.000Z";
const original: ZoomMessage = {
  id: "question", taskId: "patrol-zoom", taskTitle: "巡检工单", origin: "external", kind: "question",
  source: "OPC OS · 后台巡检卫士", folder: "公司/巡检告警", at: day + "T00:03:12.810Z",
  body: "检查失败项并提交建议", pending: true, choices: ["已知悉"], action: { kind: "reply" },
};
const task: TraceTask = {
  id: "remote-task", targetBotId: "security", attempt: 1, input: "工单原文", status: "cancelled", result: "我先核对现场。",
  createdAt: day + "T00:03:15.000Z", updatedAt: day + "T00:04:00.000Z",
};
function options(taskIds: string[] = ["plan"], patrolRunId?: string) {
  return JSON.stringify(["requeue", "snooze", "archive"].map(id => ({
    id, label: id, handlerKey: "product.patrol_" + id, payload: { taskIds, patrolRunId },
  })));
}
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE stage_home_bindings(work_id TEXT, bot_id TEXT, connection TEXT, brief TEXT, receipt TEXT);
    CREATE TABLE stage_work(task_id TEXT, brief TEXT);
    CREATE TABLE opc_delegations(id TEXT,user_id TEXT,source_id TEXT,source TEXT,evidence TEXT,created_at TEXT,work_id TEXT);
    CREATE TABLE zoom_tasks(id TEXT,external_id TEXT,source TEXT,folder TEXT);
    CREATE TABLE zoom_messages(id TEXT,task_id TEXT,event_key TEXT,kind TEXT);
    CREATE TABLE opc_patrol_runs(id TEXT,created_at TEXT,alerts_json TEXT,notified_zoom INTEGER);
    CREATE TABLE opc_planning_tasks(id TEXT,title TEXT,project TEXT,status TEXT,latest_run_id TEXT,updated_at TEXT);
    CREATE TABLE opc_decision_packets(id TEXT,status TEXT,options_json TEXT,background_summary TEXT,domain TEXT,kind TEXT,dedupe_key TEXT);
    CREATE TABLE opc_home_chat_notices(connection TEXT,remote_room TEXT,remote_message_id TEXT,notice_key TEXT);
    CREATE TABLE workflow_runs(id TEXT,snapshot TEXT);
  `);
  db.prepare("INSERT INTO stage_home_bindings VALUES('work','security','home',?,?)").run(task.input, JSON.stringify({remoteId:task.id}));
  db.prepare("INSERT INTO stage_work VALUES('work',?)").run(JSON.stringify({title:"核查工单",goal:"排查失败原因",deliverable:"附证据"}));
  db.prepare("INSERT INTO opc_delegations VALUES('deleg','founder','question',?,'[]',?,'work')").run(
    JSON.stringify({id:"question",kind:"message",taskId:"patrol-zoom",title:"巡检工单"}), day + "T00:03:14.000Z");
  db.prepare("INSERT INTO zoom_tasks VALUES(?,?,?,?)").run(original.taskId,"patrol-" + day,original.source,original.folder);
  db.prepare("INSERT INTO zoom_messages VALUES(?,?,?,?)").run(original.id,original.taskId,"patrol-report-" + day + "-123","question");
  db.prepare("INSERT INTO opc_patrol_runs VALUES('ptr_abc',?,?,1)").run(day + "T00:03:12.792Z",
    JSON.stringify([{ taskId:"plan",title:"原始任务",project:"project",status:"failed",updatedAt:observedUpdatedAt }]));
  db.prepare("INSERT INTO opc_planning_tasks VALUES('plan','当前任务','project','todo','run-123',?)").run(observedUpdatedAt);
  db.prepare("INSERT INTO opc_decision_packets VALUES('dec-123','pending',?,'原始审批背景','product','patrol_alert',?)").run(options(),"product:patrol:" + day);
  return {db, trace: (source: ZoomMessage[] = [original]) => new ExecutiveReceiptTracer(db, "home", "founder", () => source)};
}

test("patrol receipt retains its request, partial result and exact historical decision after task state changes", () => {
  const {db,trace} = fixture();
  const result = trace().task(task);
  assert.equal(result.status, "cancelled");
  assert.equal(result.result, "我先核对现场。");
  assert.equal(result.request, original.body);
  assert.equal(result.background, "原始审批背景");
  assert.equal(result.purpose, "排查失败原因\n附证据");
  assert.deepEqual(result.evidence, []);
  assert.deepEqual(result.affectedTasks, [{ id:"plan",title:"当前任务",project:"project",status:"todo",observedStatus:"failed",latestRunId:"run-123" }]);
  assert.equal(result.origin?.workId, "work");
  assert.equal(result.origin?.delegationId, "deleg");
  assert.equal(result.origin?.patrolRunId, "ptr_abc");
  assert.equal(result.origin?.href, "#planning?tab=patrol");
  assert.equal(result.decisionId, "dec-123");
  assert.equal(result.decision?.actionable, false);
  db.exec("UPDATE opc_planning_tasks SET status='failed'");
  assert.equal(trace().task(task).decision?.actionable, true);
  db.prepare("UPDATE opc_planning_tasks SET updated_at=?").run(day + "T00:08:00.000Z");
  assert.equal(trace().task(task).decision?.actionable, false);
  db.exec("UPDATE opc_decision_packets SET status='approved'");
  const decided = trace().task(task);
  assert.equal(decided.decisionId, "dec-123");
  assert.equal(decided.decision?.actionable, false);
  db.close();
});

test("original patrol notifications carry verified scope and decision history without any Bot task", () => {
  const { db, trace } = fixture();
  db.exec("DELETE FROM stage_home_bindings; DELETE FROM opc_delegations");
  const forged = {...original, id: "forged"};
  const registration = {...original, id: "registration", kind: "task" as const};
  db.exec("UPDATE opc_decision_packets SET status='approved'");
  const entries = trace([original, forged, registration]).sourceTraces();
  assert.deepEqual(Object.keys(entries), [original.id]);
  const alert = entries[original.id];
  assert.equal(alert.status, "reported");
  assert.equal(alert.result, "");
  assert.equal(alert.origin?.messageId, original.id);
  assert.equal(alert.origin?.taskId, original.taskId);
  assert.equal(alert.origin?.patrolRunId, "ptr_abc");
  assert.equal(alert.affectedTasks[0].id, "plan");
  assert.equal(alert.affectedTasks[0].status, "todo");
  assert.equal(alert.decisionId, "dec-123");
  assert.equal(alert.decision?.status, "approved");
  assert.equal(alert.decision?.actionable, false);

  db.exec("INSERT INTO opc_patrol_runs SELECT 'ptr_def',created_at,alerts_json,notified_zoom FROM opc_patrol_runs WHERE id='ptr_abc'");
  const ambiguous = trace().sourceTraces()[original.id];
  assert.equal(ambiguous.origin?.messageId, original.id);
  assert.equal(ambiguous.origin?.patrolRunId, undefined);
  assert.deepEqual(ambiguous.affectedTasks, []);
  assert.equal(ambiguous.decisionId, undefined);
  db.prepare("UPDATE zoom_messages SET event_key=?").run("patrol-report-" + day + "-ptr_abc");
  db.prepare("UPDATE opc_decision_packets SET options_json=?").run(options(["plan"],"ptr_abc"));
  assert.equal(trace().sourceTraces()[original.id].decisionId, "dec-123");
  db.close();
});

test("multiple historical patrols, a different authoritative scope, and crossed patrol IDs never expose an action", () => {
  const {db,trace} = fixture();
  db.exec("INSERT INTO opc_patrol_runs SELECT 'ptr_def',created_at,alerts_json,notified_zoom FROM opc_patrol_runs WHERE id='ptr_abc'");
  const ambiguous = trace().task(task);
  assert.equal(ambiguous.decision, undefined);
  assert.equal(ambiguous.origin?.patrolRunId, undefined);
  db.prepare("UPDATE zoom_messages SET event_key=?").run("patrol-report-" + day + "-ptr_abc");
  db.prepare("UPDATE opc_decision_packets SET options_json=?").run(options(["wrong"],"ptr_abc"));
  assert.equal(trace().task(task).decision, undefined);
  db.prepare("UPDATE opc_decision_packets SET options_json=?").run(options(["plan"],"ptr_def"));
  assert.equal(trace().task(task).decision, undefined);
  db.prepare("UPDATE opc_decision_packets SET options_json=?").run(options(["plan"],"ptr_abc"));
  assert.equal(trace().task(task).decisionId, "dec-123");
  db.close();
});

test("tracing requires the same user, Bot, immutable brief, remote ID and connection and rejects mismatched delivery evidence", () => {
  const {db,trace} = fixture();
  const receipt = {...task, result:"请批准任务 dec-123", delivery:{taskId:"other",attempt:1,report:"wrong",artifacts:[{id:"bogus"}]}};
  const unbound = new ExecutiveReceiptTracer(db,"other-home","founder");
  for (const t of [unbound.task(receipt),new ExecutiveReceiptTracer(db,"home","other-user").task(receipt),
    trace().task({...receipt,id:"other-task"}),trace().task({...receipt,targetBotId:"other-bot"}),trace().task({...receipt,input:"different"})]) {
    assert.equal(t.origin, undefined);
    assert.equal(t.decision, undefined);
    assert.equal(t.result, receipt.result);
    assert.deepEqual(t.evidence, []);
  }
  const differentAttempt = trace().task({...receipt,delivery:{...receipt.delivery,taskId:task.id,attempt:2}});
  assert.equal(differentAttempt.result,receipt.result);
  assert.deepEqual(differentAttempt.evidence,[]);
  const authoritative = trace().task({...receipt,delivery:{...receipt.delivery,taskId:task.id,report:"证据核对完毕"}});
  assert.equal(authoritative.result,"证据核对完毕");
  assert.deepEqual(authoritative.evidence,["bogus"]);
  assert.equal(trace([]).task(task).origin?.kind,"delegation");
  assert.equal(trace([]).task(task).decision,undefined);
  db.close();
});

test("a room reply follows its actual room turn and stored notice; workflow options follow the identified card and revision", () => {
  const {db,trace} = fixture();
  const card: ZoomMessage = {...original, origin:"workflow",kind:"decision",id:"workflow:card:gate",taskId:"run",
    action:{kind:"decision",cardId:"gate",revision:3}};
  db.prepare("INSERT INTO workflow_runs VALUES('run',?)").run(JSON.stringify({cards:[{id:"gate",revision:3,status:"open"}]}));
  db.prepare("INSERT INTO opc_home_chat_notices VALUES('home','room','notice',?)").run(card.id);
  const user = {id:"notice",roomId:"room",sender:{type:"user"},text:"请核对",createdAt:task.createdAt!};
  const reply = {id:"bot-reply",roomId:"room",turnId:"turn",sender:{type:"bot"},text:"请批准",createdAt:task.updatedAt};
  const turns = [{id:"turn",roomId:"room",messageId:"notice"}];
  const result = trace([card]).room("room",reply,[user,reply],turns);
  assert.equal(result?.origin?.kind,"workflow");
  assert.equal(result?.decision?.id,"gate");
  assert.equal(result?.decision?.actionable,true);
  assert.equal(result?.requestedAt,user.createdAt);
  assert.equal(result?.result,reply.text);
  assert.equal(trace([card]).room("room",{...reply,turnId:"other"},[user,reply],turns),undefined);
  assert.equal(trace([card]).room("other",reply,[user,reply],turns),undefined);
  db.prepare("UPDATE workflow_runs SET snapshot=?").run(JSON.stringify({cards:[{id:"gate",revision:4,status:"open"}]}));
  assert.equal(trace([card]).room("room",reply,[user,reply],turns)?.decision?.actionable,false);
  db.close();
});

test("fingerprint patrol event_key resolves scope and decision even alongside other same-day patrol fingerprints", () => {
  const { db, trace } = fixture();
  db.exec("ALTER TABLE opc_decision_packets ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
  const alerts1 = [{ taskId: "plan", title: "原始任务", project: "project", status: "failed" as const, updatedAt: observedUpdatedAt, reason: "failed" as const }];
  const fp1 = patrolAlertFingerprint(alerts1);
  const alerts2 = [
    ...alerts1,
    { taskId: "plan-2", title: "第二项失败任务", project: "project", status: "failed" as const, updatedAt: observedUpdatedAt, reason: "failed" as const },
  ];
  const fp2 = patrolAlertFingerprint(alerts2);
  assert.notEqual(fp1, fp2);

  db.exec("UPDATE opc_planning_tasks SET status='failed' WHERE id='plan'");
  db.prepare("INSERT INTO opc_planning_tasks VALUES('plan-2','第二项失败任务','project','failed','run-456',?)").run(observedUpdatedAt);
  db.prepare("UPDATE opc_patrol_runs SET alerts_json=? WHERE id='ptr_abc'").run(JSON.stringify(alerts1));
  db.prepare("UPDATE zoom_messages SET event_key=? WHERE id=?").run(`patrol-report-${day}-${fp1}`, original.id);
  db.prepare("UPDATE opc_decision_packets SET options_json=?, tags_json=? WHERE id='dec-123'")
    .run(options(["plan"], "ptr_abc"), JSON.stringify(["patrol", `fp:${fp1}`, "failed"]));

  // Add a second same-day patrol run with a different fingerprint, a non-notified repeat of fp1, and a second Zoom message + packet.
  db.prepare("INSERT INTO opc_patrol_runs VALUES('ptr_other',?,?,1)").run(day + "T03:00:00.000Z", JSON.stringify(alerts2));
  db.prepare("INSERT INTO opc_patrol_runs VALUES('ptr_silent',?,?,0)").run(day + "T04:00:00.000Z", JSON.stringify(alerts1));
  const secondMsg: ZoomMessage = { ...original, id: "question-2", at: day + "T03:00:01.000Z" };
  db.prepare("INSERT INTO zoom_messages VALUES(?,?,?,?)").run(secondMsg.id, secondMsg.taskId, `patrol-report-${day}-${fp2}`, "question");
  db.prepare("INSERT INTO opc_decision_packets VALUES('dec-456','pending',?,'第二轮审批背景','product','patrol_alert',?,?)")
    .run(options(["plan", "plan-2"], "ptr_other"), "product:patrol:" + day, JSON.stringify(["patrol", `fp:${fp2}`, "failed"]));

  const taskTrace = trace([original, secondMsg]).task(task);
  assert.equal(taskTrace.origin?.patrolRunId, "ptr_abc");
  assert.equal(taskTrace.origin?.project, "project");
  assert.equal(taskTrace.decisionId, "dec-123");
  assert.equal(taskTrace.decision?.actionable, true);
  assert.deepEqual(taskTrace.affectedTasks.map(t => [t.id, t.status, t.observedStatus]), [["plan", "failed", "failed"]]);

  const sources = trace([original, secondMsg]).sourceTraces();
  assert.equal(sources[original.id]?.origin?.patrolRunId, "ptr_abc");
  assert.equal(sources[original.id]?.decisionId, "dec-123");
  assert.equal(sources[original.id]?.decision?.actionable, true);
  assert.equal(sources[secondMsg.id]?.origin?.patrolRunId, "ptr_other");
  assert.equal(sources[secondMsg.id]?.decisionId, "dec-456");
  assert.equal(sources[secondMsg.id]?.decision?.actionable, true);
  assert.deepEqual(sources[secondMsg.id]?.affectedTasks.map(t => t.id), ["plan", "plan-2"]);

  // Task state drift marks decision non-actionable while preserving scope and decision history.
  db.exec("UPDATE opc_planning_tasks SET status='todo' WHERE id='plan'");
  const drifted = trace([original, secondMsg]).task(task);
  assert.equal(drifted.decisionId, "dec-123");
  assert.equal(drifted.decision?.actionable, false);
  assert.equal(drifted.affectedTasks[0]?.status, "todo");
  db.close();
});

test("fingerprint forceNotify, fp tag matching, ambiguity fail-closed, and 12-digit legacy fallback behave safely", () => {
  const { db, trace } = fixture();
  db.exec("ALTER TABLE opc_decision_packets ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
  const alerts1 = [{ taskId: "plan", title: "原始任务", project: "project", status: "failed" as const, updatedAt: observedUpdatedAt, reason: "failed" as const }];
  const fp1 = patrolAlertFingerprint(alerts1);

  db.exec("UPDATE opc_planning_tasks SET status='failed' WHERE id='plan'");
  db.prepare("UPDATE opc_patrol_runs SET alerts_json=? WHERE id='ptr_abc'").run(JSON.stringify(alerts1));
  db.prepare("UPDATE zoom_messages SET event_key=? WHERE id=?").run(`patrol-report-${day}-${fp1}`, original.id);
  db.prepare("UPDATE opc_decision_packets SET options_json=?, tags_json=? WHERE id='dec-123'")
    .run(options(["plan"], "ptr_abc"), JSON.stringify(["patrol", `fp:${fp1}`, "failed"]));

  // forceNotify creates a later notified_zoom=1 run with the same fingerprint while the existing packet keeps ptr_abc + fp tag.
  db.prepare("INSERT INTO opc_patrol_runs VALUES('ptr_forced',?,?,1)").run(day + "T06:00:00.000Z", JSON.stringify(alerts1));
  const forcedTrace = trace().sourceTraces()[original.id];
  assert.equal(forcedTrace.origin?.patrolRunId, "ptr_forced");
  assert.equal(forcedTrace.decisionId, "dec-123");
  assert.equal(forcedTrace.decision?.actionable, true);

  // If the task changed between ptr_abc and ptr_forced, dec-123 still pins ptr_abc so actionable must be false.
  const laterUpdatedAt = day + "T05:30:00.000Z";
  db.prepare("UPDATE opc_planning_tasks SET updated_at=? WHERE id='plan'").run(laterUpdatedAt);
  db.prepare("UPDATE opc_patrol_runs SET alerts_json=? WHERE id='ptr_forced'")
    .run(JSON.stringify([{ ...alerts1[0], updatedAt: laterUpdatedAt }]));
  const staleForced = trace().sourceTraces()[original.id];
  assert.equal(staleForced.origin?.patrolRunId, "ptr_forced");
  assert.equal(staleForced.decisionId, "dec-123");
  assert.equal(staleForced.decision?.actionable, false);

  // Restore consistent updatedAt and verify ambiguous duplicate decision packets fail closed.
  db.prepare("UPDATE opc_planning_tasks SET updated_at=? WHERE id='plan'").run(observedUpdatedAt);
  db.prepare("UPDATE opc_patrol_runs SET alerts_json=? WHERE id='ptr_forced'").run(JSON.stringify(alerts1));
  db.prepare("INSERT INTO opc_decision_packets VALUES('dec-dup','pending',?,'重复审批','product','patrol_alert',?,?)")
    .run(options(["plan"], "ptr_forced"), "product:patrol:" + day, JSON.stringify(["patrol", `fp:${fp1}`, "failed"]));
  const dupDecision = trace().sourceTraces()[original.id];
  assert.equal(dupDecision.origin?.patrolRunId, "ptr_forced");
  assert.equal(dupDecision.affectedTasks.length, 1);
  assert.equal(dupDecision.decisionId, undefined);
  assert.equal(dupDecision.decision, undefined);

  // Unknown non-numeric 12-hex fingerprint fails closed even with a single audit and single packet on that day.
  db.exec("DELETE FROM opc_patrol_runs WHERE id='ptr_forced'; DELETE FROM opc_decision_packets WHERE id='dec-dup'");
  db.prepare("UPDATE zoom_messages SET event_key=? WHERE id=?").run(`patrol-report-${day}-deadbeefcafe`, original.id);
  const missingFp = trace().sourceTraces()[original.id];
  assert.equal(missingFp.origin?.patrolRunId, undefined);
  assert.deepEqual(missingFp.affectedTasks, []);
  assert.equal(missingFp.decisionId, undefined);

  // 12-digit numeric suffix with no matching fingerprint audit falls back cleanly to legacy single-audit behavior.
  db.prepare("UPDATE opc_decision_packets SET options_json=?, tags_json='[]' WHERE id='dec-123'").run(options(["plan"]));
  db.prepare("UPDATE zoom_messages SET event_key=? WHERE id=?").run(`patrol-report-${day}-012345678901`, original.id);
  const legacy12Digit = trace().sourceTraces()[original.id];
  assert.equal(legacy12Digit.origin?.patrolRunId, "ptr_abc");
  assert.equal(legacy12Digit.decisionId, "dec-123");
  assert.equal(legacy12Digit.decision?.actionable, true);
  db.close();
});

test("real patrol notification flow integrates zoom-http fingerprint event_key with ExecutiveReceiptTracer", t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T01:00:00.000Z") });
  const store = openStore(":memory:", { pgUrl: "" });
  const { db } = store;
  t.after(() => db.close());
  const { taskPlanning, company } = addZoomRoutes(new Hono(), store, {
    opportunities: new OpportunityStore(db),
    homeRooms: new HomeRoomBridge(store),
    user: () => store.localUser(),
  });
  const zoom = new ZoomStore(db);
  const failed1 = taskPlanning.createTask({ project: "构建项目", title: "失败任务 A", status: "failed" });
  const run1 = taskPlanning.runPatrol({ notifyZoom: true });
  const [packet1] = company.kernel.decisions.list({ status: "pending" });
  assert.ok(packet1);

  const trace1 = new ExecutiveReceiptTracer(db, "", store.localUser().id, () => zoom.messages()).sourceTraces();
  const [msg1Id] = Object.keys(trace1);
  assert.ok(msg1Id);
  assert.equal(trace1[msg1Id].origin?.patrolRunId, run1.id);
  assert.equal(trace1[msg1Id].decisionId, packet1.id);
  assert.equal(trace1[msg1Id].decision?.actionable, true);
  assert.deepEqual(trace1[msg1Id].affectedTasks.map(item => item.id), [failed1.id]);

  // Second patrol run with changed scope on the same day produces a second fingerprint message; both messages keep verified affectedTasks.
  const failed2 = taskPlanning.createTask({ project: "构建项目", title: "失败任务 B", status: "failed" });
  const run2 = taskPlanning.runPatrol({ notifyZoom: true });
  const trace2 = new ExecutiveReceiptTracer(db, "", store.localUser().id, () => zoom.messages()).sourceTraces();
  const msgIds = Object.keys(trace2);
  assert.equal(msgIds.length, 2);
  const msg2Id = msgIds.find(id => id !== msg1Id)!;
  assert.equal(trace2[msg1Id].origin?.patrolRunId, run1.id);
  assert.deepEqual(trace2[msg1Id].affectedTasks.map(item => item.id), [failed1.id]);
  assert.equal(trace2[msg1Id].decisionId, undefined);
  assert.equal(trace2[msg2Id].origin?.patrolRunId, run2.id);
  assert.deepEqual(trace2[msg2Id].affectedTasks.map(item => item.id).sort(), [failed1.id, failed2.id].sort());
  assert.equal(trace2[msg2Id].decisionId, packet1.id);
  assert.equal(trace2[msg2Id].decision?.actionable, true);
});
