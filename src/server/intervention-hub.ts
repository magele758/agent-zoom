import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  extractTaskPipelineMetadata,
  type DirectHerdrDispatchRecord,
  type HerdrWorkspacePresence,
} from "../execution-pipeline-types.ts";
import {
  InterventionResolveSchema,
  type HflowDeliverySummary,
  type InterventionActionKind,
  type InterventionListResponse,
  type InterventionResolveInput,
  type InterventionSourceKind,
  type UnifiedInterventionItem,
} from "../hflow-v3-fusion-types.ts";
import type { MobileNotifyPayload } from "../mobile-notify-types.ts";
import type { PpengEvalGateResult, PpengTargetContext } from "../ppeng-eval-gate-types.ts";
import { normalizeCanonicalHostAlias } from "./hflow-v3-ledger.ts";
import { ApiError } from "./logic.ts";
import { evaluatePpengCapabilityGate, isPpengAgentCoreTarget } from "./ppeng-eval-gate.ts";

const execFileAsync = promisify(execFile);

const PROCESSED_KEY = "intervention_inbox_processed";
const HOLDS_KEY = "intervention_holds";
const NOTIFIED_KEY = "intervention_notified";
const FINISHED = new Set(["done", "published", "archived", "cancelled"]);
const DISMISS_ACTIONS = new Set<InterventionActionKind>([
  "approve_deliver",
  "resume_deliver",
  "return_to_fix",
  "apply_closeout",
]);

export interface InterventionTaskView {
  id: string;
  title: string;
  project: string;
  status: string;
  metadata?: Record<string, unknown> | null;
  sourceRef?: string | null;
  updatedAt?: string;
  createdAt?: string;
}

export interface InterventionInboxReply {
  messageId?: string;
  threadId?: string | null;
  reply?: string | null;
}

export interface InterventionHubDeps {
  db: DatabaseSync;
  ledger: { listOpenHumanDeliveries(): HflowDeliverySummary[] };
  taskPlanning: { listTasks(filters?: { includeSubtasks?: boolean }): InterventionTaskView[] };
  herdrDirectDispatch: {
    applyCloseout(taskId: string, opts?: { approveDeliver?: boolean; resumeDeliveryId?: string | null }): Promise<unknown>;
    waiveUiVerify(taskId: string, reason: string): Promise<unknown>;
    sendFollowup(taskId: string, message: string): Promise<unknown>;
  };
  herdrController: { focusTerminal(address: string): Promise<unknown> };
  designStage: {
    answerQuestion(taskId: string, input: { questionId: string; answer: string; via?: "web" | "plannotator" }): Promise<unknown>;
  };
  plannotator: {
    readInboxMessageReply(messageId: string, projectPath?: string): Promise<InterventionInboxReply | string | null>;
    dismissInboxMessage(messageId: string, projectPath?: string): Promise<unknown>;
  };
  mobileNotify?: { notify(payload: MobileNotifyPayload): Promise<unknown> };
  evaluatePpengGate?: (opts: PpengTargetContext & { closeoutRunId?: string | null; targetSha?: string | null }) => Promise<PpengEvalGateResult>;
  isPpengTarget?: (ctx: PpengTargetContext) => boolean;
  execHflow?: (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
  hflowBin?: string;
  now?: () => Date;
}

interface ProcessedReply {
  action: string;
  at: string;
  reply: string;
}

interface ActiveChildWorker {
  host?: string | null;
  name?: string | null;
  state?: string | null;
  rawStatus?: string | null;
  runId?: string | null;
}

const execHflowDefault = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
  const result = await execFileAsync(file, args, {
    cwd: opts?.cwd,
    timeout: opts?.timeout ?? 120_000,
    maxBuffer: 2 * 1024 * 1024,
    encoding: "utf8",
  });
  return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
};

function dispatchHost(raw: string | null | undefined): string {
  const alias = normalizeCanonicalHostAlias(raw);
  return !alias || /^(auto|local)$/i.test(alias) ? "local" : alias;
}

export function countActiveHflowWorkers(input: {
  fleetNodes?: Array<{ hostAlias?: string | null; activeHflowJobs?: number | null }>;
  childWorkers?: ActiveChildWorker[];
}): Record<string, number> {
  const fleet: Record<string, number> = {};
  for (const node of input.fleetNodes ?? []) {
    const jobs = Number(node.activeHflowJobs);
    if (!Number.isFinite(jobs) || jobs <= 0) continue;
    const host = dispatchHost(node.hostAlias);
    fleet[host] = (fleet[host] ?? 0) + Math.floor(jobs);
  }
  const children: Record<string, number> = {};
  for (const child of input.childWorkers ?? []) {
    const name = (child.name ?? "").trim();
    const live = child.state === "live" || child.rawStatus === "live";
    if (!live || !name.startsWith("hf-")) continue;
    const host = dispatchHost(child.host);
    children[host] = (children[host] ?? 0) + 1;
  }
  const counts: Record<string, number> = {};
  for (const host of new Set([...Object.keys(fleet), ...Object.keys(children)])) {
    const fromFleet = fleet[host] ?? 0;
    const fromChildren = children[host] ?? 0;
    const count = Math.max(fromFleet, fromChildren);
    if (count > 0) counts[host] = count;
  }
  return counts;
}

export function classifyHflowDeliverReply(reply: string): "approve" | "fix" | "hold" | null {
  const text = reply.trim();
  if (!text) return null;
  if (text === "Hold and inspect locally" || /hold and inspect locally/i.test(text)) return "hold";
  if (text === "Return to fix round" || /return to fix round/i.test(text)) return "fix";
  if (text === "Approve and deliver now" || text.includes("Approve") || text.includes("批准")) return "approve";
  return null;
}

function canonPath(input: string | null | undefined): string {
  const trimmed = (input ?? "").trim();
  if (!trimmed) return "";
  try {
    return existsSync(trimmed) ? realpathSync(trimmed) : resolve(trimmed);
  } catch {
    return resolve(trimmed);
  }
}

function isOpenTask(task: InterventionTaskView): boolean {
  return !FINISHED.has((task.status || "").trim().toLowerCase());
}

function asPresence(metadata: Record<string, unknown> | null | undefined): HerdrWorkspacePresence | null {
  if (!metadata) return null;
  const pipe = metadata.pipeline && typeof metadata.pipeline === "object" && !Array.isArray(metadata.pipeline)
    ? metadata.pipeline as Record<string, unknown>
    : metadata;
  const raw = pipe.workspacePresence;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as HerdrWorkspacePresence;
}

function runIdsOf(direct: DirectHerdrDispatchRecord | null | undefined): string[] {
  if (!direct) return [];
  return [
    direct.activeRunId,
    direct.delivery?.activeRunId,
    direct.delivery?.pendingRunId,
    direct.delivery?.deliveryEngine?.runId,
  ].filter((id): id is string => Boolean(id && id.trim()));
}

function repoOf(task: InterventionTaskView): string {
  const direct = extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch;
  return direct?.repoPath?.trim() || "";
}

function deepLink(taskId: string | null, runId: string | null): string {
  if (taskId) return `#dispatch-hub?task=${encodeURIComponent(taskId)}&focus=intervention`;
  if (runId) return `#dispatch-hub?run=${encodeURIComponent(runId)}&focus=intervention`;
  return "#dispatch-hub?focus=intervention";
}

function option(label: string, action: InterventionActionKind, detail?: string | null) {
  return { label, action, detail: detail ?? null };
}

function deliveryActions(delivery: HflowDeliverySummary) {
  const mapped = new Map<InterventionActionKind, { label: string; detail?: string | null; action: InterventionActionKind }>();
  const defaults: Array<[InterventionActionKind, string]> = [
    ["approve_deliver", "Approve and deliver now"],
    ["resume_deliver", "Resume delivery"],
    ["return_to_fix", "Return to fix round"],
    ["hold", "Hold and inspect locally"],
  ];
  for (const [action, label] of defaults) mapped.set(action, option(label, action));
  for (const choice of delivery.escalation?.options ?? []) {
    const label = choice.label?.trim();
    if (!label) continue;
    const kind = classifyHflowDeliverReply(label);
    const action: InterventionActionKind = kind === "approve" ? "approve_deliver" : kind === "fix" ? "return_to_fix" : kind === "hold" ? "hold" : /resume/i.test(label) ? "resume_deliver" : "hold";
    mapped.set(action, option(label, action, choice.detail));
  }
  return [...mapped.values()];
}

export type InterventionRouteGuard = MiddlewareHandler;

export class InterventionHub {
  private readonly dismissTails = new Set<Promise<void>>();
  private readonly inflightInbox = new Set<string>();
  private backgroundTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: InterventionHubDeps) {
    this.deps.db.exec(`CREATE TABLE IF NOT EXISTS opc_pipeline_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
  }

  bindBackgroundTimer(timer: ReturnType<typeof setInterval>): void {
    this.stopBackgroundSync();
    this.backgroundTimer = timer;
  }

  stopBackgroundSync(): void {
    if (!this.backgroundTimer) return;
    clearInterval(this.backgroundTimer);
    this.backgroundTimer = null;
  }

  async flushDismissals(): Promise<void> {
    await Promise.all([...this.dismissTails]);
  }

  list(): InterventionListResponse {
    const items = this.collect();
    const byKind: Partial<Record<InterventionSourceKind, number>> = {};
    for (const item of items) byKind[item.sourceKind] = (byKind[item.sourceKind] ?? 0) + 1;
    return { ok: true, total: items.length, items, byKind, fetchedAt: this.nowIso() };
  }

  async resolveIntervention(id: string, rawInput: unknown): Promise<{ ok: true; id: string; action: InterventionActionKind; item: UnifiedInterventionItem }> {
    const parsed = InterventionResolveSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ApiError(400, "intervention_input", parsed.error.issues[0]?.message ?? "干预参数无效");
    }
    const input = parsed.data;
    const item = this.collect().find((candidate) => candidate.id === id);
    if (!item) throw new ApiError(404, "intervention_not_found", `没有找到待决项 ${id}`);
    if (!item.options.some((choice) => choice.action === input.action)) {
      throw new ApiError(409, "intervention_action_rejected", `该待决项不能执行 ${input.action}`);
    }
    await this.execute(item, input);
    if (DISMISS_ACTIONS.has(input.action)) this.enqueueDismiss(item.inboxMessageId, item.repoPath);
    return { ok: true, id: item.id, action: input.action, item };
  }

  async syncPlannotatorDeliveries(): Promise<{
    checked: number;
    applied: number;
    approved: number;
    returned: number;
    held: number;
    skipped: number;
    errors: string[];
  }> {
    const result = { checked: 0, applied: 0, approved: 0, returned: 0, held: 0, skipped: 0, errors: [] as string[] };
    const processed = this.readProcessed();
    for (const delivery of this.openDeliveries()) {
      if (!delivery.inboxNotified || !delivery.inboxMessageId) continue;
      const messageId = delivery.inboxMessageId;
      result.checked += 1;
      if (processed[messageId] || this.inflightInbox.has(messageId)) {
        result.skipped += 1;
        continue;
      }
      this.inflightInbox.add(messageId);
      try {
        const reply = await this.readReply(messageId, delivery.repoPath);
        const kind = reply ? classifyHflowDeliverReply(reply) : null;
        if (!reply || !kind) {
          result.skipped += 1;
          continue;
        }
        const item = this.collect().find((candidate) => candidate.sourceKind === "hflow_delivery" && candidate.inboxMessageId === messageId)
          ?? this.collect().find((candidate) => candidate.runId === delivery.runId && candidate.deliveryId === delivery.deliveryId);
        if (!item) {
          result.skipped += 1;
          continue;
        }
        if (kind === "approve") {
          await this.resolveIntervention(item.id, { action: "approve_deliver" });
          result.approved += 1;
        } else if (kind === "fix") {
          await this.resolveIntervention(item.id, { action: "return_to_fix" });
          result.returned += 1;
        } else {
          await this.resolveIntervention(item.id, { action: "hold" });
          this.enqueueDismiss(messageId, delivery.repoPath);
          result.held += 1;
        }
        this.markProcessed(messageId, kind, reply);
        result.applied += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`${messageId}: ${message}`);
      } finally {
        this.inflightInbox.delete(messageId);
      }
    }
    return result;
  }

  async notifyFreshDecisions(): Promise<number> {
    const notify = this.deps.mobileNotify;
    if (!notify) return 0;
    const seen = new Set(this.readStringList(NOTIFIED_KEY));
    let sent = 0;
    const fresh: string[] = [];
    for (const item of this.collect()) {
      const interesting = item.sourceKind === "hflow_delivery" || item.sourceKind === "herdr_blocked";
      if (!interesting || seen.has(item.id)) continue;
      fresh.push(item.id);
      try {
        await notify.notify({
          event: "decision_escalated",
          dedupeKey: `opc:intervention:${item.sourceKind}:${item.id}`,
          taskId: item.taskId,
          project: item.project,
          title: item.title,
          summary: item.summary,
          detailHash: item.deepLinkHash,
        });
        sent += 1;
      } catch (error) {
        console.error("[intervention-hub] 决策升级通知失败", item.id, error instanceof Error ? error.message : error);
      }
    }
    if (fresh.length) this.writeStringList(NOTIFIED_KEY, [...seen, ...fresh].slice(-500));
    return sent;
  }

  async runScheduledTick(): Promise<{ synced: Awaited<ReturnType<InterventionHub["syncPlannotatorDeliveries"]>>; notified: number }> {
    const synced = await this.syncPlannotatorDeliveries();
    const notified = await this.notifyFreshDecisions();
    return { synced, notified };
  }

  private async execute(item: UnifiedInterventionItem, input: InterventionResolveInput): Promise<void> {
    switch (input.action) {
      case "approve_deliver":
      case "resume_deliver":
        await this.deliver(item, input.action);
        return;
      case "waive_ui_verify":
        if (!item.taskId) throw new ApiError(400, "task_required", "UI 终验放行需要关联看板任务");
        await this.deps.herdrDirectDispatch.waiveUiVerify(item.taskId, input.reason?.trim() || "人工确认画面终验可放行");
        return;
      case "return_to_fix":
        this.assertRemoteInputAllowed(item);
        if (!item.taskId) throw new ApiError(400, "task_required", "打回修复需要关联看板任务");
        await this.deps.herdrDirectDispatch.sendFollowup(item.taskId, input.fixInstruction?.trim() || "请根据审查拦截意见修复后重新验证交付");
        return;
      case "apply_closeout":
        if (!item.taskId) throw new ApiError(400, "task_required", "收口合并需要关联看板任务");
        await this.deps.herdrDirectDispatch.applyCloseout(item.taskId);
        return;
      case "focus_herdr":
        if (!item.terminalAddress) throw new ApiError(409, "terminal_missing", "没有可聚焦的 Herdr 终端");
        await this.deps.herdrController.focusTerminal(item.terminalAddress);
        return;
      case "answer_design": {
        const questionId = input.questionId?.trim() || item.designQuestionId;
        const answer = input.answer?.trim() || "";
        if (!item.taskId || !questionId || !answer) throw new ApiError(400, "design_answer_required", "回答设计问题需要任务、问题与答案");
        await this.deps.designStage.answerQuestion(item.taskId, { questionId, answer, via: "web" });
        return;
      }
      case "hold":
        this.rememberHold(item, input.reason?.trim() || "Hold and inspect locally");
        return;
      default:
        throw new ApiError(409, "intervention_action_rejected", `暂不支持 ${input.action}`);
    }
  }

  private assertRemoteInputAllowed(item: UnifiedInterventionItem): void {
    if (item.isBlockedPermission || item.sourceKind === "herdr_blocked") {
      throw new ApiError(409, "herdr_blocked_no_remote_input", "权限弹窗只能在本机聚焦终端，禁止远程输入");
    }
    if (!item.taskId) return;
    const task = this.tasks().find((candidate) => candidate.id === item.taskId);
    const direct = task ? extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch : null;
    const presence = task ? asPresence(task.metadata) : null;
    if (direct?.status === "blocked" || presence?.rawStatus === "blocked") {
      throw new ApiError(409, "herdr_blocked_no_remote_input", "权限弹窗只能在本机聚焦终端，禁止远程输入");
    }
  }

  private async deliver(item: UnifiedInterventionItem, action: "approve_deliver" | "resume_deliver"): Promise<void> {
    if (item.taskId) {
      await this.deps.herdrDirectDispatch.applyCloseout(item.taskId, {
        approveDeliver: true,
        resumeDeliveryId: action === "resume_deliver" ? item.deliveryId : null,
      });
      return;
    }
    const repoPath = item.repoPath?.trim() || "";
    const runId = item.runId?.trim() || "";
    if (!repoPath || !runId) throw new ApiError(400, "delivery_unbound", "独立交付缺少仓库路径或 run id");
    const target = { project: item.project, canonicalProject: item.project, repoPath };
    const ppeng = (this.deps.isPpengTarget ?? isPpengAgentCoreTarget)(target);
    if (ppeng) {
      const gate = await (this.deps.evaluatePpengGate ?? evaluatePpengCapabilityGate)({
        ...target,
        closeoutRunId: runId,
        targetSha: item.delivery?.subjectSha ?? null,
      });
      if (!gate.ok) {
        throw new ApiError(gate.httpStatus === 200 ? 422 : gate.httpStatus, gate.httpCode || "capability_eval_degraded", gate.reason || "ppeng-agent-core 能力门禁未通过");
      }
    }
    const args = ["-C", repoPath, "deliver", "--run", runId];
    if (action === "resume_deliver" && item.deliveryId) args.push("--resume", item.deliveryId);
    else args.push("--approve");
    args.push("--no-inbox", "--json");
    await (this.deps.execHflow ?? execHflowDefault)(this.deps.hflowBin?.trim() || process.env.HFLOW_BIN || "hflow", args, { cwd: repoPath });
  }

  private collect(): UnifiedInterventionItem[] {
    const tasks = this.tasks().filter(isOpenTask);
    const items = new Map<string, UnifiedInterventionItem>();
    const coveredRuns = new Set<string>();
    const coveredTasks = new Set<string>();
    const put = (item: UnifiedInterventionItem) => {
      if (!items.has(item.id)) items.set(item.id, item);
    };

    for (const delivery of this.openDeliveries()) {
      const task = this.matchTask(delivery, tasks);
      const id = `hflow_delivery:${delivery.deliveryId || delivery.runId}`;
      const recommended = classifyHflowDeliverReply(delivery.escalation?.recommended ?? "");
      put({
        id,
        sourceKind: "hflow_delivery",
        severity: "p0",
        taskId: task?.id ?? null,
        taskTitle: task?.title || delivery.summary || "人工交付确认",
        project: task?.project || basename(delivery.repoPath || "") || "未归属",
        repoPath: delivery.repoPath || repoOf(task ?? { id: "", title: "", project: "", status: "" }) || null,
        runId: delivery.runId || null,
        deliveryId: delivery.deliveryId || null,
        terminalAddress: task ? this.terminalOf(task) : null,
        inboxMessageId: delivery.inboxMessageId,
        approvalId: null,
        designQuestionId: null,
        title: delivery.escalation?.prompt?.trim() || "需要人工确认后才能交付",
        summary: delivery.escalation?.context?.trim() || delivery.summary || delivery.escalation?.why || "hflow 交付停在 needs_human",
        reasons: delivery.escalation?.reasons ?? [],
        options: deliveryActions(delivery),
        recommendedAction: recommended === "approve" ? "approve_deliver" : recommended === "fix" ? "return_to_fix" : recommended === "hold" ? "hold" : "approve_deliver",
        delivery,
        deepLinkHash: deepLink(task?.id ?? null, delivery.runId || null),
        createdAt: delivery.updatedAt || this.nowIso(),
        updatedAt: delivery.updatedAt || task?.updatedAt || this.nowIso(),
      });
      if (delivery.runId) coveredRuns.add(delivery.runId);
      if (task) coveredTasks.add(task.id);
    }

    for (const task of tasks) {
      const pipe = extractTaskPipelineMetadata(task.metadata, task.sourceRef);
      const direct = pipe.directDispatch ?? null;
      const presence = asPresence(task.metadata);
      const runId = runIdsOf(direct)[0] ?? null;
      const uiBlocked = direct?.delivery?.uiVerify?.blocked === true;
      if (uiBlocked && direct) {
        put(this.taskItem(task, direct, presence, {
          id: `ui_verify_blocked:${task.id}`,
          sourceKind: "ui_verify_blocked",
          severity: "p0",
          runId,
          title: "画面终验被拦截",
          summary: direct.delivery?.uiVerify?.reason || direct.delivery?.summary || "UI 终验存在 P0，交付已暂停",
          reasons: (direct.delivery?.uiVerify?.findings ?? []).map((finding) => finding.summary || finding.severity).filter(Boolean),
          options: [option("放行画面终验", "waive_ui_verify"), option("Return to fix round", "return_to_fix")],
          recommendedAction: "waive_ui_verify",
          uiVerify: direct.delivery?.uiVerify ?? null,
        }));
        if (runId) coveredRuns.add(runId);
        coveredTasks.add(task.id);
      }

      const herdrBlocked = direct?.status === "blocked" || presence?.rawStatus === "blocked";
      if (herdrBlocked) {
        put(this.taskItem(task, direct, presence, {
          id: `herdr_blocked:${task.id}`,
          sourceKind: "herdr_blocked",
          severity: "p0",
          runId,
          title: "Herdr 终端等待本机权限确认",
          summary: "执行会话停在权限弹窗。只能聚焦本机终端，禁止远程 hc send。",
          reasons: ["herdr_blocked"],
          options: [option("聚焦 Herdr 终端", "focus_herdr")],
          recommendedAction: "focus_herdr",
          isBlockedPermission: true,
        }));
      }

      const state = direct?.delivery?.state;
      const closeout = state === "awaiting_closeout" || state === "verify_failed";
      const covered = (runId && coveredRuns.has(runId)) || coveredTasks.has(task.id);
      if (closeout && direct && !covered) {
        put(this.taskItem(task, direct, presence, {
          id: `pipeline_closeout:${task.id}`,
          sourceKind: "pipeline_closeout",
          severity: state === "verify_failed" ? "p0" : "p1",
          runId,
          title: state === "verify_failed" ? "验收未通过，等待处理" : "等待收口合并",
          summary: direct.delivery?.summary || (state === "verify_failed" ? "验证失败，尚未合并" : "改动已就绪，等待收口"),
          reasons: state ? [state] : [],
          options: [option("执行收口", "apply_closeout"), option("Return to fix round", "return_to_fix")],
          recommendedAction: state === "verify_failed" ? "return_to_fix" : "apply_closeout",
        }));
      }

      const design = pipe.design;
      if (design?.status === "grilling") {
        for (const question of design.questions ?? []) {
          if ((question.answer ?? "").trim()) continue;
          put({
            id: `pipeline_design:${task.id}:${question.id}`,
            sourceKind: "pipeline_design",
            severity: "p1",
            taskId: task.id,
            taskTitle: task.title,
            project: task.project,
            repoPath: direct?.repoPath || null,
            runId,
            deliveryId: null,
            terminalAddress: direct?.herdrTerminal || null,
            inboxMessageId: null,
            approvalId: null,
            designQuestionId: question.id,
            title: question.prompt || "设计问题待回答",
            summary: question.context || design.summary || "设计阶段还有未回答的问题",
            reasons: [],
            options: [option(question.recommendedLabel || "回答设计问题", "answer_design")],
            recommendedAction: "answer_design",
            deepLinkHash: deepLink(task.id, runId),
            createdAt: design.startedAt || task.createdAt || this.nowIso(),
            updatedAt: design.updatedAt || task.updatedAt || this.nowIso(),
          });
        }
      }
    }

    return [...items.values()].sort((left, right) => {
      if (left.severity !== right.severity) return left.severity === "p0" ? -1 : 1;
      return right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id);
    });
  }

  private taskItem(
    task: InterventionTaskView,
    direct: DirectHerdrDispatchRecord | null,
    _presence: HerdrWorkspacePresence | null,
    patch: Pick<UnifiedInterventionItem, "id" | "sourceKind" | "severity" | "runId" | "title" | "summary" | "reasons" | "options" | "recommendedAction"> & Partial<UnifiedInterventionItem>,
  ): UnifiedInterventionItem {
    return {
      taskId: task.id,
      taskTitle: task.title,
      project: task.project,
      repoPath: direct?.repoPath || null,
      deliveryId: direct?.delivery?.deliveryEngine?.deliveryId ?? null,
      terminalAddress: direct?.herdrTerminal || null,
      inboxMessageId: direct?.delivery?.deliveryEngine?.inboxMessageId ?? null,
      approvalId: null,
      designQuestionId: null,
      isBlockedPermission: patch.sourceKind === "herdr_blocked",
      uiVerify: patch.uiVerify ?? direct?.delivery?.uiVerify ?? null,
      delivery: patch.delivery ?? direct?.delivery?.deliveryEngine ?? null,
      deepLinkHash: deepLink(task.id, patch.runId),
      createdAt: task.createdAt || task.updatedAt || this.nowIso(),
      updatedAt: task.updatedAt || this.nowIso(),
      ...patch,
    };
  }

  private matchTask(delivery: HflowDeliverySummary, tasks: InterventionTaskView[]): InterventionTaskView | null {
    const byRun = tasks.find((task) => runIdsOf(extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch).includes(delivery.runId));
    if (byRun) return byRun;
    const wanted = canonPath(delivery.repoPath);
    if (!wanted) return null;
    const byPath = tasks.filter((task) => canonPath(repoOf(task)) === wanted);
    byPath.sort((left, right) => (right.updatedAt || "").localeCompare(left.updatedAt || ""));
    return byPath[0] ?? null;
  }

  private terminalOf(task: InterventionTaskView): string | null {
    return extractTaskPipelineMetadata(task.metadata, task.sourceRef).directDispatch?.herdrTerminal || null;
  }

  private tasks(): InterventionTaskView[] {
    try {
      return this.deps.taskPlanning.listTasks({ includeSubtasks: true }) ?? [];
    } catch (error) {
      console.error("[intervention-hub] 读取看板失败", error instanceof Error ? error.message : error);
      return [];
    }
  }

  private openDeliveries(): HflowDeliverySummary[] {
    try {
      return this.deps.ledger.listOpenHumanDeliveries() ?? [];
    } catch (error) {
      console.error("[intervention-hub] 读取 needs_human 交付失败", error instanceof Error ? error.message : error);
      return [];
    }
  }

  private async readReply(messageId: string, projectPath?: string | null): Promise<string | null> {
    const result = await this.deps.plannotator.readInboxMessageReply(messageId, projectPath || undefined);
    if (typeof result === "string") return result.trim() || null;
    return result?.reply?.trim() || null;
  }

  private enqueueDismiss(messageId: string | null | undefined, projectPath?: string | null): void {
    const id = messageId?.trim();
    if (!id) return;
    const job = this.deps.plannotator.dismissInboxMessage(id, projectPath || undefined).then(() => undefined, (error: unknown) => {
      console.error("[intervention-hub] 销单失败", id, error instanceof Error ? error.message : error);
    });
    this.dismissTails.add(job);
    void job.finally(() => this.dismissTails.delete(job));
  }

  private rememberHold(item: UnifiedInterventionItem, reply: string): void {
    const holds = this.readRecord(HOLDS_KEY);
    holds[item.id] = { at: this.nowIso(), reply, runId: item.runId, deliveryId: item.deliveryId };
    this.writeJson(HOLDS_KEY, holds);
  }

  private markProcessed(messageId: string, action: string, reply: string): void {
    const processed = this.readProcessed();
    processed[messageId] = { action, at: this.nowIso(), reply };
    const entries = Object.entries(processed).sort((left, right) => left[1].at.localeCompare(right[1].at)).slice(-400);
    this.writeJson(PROCESSED_KEY, Object.fromEntries(entries));
  }

  private readProcessed(): Record<string, ProcessedReply> {
    const raw = this.readRecord(PROCESSED_KEY);
    const parsed: Record<string, ProcessedReply> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      if (typeof row.action !== "string") continue;
      parsed[key] = { action: row.action, at: typeof row.at === "string" ? row.at : "", reply: typeof row.reply === "string" ? row.reply : "" };
    }
    return parsed;
  }

  private readRecord(key: string): Record<string, unknown> {
    const row = this.deps.db.prepare("SELECT value_json FROM opc_pipeline_settings WHERE key = ?").get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return {};
    try {
      const parsed = JSON.parse(row.value_json) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  private readStringList(key: string): string[] {
    const row = this.deps.db.prepare("SELECT value_json FROM opc_pipeline_settings WHERE key = ?").get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return [];
    try {
      const parsed = JSON.parse(row.value_json) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }

  private writeStringList(key: string, values: string[]): void {
    this.writeJson(key, values);
  }

  private writeJson(key: string, value: unknown): void {
    this.deps.db.prepare(`INSERT INTO opc_pipeline_settings (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(value), this.nowIso());
  }

  private nowIso(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }
}

async function readBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
  }
}

export function registerInterventionHubRoutes(app: Hono, hub: InterventionHub, guard: InterventionRouteGuard): void {
  app.use("/api/opc/interventions", guard);
  app.use("/api/opc/interventions/*", guard);
  app.get("/api/opc/interventions", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(hub.list());
  });
  app.post("/api/opc/interventions/:id/resolve", async (c) => {
    c.header("Cache-Control", "no-store");
    const result = await hub.resolveIntervention(c.req.param("id"), await readBody(c));
    return c.json(result);
  });
  app.post("/api/opc/interventions/sync-inbox", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...(await hub.syncPlannotatorDeliveries()) });
  });
}
