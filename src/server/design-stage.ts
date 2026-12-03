import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type {
  DesignArtifactState,
  DesignQuestionItem,
  DesignQuestionOption,
  DesignStatus,
} from "../execution-pipeline-types.ts";
import type { PlanningTask, PlanningTaskStatus, PlanningTaskWithSubtasks } from "../task-planning-types.ts";
import { ApiError } from "./logic.ts";
import type { PlannotatorBridgeService } from "./plannotator-bridge.ts";
import {
  formatPlannotatorQuestion,
  type PlannotatorHealth,
  type PlannotatorQuestionAnswer,
  type PlannotatorQuestionRef,
  type PlannotatorReadThreadInput,
  type PlannotatorSendMessageInput,
  type PlannotatorSendMessageResult,
  type PlannotatorThreadDetail,
  type PlannotatorThreadMessage,
  type PushDigestInput,
  type PushDigestResult,
} from "./plannotator-bridge.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

export interface DesignResearchResult {
  summary: string;
  designMarkdown: string;
  questions: Array<{
    id?: string;
    prompt: string;
    context?: string;
    options: Array<{ label: string; description?: string }>;
    recommendedLabel?: string | null;
  }>;
  runner?: string;
}

/**
 * Structural bridge. `PlannotatorBridge` is not exported by the bridge module.
 * `PlannotatorBridgeService` and `PlannotatorTransport` both fit: the service
 * exposes health/config/pushDigest, the transport exposes sendMessage/readThread.
 */
export interface PlannotatorBridge {
  healthCheck?: () => Promise<PlannotatorHealth>;
  getConfig?: () => { enabled?: boolean; projectPath?: string | null };
  sendMessage?: (input: PlannotatorSendMessageInput) => Promise<PlannotatorSendMessageResult>;
  readThread?: (input: PlannotatorReadThreadInput) => Promise<PlannotatorThreadDetail | null>;
  pushDigest?: (input: PushDigestInput) => Promise<PushDigestResult>;
}

export interface DesignStageDeps {
  taskPlanning: TaskPlanningStore;
  plannotatorBridge?: PlannotatorBridge | null;
  resolveRepoPath?: (project: string) => string | null;
  researchFn?: (task: PlanningTask, repoPath: string | null) => Promise<DesignResearchResult>;
  onApprovedToWorking?: (taskId: string, designDocPath: string | null) => Promise<void>;
}

const DESIGN_STATUSES = new Set<DesignStatus>(["idle", "researching", "grilling", "await_signoff", "approved"]);
const DECISION_HEADING = "## 已拍板决策";
const SKIP_SUMMARY = "人工跳过设计阶段直接进入开发";
const TOP_LEVEL_CAP = 80;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".next", ".turbo", "build", "out", ".cache"]);

const startBodySchema = z.object({
  runner: z.string().trim().min(1).max(80).optional(),
});

const answerBodySchema = z.object({
  questionId: z.string().trim().min(1).max(120),
  answer: z.string().trim().min(1).max(4_000),
  via: z.enum(["web", "plannotator"]).optional(),
});

const approveBodySchema = z.object({
  designMarkdown: z.string().max(200_000).optional(),
  summary: z.string().max(4_000).optional(),
  autoAdvance: z.boolean().optional(),
});

interface InboxTransport {
  sendMessage?: (input: PlannotatorSendMessageInput) => Promise<PlannotatorSendMessageResult>;
  readThread?: (input: PlannotatorReadThreadInput) => Promise<PlannotatorThreadDetail | null>;
}

interface RepoSnapshot {
  available: boolean;
  topLevel: string[];
  packageName: string | null;
  packageDescription: string | null;
  scriptNames: string[];
  readmeExcerpt: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function oneLine(value: string, max: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function cleanLabel(label: string): string {
  return label.replace(/\s*\(recommended\)\s*/gi, " ").replace(/\s+/g, " ").trim();
}

function safeTaskFileId(taskId: string): string {
  const cleaned = taskId
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || "task";
}

function isDesignStatus(value: unknown): value is DesignStatus {
  return typeof value === "string" && DESIGN_STATUSES.has(value as DesignStatus);
}

function blankDesign(now: string | null = null): DesignArtifactState {
  return {
    status: "idle",
    designDocPath: null,
    designMarkdown: null,
    summary: null,
    questions: [],
    plannotatorThreadId: null,
    plannotatorUrl: null,
    researchRunner: null,
    startedAt: now,
    approvedAt: null,
    updatedAt: now,
  };
}

function readQuestion(raw: unknown, index: number): DesignQuestionItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const prompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
  if (!prompt) return null;
  const explicitId = typeof record.id === "string" ? record.id.trim() : "";
  const id = explicitId || `q${index + 1}`;
  const options: DesignQuestionOption[] = [];
  if (Array.isArray(record.options)) {
    for (const option of record.options) {
      if (!option || typeof option !== "object" || Array.isArray(option)) continue;
      const item = option as Record<string, unknown>;
      const label = typeof item.label === "string" ? cleanLabel(item.label) : "";
      if (!label) continue;
      const description = typeof item.description === "string" ? item.description.trim() : "";
      options.push(description ? { label, description } : { label });
    }
  }
  const via = record.answeredVia === "web" || record.answeredVia === "plannotator" ? record.answeredVia : null;
  const question: DesignQuestionItem = {
    id,
    prompt,
    options,
    recommendedLabel: typeof record.recommendedLabel === "string" ? record.recommendedLabel : null,
    answer: typeof record.answer === "string" ? record.answer : null,
    answeredAt: typeof record.answeredAt === "string" ? record.answeredAt : null,
    answeredVia: via,
  };
  if (typeof record.context === "string" && record.context.trim()) {
    question.context = record.context;
  }
  return question;
}

function readDesign(metadata: Record<string, unknown> | null | undefined): DesignArtifactState | null {
  const raw = metadata?.design;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!isDesignStatus(record.status)) return null;
  const questions = Array.isArray(record.questions)
    ? record.questions.flatMap((item, index) => {
        const question = readQuestion(item, index);
        return question ? [question] : [];
      })
    : [];
  return {
    status: record.status,
    designDocPath: typeof record.designDocPath === "string" && record.designDocPath.trim() ? record.designDocPath : null,
    designMarkdown: typeof record.designMarkdown === "string" ? record.designMarkdown : null,
    summary: typeof record.summary === "string" ? record.summary : null,
    questions,
    plannotatorThreadId:
      typeof record.plannotatorThreadId === "string" && record.plannotatorThreadId.trim()
        ? record.plannotatorThreadId
        : null,
    plannotatorUrl: typeof record.plannotatorUrl === "string" && record.plannotatorUrl.trim() ? record.plannotatorUrl : null,
    researchRunner: typeof record.researchRunner === "string" ? record.researchRunner : null,
    startedAt: typeof record.startedAt === "string" ? record.startedAt : null,
    approvedAt: typeof record.approvedAt === "string" ? record.approvedAt : null,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}

function assignQuestionIds(raw: DesignResearchResult["questions"] | undefined): DesignQuestionItem[] {
  const used = new Set<string>();
  const questions: DesignQuestionItem[] = [];
  for (const [index, item] of (raw ?? []).entries()) {
    const prompt = typeof item?.prompt === "string" ? item.prompt.trim() : "";
    if (!prompt) continue;
    let id = (item.id ?? "").trim() || `q${index + 1}`;
    id = id.replace(/\s+/g, "-");
    if (used.has(id)) {
      let suffix = 2;
      while (used.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    used.add(id);
    const options: DesignQuestionOption[] = [];
    for (const option of item.options ?? []) {
      const label = typeof option?.label === "string" ? cleanLabel(option.label) : "";
      if (!label) continue;
      const description = typeof option.description === "string" ? option.description.trim() : "";
      options.push(description ? { label, description } : { label });
    }
    const question: DesignQuestionItem = {
      id,
      prompt,
      options,
      recommendedLabel: typeof item.recommendedLabel === "string" ? item.recommendedLabel : null,
      answer: null,
      answeredAt: null,
      answeredVia: null,
    };
    if (typeof item.context === "string" && item.context.trim()) {
      question.context = item.context;
    }
    questions.push(question);
  }
  return questions;
}

function decisionSection(questions: DesignQuestionItem[]): string {
  const bullets = questions
    .filter((question) => (question.answer ?? "").trim().length > 0)
    .map((question) => `- **${oneLine(question.prompt, 300)}**：${(question.answer ?? "").trim()}`);
  if (bullets.length === 0) return DECISION_HEADING;
  return `${DECISION_HEADING}\n\n${bullets.join("\n")}`;
}

function upsertDecisionSection(markdown: string | null, questions: DesignQuestionItem[]): string {
  const section = decisionSection(questions);
  const source = (markdown ?? "").replace(/\s+$/, "");
  const heading = /^## 已拍板决策\s*$/m.exec(source);
  if (!heading || heading.index === undefined) {
    const base = source.trim();
    return base ? `${base}\n\n${section}\n` : `${section}\n`;
  }
  const start = heading.index;
  const afterHeading = start + heading[0].length;
  const rest = source.slice(afterHeading);
  const next = /^##\s+/m.exec(rest);
  const end = next && next.index !== undefined ? afterHeading + next.index : source.length;
  const before = source.slice(0, start).trimEnd();
  const after = source.slice(end).trimStart();
  return `${[before, section, after].filter((part) => part.trim().length > 0).join("\n\n")}\n`;
}

function usableRepoPath(resolveRepoPath: DesignStageDeps["resolveRepoPath"], project: string): string | null {
  if (!resolveRepoPath) return null;
  let resolved: string | null;
  try {
    resolved = resolveRepoPath(project);
  } catch {
    return null;
  }
  if (!resolved || typeof resolved !== "string" || !resolved.trim()) return null;
  try {
    return statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function writeTextFile(filePath: string, markdown: string): boolean {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const body = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
    writeFileSync(filePath, body, "utf8");
    return true;
  } catch {
    return false;
  }
}

function writeDesignDoc(repoPath: string, taskId: string, markdown: string): string | null {
  const filePath = path.join(repoPath, "docs", "designs", `${safeTaskFileId(taskId)}.md`);
  return writeTextFile(filePath, markdown) ? filePath : null;
}

function readCapped(filePath: string, maxChars: number): string | null {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size <= 0) return null;
    return readFileSync(filePath, "utf8").slice(0, maxChars);
  } catch {
    return null;
  }
}

function snapshotRepo(repoPath: string | null): RepoSnapshot {
  const empty: RepoSnapshot = {
    available: false,
    topLevel: [],
    packageName: null,
    packageDescription: null,
    scriptNames: [],
    readmeExcerpt: null,
  };
  if (!repoPath) return empty;
  try {
    const entries = readdirSync(repoPath, { withFileTypes: true });
    const topLevel: string[] = [];
    for (const entry of entries) {
      if (topLevel.length >= TOP_LEVEL_CAP) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      topLevel.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
    }
    let packageName: string | null = null;
    let packageDescription: string | null = null;
    let scriptNames: string[] = [];
    const packageJson = readCapped(path.join(repoPath, "package.json"), 8_000);
    if (packageJson) {
      try {
        const parsed = JSON.parse(packageJson) as {
          name?: unknown;
          description?: unknown;
          scripts?: unknown;
        };
        if (typeof parsed.name === "string" && parsed.name.trim()) packageName = parsed.name.trim();
        if (typeof parsed.description === "string" && parsed.description.trim()) {
          packageDescription = oneLine(parsed.description, 240);
        }
        if (parsed.scripts && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) {
          scriptNames = Object.keys(parsed.scripts).slice(0, 12);
        }
      } catch {
        // package.json 不是完整 JSON 时仍保留顶层目录清单。
      }
    }
    const readmeName = topLevel.find((name) => /^readme(\..+)?$/i.test(name));
    const readme = readmeName ? readCapped(path.join(repoPath, readmeName), 2_000) : null;
    const readmeExcerpt = readme ? oneLine(readme.replace(/^#+\s*/gm, ""), 360) : null;
    return {
      available: true,
      topLevel,
      packageName,
      packageDescription,
      scriptNames,
      readmeExcerpt,
    };
  } catch {
    return empty;
  }
}

function hasModuleHint(text: string): boolean {
  return /(?:\b[\w.-]+\.(?:ts|tsx|js|jsx|py|go|rs|md|json)\b|\bsrc\b|\bpackages?\b|\bmodules?\b|\/|\\)/i.test(text);
}

function descriptionIsThin(task: PlanningTask): boolean {
  const text = task.description.trim();
  if (text.length < 40) return true;
  return text.length < 160 && !hasModuleHint(text) && !task.verifyCommand.trim();
}

function scopeQuestion(task: PlanningTask): DesignResearchResult["questions"][number] {
  return {
    id: "scope-boundary",
    prompt: "这张任务的实现边界怎么划？",
    context: `「${oneLine(task.title, 120)}」的描述还不够具体，先定边界再进入开发。`,
    options: [
      { label: "只做描述里点名的行为", description: "不顺手改相邻模块" },
      { label: "允许改直接相关的调用方", description: "为接上新行为，可以改紧邻接口" },
      { label: "先做最小垂直切片", description: "先打通一条路径，其余拆成后续任务" },
    ],
    recommendedLabel: "先做最小垂直切片",
  };
}

function verifyQuestion(): DesignResearchResult["questions"][number] {
  return {
    id: "done-definition",
    prompt: "怎样算这张任务做完？",
    context: "任务卡上没有验证命令，完成标准还不明确。",
    options: [
      { label: "补上并跑通验证命令", description: "在任务上写明命令，本地跑绿后再进入完成" },
      { label: "类型检查与现有测试通过", description: "以仓库现有的类型检查和测试作为门槛" },
      { label: "人工走查主路径", description: "没有自动化命令时，按设计文档的主路径手测" },
    ],
    recommendedLabel: "类型检查与现有测试通过",
  };
}

function moduleHits(text: string, topLevel: string[]): string[] {
  const hay = text.toLowerCase();
  const hits: string[] = [];
  for (const entry of topLevel) {
    const base = entry.replace(/\/$/, "").toLowerCase();
    if (base.length < 2) continue;
    if (hay.includes(base)) hits.push(entry.endsWith("/") ? entry : `${entry}`);
  }
  return hits.slice(0, 12);
}

function pathTokens(text: string): string[] {
  const found = text.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/g) ?? [];
  const unique: string[] = [];
  for (const token of found) {
    if (unique.length >= 12) break;
    if (!unique.includes(token)) unique.push(token);
  }
  return unique;
}

function bulletList(items: string[], empty: string): string {
  if (items.length === 0) return `- ${empty}`;
  return items.map((item) => `- ${item}`).join("\n");
}

function renderDesignMarkdown(
  task: PlanningTask,
  snapshot: RepoSnapshot,
  summary: string,
  questions: DesignResearchResult["questions"],
): string {
  const namedPaths = pathTokens(`${task.title}\n${task.description}`);
  const hits = moduleHits(`${task.title}\n${task.description}`, snapshot.topLevel);
  const moduleLines = [
    ...namedPaths.map((token) => `\`${token}\` — 任务描述里点名的路径`),
    ...hits.map((entry) => `\`${entry}\` — 与任务描述命中的仓库顶层`),
  ];
  if (moduleLines.length === 0 && snapshot.topLevel.length > 0) {
    const preview = snapshot.topLevel.slice(0, 24).map((entry) => `\`${entry}\``).join("、");
    moduleLines.push(`描述未点名具体目录。仓库顶层可见：${preview}`);
  }
  if (moduleLines.length === 0) {
    moduleLines.push(snapshot.available ? "仓库顶层没有可展示的条目。" : "未解析到本地仓库，模块范围只来自任务卡。");
  }
  const verify = task.verifyCommand.trim();
  const verifyLines = [
    verify ? `任务验证命令：\`${verify}\`` : "任务验证命令：未指定。完成标准见开放问题。",
  ];
  if (snapshot.scriptNames.length > 0) {
    verifyLines.push(`package.json scripts：${snapshot.scriptNames.map((name) => `\`${name}\``).join("、")}`);
  }
  const openLines =
    questions.length > 0
      ? questions.map((question, index) => `${index + 1}. ${question.prompt}`)
      : ["无阻塞性开放问题。创始人确认草案后即可进入开发。"];
  const description = task.description.trim() || "（任务描述为空）";
  const repoLine = snapshot.available
    ? `仓库扫描：顶层 ${snapshot.topLevel.length} 项${snapshot.packageName ? `，包名 \`${snapshot.packageName}\`` : ""}。`
    : "仓库扫描：未定位到可读的本地仓库，草案只基于任务卡。";
  const readmeLine = snapshot.readmeExcerpt ? `README 摘要：${snapshot.readmeExcerpt}` : "";
  const packageLine = snapshot.packageDescription ? `包描述：${snapshot.packageDescription}` : "";
  return [
    `# ${oneLine(task.title, 180)}`,
    "",
    `> 任务 \`${task.id}\` · 项目 \`${task.project}\``,
    "",
    summary,
    "",
    repoLine,
    readmeLine,
    packageLine,
    "",
    "## 范围",
    "",
    `- 任务：${oneLine(task.title, 300)}`,
    `- 项目：\`${task.project}\``,
    `- 类型：\`${task.type}\``,
    "",
    description,
    "",
    "## 受影响模块",
    "",
    bulletList(moduleLines, "尚未识别受影响模块。"),
    "",
    "## 验证计划",
    "",
    bulletList(verifyLines, "尚未指定验证方式。"),
    "",
    "## 开放问题",
    "",
    openLines.join("\n"),
    "",
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}

async function defaultDesignResearch(task: PlanningTask, repoPath: string | null): Promise<DesignResearchResult> {
  try {
    const snapshot = snapshotRepo(repoPath);
    const questions: DesignResearchResult["questions"] = [];
    if (descriptionIsThin(task)) questions.push(scopeQuestion(task));
    if (!task.verifyCommand.trim()) questions.push(verifyQuestion());
    const packageBit = snapshot.packageName ? `，对照包 \`${snapshot.packageName}\`` : "";
    const verifyBit = task.verifyCommand.trim() ? "验收走任务验证命令" : "验收标准仍待拍板";
    const summary = `「${oneLine(task.title, 120)}」的技术设计草案：范围来自任务卡，模块来自仓库顶层只读扫描${packageBit}。${verifyBit}。这是 pstack 风格的基线草案，只读顶层文件，不启动子进程。`;
    return {
      summary,
      designMarkdown: renderDesignMarkdown(task, snapshot, summary, questions),
      questions,
    };
  } catch (error) {
    const reason = error instanceof Error ? oneLine(error.message, 180) : "仓库扫描失败";
    const questions = [scopeQuestion(task)];
    const summary = `「${oneLine(task.title, 120)}」的设计草案未能完成仓库扫描（${reason}），先按任务卡给出基线。`;
    return {
      summary,
      designMarkdown: renderDesignMarkdown(task, snapshotRepo(null), summary, questions),
      questions,
    };
  }
}

function nestedInboxTransport(bridge: PlannotatorBridge): InboxTransport | null {
  // PlannotatorBridgeService.transport is private and is the only read/send
  // path that does not open a bridge link. Bind calls to that object.
  const host = bridge as PlannotatorBridge & { transport?: InboxTransport | null };
  const transport = host.transport;
  if (!transport || typeof transport !== "object") return null;
  return transport;
}

function bridgeEnabled(bridge: PlannotatorBridge): boolean {
  if (typeof bridge.getConfig !== "function") return true;
  try {
    return bridge.getConfig()?.enabled !== false;
  } catch {
    return false;
  }
}

async function bridgeAvailable(bridge: PlannotatorBridge): Promise<boolean> {
  if (typeof bridge.healthCheck !== "function") return true;
  try {
    const health = await bridge.healthCheck();
    return Boolean(health?.available);
  } catch {
    return false;
  }
}

function resolveSender(bridge: PlannotatorBridge): InboxTransport["sendMessage"] | null {
  if (typeof bridge.sendMessage === "function") {
    const sendMessage = bridge.sendMessage;
    return (input) => sendMessage.call(bridge, input);
  }
  const transport = nestedInboxTransport(bridge);
  if (transport && typeof transport.sendMessage === "function") {
    const sendMessage = transport.sendMessage;
    return (input) => sendMessage.call(transport, input);
  }
  return null;
}

function resolveReader(bridge: PlannotatorBridge): InboxTransport["readThread"] | null {
  if (typeof bridge.readThread === "function") {
    const readThread = bridge.readThread;
    return (input) => readThread.call(bridge, input);
  }
  const transport = nestedInboxTransport(bridge);
  if (transport && typeof transport.readThread === "function") {
    const readThread = transport.readThread;
    return (input) => readThread.call(transport, input);
  }
  return null;
}

function projectPathOf(bridge: PlannotatorBridge): string | undefined {
  try {
    const projectPath = bridge.getConfig?.().projectPath;
    return typeof projectPath === "string" && projectPath.trim() ? projectPath : undefined;
  } catch {
    return undefined;
  }
}

function questionBlocks(questions: DesignQuestionItem[]): string[] {
  return questions.map((question) =>
    formatPlannotatorQuestion({
      prompt: question.prompt,
      context: question.context,
      choices: question.options.map((option) => ({
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
      })),
      recommendedLabel: question.recommendedLabel ?? null,
    }),
  );
}

async function publishQuestions(
  bridge: PlannotatorBridge,
  task: PlanningTask,
  questions: DesignQuestionItem[],
  summary: string,
): Promise<{ threadId: string | null; url: string | null }> {
  const none = { threadId: null, url: null };
  try {
    if (!bridgeEnabled(bridge)) return none;
    if (!(await bridgeAvailable(bridge))) return none;
    const title = oneLine(`设计拍板：${task.title}`, 180);
    const intro = [summary.trim(), "", "下面是进入开发前需要拍板的问题。Web UI 同步保留同一组问题。"]
      .filter((line) => line !== "")
      .join("\n");
    const body = [intro, ...questionBlocks(questions)].join("\n\n");
    const threadName = `design-${safeTaskFileId(task.id)}`;
    const idempotencyKey = oneLine(`design:${task.id}:${questions.map((question) => question.id).join(",")}`, 200);
    const sender = resolveSender(bridge);
    if (sender) {
      const sent = await sender({
        subject: title,
        thread: threadName,
        body: `## ${title}\n\n${body}`,
        idempotencyKey,
        agentName: "OPC OS",
        priority: true,
        projectPath: projectPathOf(bridge),
      });
      return {
        threadId: sent.threadId?.trim() || null,
        url: sent.url?.trim() || null,
      };
    }
    if (typeof bridge.pushDigest === "function") {
      const pushed = await bridge.pushDigest({
        kind: "triage_digest",
        entityId: `design:${task.id}`,
        title,
        body,
        threadName,
        idempotencyKey,
        priority: true,
        supersedePrevious: false,
      });
      if (!pushed.ok) return none;
      return {
        threadId: pushed.threadId?.trim() || null,
        url: pushed.url?.trim() || null,
      };
    }
    return none;
  } catch {
    return none;
  }
}

function answerText(answer: PlannotatorQuestionAnswer | null | undefined): string | null {
  if (!answer) return null;
  const other = answer.other?.trim();
  if (other) return other;
  const selected = (answer.selected ?? []).map((item) => item.trim()).filter(Boolean);
  if (selected.length > 0) return selected.join(", ");
  const text = answer.text?.trim();
  if (text) return text;
  const note = answer.note?.trim();
  if (note) return note;
  return null;
}

function promptsMatch(left: string, right: string): boolean {
  const a = norm(left);
  const b = norm(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const size = Math.min(a.length, b.length);
  return size >= 12 && a.slice(0, size) === b.slice(0, size);
}

function matchQuestion(questions: DesignQuestionItem[], ref: PlannotatorQuestionRef): DesignQuestionItem | undefined {
  if (ref.key) {
    const byId = questions.find((question) => question.id === ref.key);
    if (byId) return byId;
    const numbered = /^q(\d+)$/i.exec(ref.key);
    if (numbered) {
      const index = Number(numbered[1]) - 1;
      if (questions[index]) return questions[index];
    }
  }
  if (typeof ref.q === "number" && ref.q >= 1 && questions[ref.q - 1]) {
    return questions[ref.q - 1];
  }
  if (ref.prompt) {
    return questions.find((question) => promptsMatch(question.prompt, ref.prompt ?? ""));
  }
  return undefined;
}

function parsePersonBody(body: string): { indexed: Map<number, string>; loose: string[] } {
  const indexed = new Map<number, string>();
  const loose: string[] = [];
  let currentQ: number | null = null;
  let pendingAnswer: string | null = null;
  let pendingOther: string | null = null;
  const flush = () => {
    if (currentQ == null) return;
    const text = pendingOther || pendingAnswer;
    if (text) indexed.set(currentQ, text);
    pendingAnswer = null;
    pendingOther = null;
  };
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const heading = /^###\s*Q(\d+)\b/i.exec(trimmed);
    if (heading) {
      flush();
      currentQ = Number(heading[1]);
      continue;
    }
    const other = /^Other:\s*(.+)$/i.exec(trimmed);
    if (other?.[1]?.trim()) {
      if (currentQ == null) loose.push(other[1].trim());
      else pendingOther = other[1].trim();
      continue;
    }
    const answer = /^Answer:\s*(.+)$/i.exec(trimmed);
    if (answer?.[1]?.trim()) {
      if (currentQ == null) loose.push(answer[1].trim());
      else pendingAnswer = answer[1].trim();
    }
  }
  flush();
  return { indexed, loose };
}

function threadMessages(detail: PlannotatorThreadDetail): PlannotatorThreadMessage[] {
  const seen = new Set<string>();
  const messages: PlannotatorThreadMessage[] = [];
  for (const message of [...(detail.earlier ?? []), ...(detail.messages ?? [])]) {
    if (message.id && seen.has(message.id)) continue;
    if (message.id) seen.add(message.id);
    messages.push(message);
  }
  messages.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  return messages;
}

function collectReplyAnswers(
  detail: PlannotatorThreadDetail,
  questions: DesignQuestionItem[],
): Array<{ questionId: string; answer: string }> {
  const found = new Map<string, string>();
  const apply = (question: DesignQuestionItem | undefined, text: string | null) => {
    const value = text?.trim();
    if (!question || !value) return;
    found.set(question.id, value);
  };
  for (const ref of detail.openQuestions ?? []) {
    apply(matchQuestion(questions, ref), answerText(ref.answer));
  }
  for (const message of threadMessages(detail)) {
    for (const ref of message.questions ?? []) {
      apply(matchQuestion(questions, ref), answerText(ref.answer));
    }
    if (message.authorKind !== "person") continue;
    const parsed = parsePersonBody(message.body ?? "");
    for (const [index, text] of parsed.indexed) {
      apply(questions[index - 1], text);
    }
    parsed.loose.forEach((text, index) => apply(questions[index], text));
  }
  const fresh: Array<{ questionId: string; answer: string }> = [];
  for (const question of questions) {
    const answer = found.get(question.id);
    if (!answer) continue;
    if ((question.answer ?? "").trim() === answer.trim()) continue;
    fresh.push({ questionId: question.id, answer });
  }
  return fresh;
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
}

async function readJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "bad_json", "请求体不是合法 JSON");
  }
}

function taskIdFrom(c: Context): string {
  const id = c.req.param("id")?.trim();
  if (!id) throw new ApiError(400, "task_id_required", "缺少任务 id");
  return id;
}

export class DesignStageService {
  constructor(private readonly deps: DesignStageDeps) {}

  async startDesign(taskId: string, opts?: { runner?: string }): Promise<PlanningTaskWithSubtasks> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const startedAt = nowIso();
    this.saveDesign(
      taskId,
      {
        ...blankDesign(startedAt),
        status: "researching",
        researchRunner: opts?.runner ?? "repo-scan",
        startedAt,
        updatedAt: startedAt,
      },
      "designing",
    );

    const repoPath = usableRepoPath(this.deps.resolveRepoPath, task.project);
    const research = this.deps.researchFn ?? defaultDesignResearch;
    const result = await research(task, repoPath);
    const questions = assignQuestionIds(result.questions);
    const summary = (result.summary ?? "").trim() || `「${task.title}」的设计草案`;
    let designMarkdown = (result.designMarkdown ?? "").trim();
    if (!designMarkdown) designMarkdown = `# ${task.title}\n\n${summary}\n`;
    const designDocPath = repoPath ? writeDesignDoc(repoPath, taskId, designMarkdown) : null;
    const blocking = questions.length > 0;
    let plannotatorThreadId: string | null = null;
    let plannotatorUrl: string | null = null;
    if (blocking && this.deps.plannotatorBridge) {
      const published = await publishQuestions(this.deps.plannotatorBridge, task, questions, summary);
      plannotatorThreadId = published.threadId;
      plannotatorUrl = published.url;
    }
    const updatedAt = nowIso();
    return this.saveDesign(taskId, {
      status: blocking ? "grilling" : "await_signoff",
      designDocPath,
      designMarkdown,
      summary,
      questions,
      plannotatorThreadId,
      plannotatorUrl,
      researchRunner: result.runner ?? opts?.runner ?? "repo-scan",
      startedAt,
      approvedAt: null,
      updatedAt,
    });
  }

  async answerQuestion(
    taskId: string,
    input: { questionId: string; answer: string; via?: "web" | "plannotator" },
  ): Promise<PlanningTaskWithSubtasks> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const design = readDesign(task.metadata);
    if (!design) throw new ApiError(404, "design_not_found", `任务 ${taskId} 没有设计阶段数据`);
    const index = design.questions.findIndex((question) => question.id === input.questionId);
    if (index < 0) throw new ApiError(404, "design_question_not_found", `设计问题不存在: ${input.questionId}`);
    const answeredAt = nowIso();
    const questions = design.questions.map((question, questionIndex) =>
      questionIndex === index
        ? {
            ...question,
            answer: input.answer,
            answeredAt,
            answeredVia: input.via ?? "web",
          }
        : question,
    );
    const allAnswered = questions.every((question) => (question.answer ?? "").trim().length > 0);
    const status: DesignStatus = allAnswered && design.status === "grilling" ? "await_signoff" : design.status;
    const designMarkdown = upsertDecisionSection(design.designMarkdown, questions);
    if (design.designDocPath) writeTextFile(design.designDocPath, designMarkdown);
    return this.saveDesign(taskId, {
      ...design,
      status,
      questions,
      designMarkdown,
      updatedAt: answeredAt,
    });
  }

  async syncPlannotatorDesignReplies(): Promise<{ syncedTasks: number; answeredQuestions: number }> {
    const bridge = this.deps.plannotatorBridge;
    if (!bridge || !bridgeEnabled(bridge) || !(await bridgeAvailable(bridge))) {
      return { syncedTasks: 0, answeredQuestions: 0 };
    }
    const readThread = resolveReader(bridge);
    if (!readThread) return { syncedTasks: 0, answeredQuestions: 0 };
    let tasks: PlanningTaskWithSubtasks[] = [];
    try {
      tasks = this.deps.taskPlanning.listTasks({ status: "designing", includeSubtasks: true });
    } catch {
      return { syncedTasks: 0, answeredQuestions: 0 };
    }
    let syncedTasks = 0;
    let answeredQuestions = 0;
    for (const task of tasks) {
      try {
        const design = readDesign(task.metadata);
        if (!design?.plannotatorThreadId) continue;
        if (!design.questions.some((question) => !(question.answer ?? "").trim())) continue;
        const detail = await readThread({
          threadId: design.plannotatorThreadId,
          projectPath: projectPathOf(bridge),
        });
        if (!detail) continue;
        const replies = collectReplyAnswers(detail, design.questions);
        if (replies.length === 0) continue;
        let applied = 0;
        for (const reply of replies) {
          await this.answerQuestion(task.id, {
            questionId: reply.questionId,
            answer: reply.answer,
            via: "plannotator",
          });
          applied += 1;
        }
        if (applied > 0) {
          syncedTasks += 1;
          answeredQuestions += applied;
        }
      } catch {
        // 单个线程失败不影响其余设计任务，Inbox 离线也不阻塞 Web UI。
      }
    }
    return { syncedTasks, answeredQuestions };
  }

  async approveDesign(
    taskId: string,
    opts?: { designMarkdown?: string; summary?: string; autoAdvance?: boolean },
  ): Promise<{ task: PlanningTaskWithSubtasks; advancedToWorking: boolean }> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const design = readDesign(task.metadata) ?? blankDesign(nowIso());
    const approvedAt = nowIso();
    const designMarkdown = opts?.designMarkdown !== undefined ? opts.designMarkdown : (design.designMarkdown ?? "");
    const summary = opts?.summary !== undefined ? opts.summary : design.summary;
    let designDocPath = design.designDocPath;
    if (designDocPath) {
      writeTextFile(designDocPath, designMarkdown);
    } else {
      const repoPath = usableRepoPath(this.deps.resolveRepoPath, task.project);
      if (repoPath) designDocPath = writeDesignDoc(repoPath, taskId, designMarkdown);
    }
    let saved = this.saveDesign(taskId, {
      ...design,
      status: "approved",
      designDocPath,
      designMarkdown,
      summary,
      approvedAt,
      startedAt: design.startedAt ?? approvedAt,
      updatedAt: approvedAt,
    });
    let advancedToWorking = false;
    if (opts?.autoAdvance !== false && this.deps.onApprovedToWorking) {
      await this.deps.onApprovedToWorking(taskId, designDocPath);
      advancedToWorking = true;
      saved = this.deps.taskPlanning.getTask(taskId);
    }
    return { task: saved, advancedToWorking };
  }

  async skipDesign(taskId: string): Promise<PlanningTaskWithSubtasks> {
    const task = this.deps.taskPlanning.getTask(taskId);
    const design = readDesign(task.metadata) ?? blankDesign(nowIso());
    const approvedAt = nowIso();
    this.saveDesign(taskId, {
      ...design,
      status: "approved",
      summary: SKIP_SUMMARY,
      approvedAt,
      startedAt: design.startedAt ?? approvedAt,
      updatedAt: approvedAt,
    });
    if (this.deps.onApprovedToWorking) {
      await this.deps.onApprovedToWorking(taskId, null);
    }
    return this.deps.taskPlanning.getTask(taskId);
  }

  private saveDesign(
    taskId: string,
    design: DesignArtifactState,
    status?: PlanningTaskStatus,
  ): PlanningTaskWithSubtasks {
    const fresh = this.deps.taskPlanning.getTask(taskId);
    const metadata: Record<string, unknown> = { ...fresh.metadata };
    metadata.design = design;
    const patch: { metadata: Record<string, unknown>; status?: PlanningTaskStatus } = { metadata };
    if (status) patch.status = status;
    return this.deps.taskPlanning.updateTask(taskId, patch);
  }
}

export function registerDesignStageRoutes(
  app: Hono,
  service: DesignStageService,
  requireUser: (c: Context) => unknown,
): void {
  app.post("/api/opc/pipeline/tasks/:id/design/start", async (c) => {
    requireUser(c);
    const parsed = startBodySchema.safeParse(await readJson(c));
    if (!parsed.success) throw new ApiError(400, "design_start_input", zodMessage(parsed.error));
    const task = await service.startDesign(taskIdFrom(c), { runner: parsed.data.runner });
    return c.json(task);
  });

  app.post("/api/opc/pipeline/tasks/:id/design/answer", async (c) => {
    requireUser(c);
    const parsed = answerBodySchema.safeParse(await readJson(c));
    if (!parsed.success) throw new ApiError(400, "design_answer_input", zodMessage(parsed.error));
    const task = await service.answerQuestion(taskIdFrom(c), parsed.data);
    return c.json(task);
  });

  app.post("/api/opc/pipeline/tasks/:id/design/approve", async (c) => {
    requireUser(c);
    const parsed = approveBodySchema.safeParse(await readJson(c));
    if (!parsed.success) throw new ApiError(400, "design_approve_input", zodMessage(parsed.error));
    const result = await service.approveDesign(taskIdFrom(c), parsed.data);
    return c.json(result);
  });

  app.post("/api/opc/pipeline/tasks/:id/design/skip", async (c) => {
    requireUser(c);
    const task = await service.skipDesign(taskIdFrom(c));
    return c.json(task);
  });

  app.post("/api/opc/pipeline/design/sync-plannotator", async (c) => {
    requireUser(c);
    const result = await service.syncPlannotatorDesignReplies();
    return c.json(result);
  });
}

void (null as unknown as PlannotatorBridgeService satisfies PlannotatorBridge);
