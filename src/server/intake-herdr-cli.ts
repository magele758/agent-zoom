/**
 * Interactive Herdr CLI intake.
 *
 * Launches a local coding agent inside a Herdr tab. The agent reads the repo,
 * then files OPC OS todos through a reverse hook. Only the sha256 of the
 * callback token is stored; the prompt never contains the raw token.
 */
import { execFile } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Context, Hono } from "hono";
import type { HerdrFlowDispatchParams, IntakeCliCreatedTask, IntakeCliSessionView, PipelineExecutorOption, PipelineStage } from "../execution-pipeline-types.ts";
import {
  KNOWN_CODING_AGENTS,
  buildEnrichedPath,
  hashCallbackToken,
  resolveExecutableInPath,
  sanitizeHerdrFlowParams,
  type DirectExecFn,
  type ExecutorScanResult,
} from "./herdr-direct-dispatch.ts";
import { resolveProjectHerdrSpace } from "./herdr-space-router.ts";
import { closeHerdrTerminalAndTab } from "./herdr-tab-cleanup.ts";
import { ApiError } from "./logic.ts";

const execFileAsync = promisify(execFile);

const HC_TIMEOUT_MS = 10_000;
const TERMINAL_RE = /^(?:[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const INTAKE_TODO_CURL =
  `curl -fsS --noproxy '*' -X POST "$OPC_INTAKE_TODO_URL" -H "Authorization: Bearer $OPC_INTAKE_TOKEN" -H "Content-Type: application/json" -d`;
const ZSH_MITM_UNSET =
  "unset AWS_CA_BUNDLE CURL_CA_BUNDLE GIT_SSL_CAINFO GRPC_DEFAULT_SSL_ROOTS_FILE_PATH NODE_EXTRA_CA_CERTS PIP_CERT REQUESTS_CA_BUNDLE SSL_CERT_FILE npm_config_cafile HTTP_PROXY HTTPS_PROXY http_proxy https_proxy";
const ZSHRC_SOURCE = '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" >/dev/null 2>&1';

const CREATE_SESSIONS_SQL = `
CREATE TABLE IF NOT EXISTS opc_intake_cli_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  executor_name TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  repo_path TEXT NOT NULL,
  herdr_terminal TEXT NOT NULL DEFAULT '',
  herdr_space_id TEXT NOT NULL DEFAULT '',
  herdr_space_name TEXT NOT NULL DEFAULT '',
  herdr_tab_id TEXT NOT NULL DEFAULT '',
  cleaned_tab INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT NOT NULL,
  prompt_preview TEXT NOT NULL DEFAULT '',
  created_tasks_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

export interface IntakeCliAdmitInput {
  project: string;
  title: string;
  description: string;
  verifyCommand?: string;
  priority?: number;
  tags?: string[];
  executorId?: string | null;
  herdrFlow?: HerdrFlowDispatchParams | null;
  sourceRef: string;
}

export interface IntakeHerdrCliDeps {
  db: DatabaseSync;
  scanExecutors: (forceRefresh?: boolean) => Promise<ExecutorScanResult>;
  resolveRepoPath?: (project: string) => string | null;
  loadProjectsContext?: () => Promise<Array<{ name: string; repoPath: string | null }>> | Array<{ name: string; repoPath: string | null }>;
  admitTodo: (input: IntakeCliAdmitInput) => Promise<{ taskId: string; project: string; title: string; stage: PipelineStage }>;
  callbackBaseUrl?: string;
  execFn?: DirectExecFn;
  hcBin?: string;
  herdrAppBin?: string;
  autoCleanupAfterHookMs?: number;
}

export interface CliIntakePromptOptions {
  text: string;
  project?: string | null;
  cwd: string;
  projects?: Array<{ name: string; repoPath: string | null }>;
}

export interface IntakeCliLaunchInput {
  text: string;
  projectHint?: string | null;
  executorId?: string | null;
  cwd?: string | null;
  forceNew?: boolean;
}

interface SessionRow {
  id: string;
  owner_id: string;
  status: string;
  executor_id: string;
  executor_name: string;
  project: string;
  repo_path: string;
  herdr_terminal: string;
  herdr_space_id: string;
  herdr_space_name: string;
  herdr_tab_id: string;
  cleaned_tab: number | bigint;
  token_hash: string;
  prompt_preview: string;
  created_tasks_json: string;
  created_at: string;
  updated_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function requireOwner(ownerId: string): string {
  const id = ownerId.trim();
  if (!id) throw new ApiError(401, "intake_owner", "请打开本机用户会话。");
  return id;
}

function requireText(text: string, emptyMessage: string): string {
  const value = text.trim();
  if (!value) throw new ApiError(400, "intake_input", emptyMessage);
  if (value.length > 20_000) throw new ApiError(400, "intake_input", "内容过长，请精简后再发送。");
  return value;
}

function clipLabel(value: string, max: number): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return (clean || "需求拆解").slice(0, max);
}

function redact(value: string, token: string): string {
  return token ? value.split(token).join("***") : value;
}

function readString(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function readPriority(value: unknown): number | undefined {
  const n = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value)
      : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 10) return undefined;
  return n;
}

function readTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 12);
  return tags.length > 0 ? tags : undefined;
}

function readExecutor(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, 120);
  return trimmed || null;
}

function asStage(value: unknown): PipelineStage {
  return value === "todo" || value === "design" || value === "working" || value === "finish" ? value : "todo";
}

function asSessionStatus(value: string): IntakeCliSessionView["status"] {
  return value === "running" || value === "closed" || value === "failed" ? value : "failed";
}

function orNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function isCreatedTask(value: unknown): value is IntakeCliCreatedTask {
  if (!asRecord(value)) return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.taskId === "string"
    && typeof rec.project === "string"
    && typeof rec.title === "string"
    && typeof rec.createdAt === "string"
    && (rec.stage === "todo" || rec.stage === "design" || rec.stage === "working" || rec.stage === "finish");
}

function parseCreatedTasks(raw: string): IntakeCliCreatedTask[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isCreatedTask) : [];
  } catch {
    return [];
  }
}

function toView(row: SessionRow): IntakeCliSessionView {
  return {
    id: row.id,
    status: asSessionStatus(row.status),
    executorId: row.executor_id,
    executorName: row.executor_name,
    project: orNull(row.project),
    repoPath: row.repo_path,
    herdrTerminal: orNull(row.herdr_terminal),
    herdrSpaceId: orNull(row.herdr_space_id),
    herdrSpaceName: orNull(row.herdr_space_name),
    herdrTabId: orNull(row.herdr_tab_id),
    cleanedTab: Number(row.cleaned_tab) === 1,
    promptPreview: row.prompt_preview,
    createdTasks: parseCreatedTasks(row.created_tasks_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function intakeTokenMatches(supplied: string, storedHash: string): boolean {
  const token = supplied.trim();
  const hash = storedHash.trim();
  if (!token || !hash) return false;
  const computed = Buffer.from(hashCallbackToken(token), "hex");
  const expected = Buffer.from(hash, "hex");
  if (computed.length !== expected.length || computed.length === 0) return false;
  return timingSafeEqual(computed, expected);
}

function assertDirectory(raw: string): string {
  const abs = resolve(raw);
  let ok = false;
  try {
    ok = existsSync(abs) && statSync(abs).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) throw new ApiError(400, "invalid_repo_path", `工作目录不存在：${abs}`);
  return abs;
}

function shellSingleQuotedJson(value: unknown): string {
  const json = JSON.stringify(value) ?? "";
  if (json.includes("'")) throw new Error("intake curl example must stay inside single quotes");
  return `'${json}'`;
}

function projectLines(projects: Array<{ name: string; repoPath: string | null }>): string[] {
  if (projects.length === 0) return ["- （当前没有已登记项目，请直接阅读工作目录中的代码）"];
  return projects.slice(0, 40).map((item) => {
    const name = item.name.replace(/[\r\n]/g, " ").trim();
    return item.repoPath ? `- ${name}（${item.repoPath}）` : `- ${name}（未绑定目录）`;
  });
}

export function buildCliIntakePrompt(opts: CliIntakePromptOptions): string {
  const exampleProject = (opts.project?.trim() || "default").replace(/['"\\\r\n]/g, "").slice(0, 80) || "default";
  const one = {
    project: exampleProject,
    title: "具体交付标题",
    description: "在真实代码里确认后的改动范围与验收标准",
    verifyCommand: "npm test",
    priority: 5,
    tags: ["intake"],
  };
  const batch = {
    todos: [
      { project: exampleProject, title: "交付一", description: "说明一", verifyCommand: "npm test" },
      { project: exampleProject, title: "交付二", description: "说明二" },
    ],
  };
  return [
    "你是运行在 Herdr 里的 OPC OS 需求拆解助手。请把用户需求落成可执行的 Todo，并通过已注入的环境变量直接写入 OPC OS Todo 看板。",
    "",
    "## 用户需求",
    opts.text.trim() || "（空）",
    "",
    "## 目标项目与工作目录",
    `- 项目：${opts.project?.trim() || "未指定"}`,
    `- 工作目录：${opts.cwd}`,
    "",
    "## 已知 OPC OS 项目",
    ...projectLines(opts.projects ?? []),
    "",
    "## 怎么做",
    "1. 先在工作目录里交互式查看真实代码、配置和测试（仅做轻量只读定位，最多读 3–5 个关键文件；禁止修改代码、禁止跑 npm test / npm run build / tsc 等耗时命令）。",
    "2. 把需求拆成可独立交付的具体事项（简单需求 1 条，复杂需求最多 5 条）。每条 Todo 写清标题、改动范围和验收方式。",
    "3. 拆完后尽快（目标 30 秒内）用下面的 curl 创建 1 条 Todo，或用 {\"todos\":[...]} 一次批量创建，最多 12 条。",
    "4. Token 只通过环境变量 $OPC_INTAKE_TOKEN 使用。不要把 Token 明文写进文件、日志、提交或回复。",
    "5. 省略 project 时，服务端使用本次会话的目标项目；会话也未指定时回落到 default。",
    "",
    "## 创建 1 条 Todo",
    `${INTAKE_TODO_CURL} ${shellSingleQuotedJson(one)}`,
    "",
    "## 批量创建",
    `${INTAKE_TODO_CURL} ${shellSingleQuotedJson(batch)}`,
  ].join("\n");
}

function resolveTool(
  explicit: string | undefined,
  envName: "HC_BIN" | "HERDR_APP_BIN",
  command: string,
  appFallback: string,
  enrichedPath: string,
): string {
  const preferred = explicit?.trim() || process.env[envName]?.trim();
  if (preferred) return preferred;
  const found = resolveExecutableInPath(command, enrichedPath);
  if (found) return found;
  try {
    accessSync(appFallback, constants.X_OK);
    return appFallback;
  } catch {
    return command;
  }
}

function hookItems(body: Record<string, unknown>): unknown[] {
  if (Array.isArray(body.todos)) return body.todos;
  if ("todos" in body) throw new ApiError(400, "bad_todo", "todos 必须是数组");
  return [body];
}

function normalizeTodo(raw: unknown, fallbackProject: string, sessionId: string, index: number): IntakeCliAdmitInput {
  const rec = asRecord(raw);
  if (!rec) throw new ApiError(400, "bad_todo", "每条 Todo 必须是对象");
  const title = readString(rec.title, 200);
  if (!title) throw new ApiError(400, "bad_todo", "Todo 缺少标题");
  const project = readString(rec.project, 200) || fallbackProject;
  const verifyCommand = readString(rec.verifyCommand, 1000);
  const priority = readPriority(rec.priority);
  const tags = readTags(rec.tags);
  const executorId = Object.prototype.hasOwnProperty.call(rec, "executorId") ? readExecutor(rec.executorId) : undefined;
  const herdrFlow = asRecord(rec.herdrFlow) ? sanitizeHerdrFlowParams(rec.herdrFlow) : undefined;
  return {
    project,
    title,
    description: readString(rec.description, 8000),
    sourceRef: `cli-intake:${sessionId}#${index + 1}`.slice(0, 300),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(tags ? { tags } : {}),
    ...(executorId !== undefined ? { executorId } : {}),
    ...(herdrFlow ? { herdrFlow } : {}),
  };
}

function parseHookBody(rawBody: unknown): Record<string, unknown> {
  if (typeof rawBody === "string" && rawBody.length > 262_144) {
    throw new ApiError(400, "bad_json", "请求体过大");
  }
  let value = rawBody;
  if (typeof rawBody === "string") {
    const trimmed = rawBody.trim();
    if (!trimmed) throw new ApiError(400, "bad_json", "请求体不能为空");
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      throw new ApiError(400, "bad_json", "请求体 JSON 格式不正确");
    }
  }
  const rec = asRecord(value);
  if (!rec) throw new ApiError(400, "bad_json", "请求体必须是 JSON 对象");
  return rec;
}

function ownerIdFrom(requireUser: (c: Context) => unknown, c: Context): string {
  let principal: unknown;
  try {
    principal = requireUser(c);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(401, "intake_owner", "请打开本机用户会话。");
  }
  if (typeof principal === "string") return requireOwner(principal);
  const id = principal && typeof principal === "object" && "id" in principal && typeof principal.id === "string"
    ? principal.id
    : "";
  return requireOwner(id);
}

async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  return parseHookBody(await c.req.text());
}

export class IntakeHerdrCliService {
  constructor(private readonly deps: IntakeHerdrCliDeps) {
    this.deps.db.exec(CREATE_SESSIONS_SQL);
  }

  async launchSession(ownerId: string, input: IntakeCliLaunchInput): Promise<IntakeCliSessionView> {
    const owner = requireOwner(ownerId);
    const text = requireText(input.text, "请先写下需求。");
    const projects = await this.loadProjects();
    const explicitProject = readString(input.projectHint, 200);
    const inferred = !explicitProject ? this.inferProjectFromText(text, projects) : null;
    const project = explicitProject || inferred?.name || "";
    const cwd = this.resolveCwd(input, inferred?.repoPath ?? null);
    const { executor, spec } = await this.pickExecutor(input.executorId);
    await this.retireStaleSessions(owner);

    const sessionId = `ics_${randomUUID()}`;
    const token = randomBytes(24).toString("hex");
    const tokenHash = hashCallbackToken(token);
    const prompt = redact(buildCliIntakePrompt({ text, project, cwd, projects }), token);
    const promptPreview = prompt.slice(0, 600);
    const now = nowIso();
    const cleanId = sessionId.replace(/[^a-z0-9]/gi, "").toLowerCase();
    const tabId = `tbint${cleanId.slice(-14)}`;
    const termName = `intake-${cleanId.slice(-14)}`;
    const spaceTitle = `[OPC 需求] ${clipLabel(redact(project || text, token), 24)}`;
    const tabTitle = `[OPC 需求] ${clipLabel(redact(text, token), 24)}`;

    const env = this.enrichedEnv();
    const enrichedPath = env.PATH ?? "";
    const hc = this.hcBinary(enrichedPath);
    const herdrApp = this.herdrAppBinary(enrichedPath);
    const resolvedSpace = await resolveProjectHerdrSpace({
      workspace: cwd,
      project: project || null,
      fallbackSpaceId: `spint${cleanId.slice(-14)}`,
      fallbackSpaceName: spaceTitle,
      herdrApp,
      env,
    });
    const spaceName = resolvedSpace.reused ? resolvedSpace.spaceName : spaceTitle;
    const todoUrl = this.todoUrl(sessionId);
    const binPath = executor.binPath?.trim() || spec.command;
    const cliArgs = spec.buildInteractiveArgs(prompt, cwd);
    const shellBin = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
    // `$0` is `--`. `$1..$4` carry session, url, token, and PATH so the token never appears in the script text.
    const envExports = [
      "export HFLOW_WORKER=0",
      'export OPC_INTAKE_SESSION_ID="$1"',
      'export OPC_INTAKE_TODO_URL="$2"',
      'export OPC_INTAKE_TOKEN="$3"',
      'export PATH="$PATH:$4"',
      "shift 4",
      '"$@"',
    ];
    const shellBootstrap = (shellBin === "/bin/zsh" ? [ZSH_MITM_UNSET, ZSHRC_SOURCE, ...envExports] : envExports).join("; ");
    const hcArgs = [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--no-notify",
      "--name",
      termName,
      "--cwd",
      cwd,
      "--label",
      "opc.source=cli-intake",
      "--label",
      `opc.session=${sessionId}`,
      "--label",
      `opc.project=${(project || "default").replace(/[\r\n]/g, " ").slice(0, 120)}`,
      "--label",
      `herdr.space=${resolvedSpace.spaceId}`,
      "--label",
      `herdr.tab=${tabId}`,
      "--",
      shellBin,
      "-lc",
      shellBootstrap,
      "--",
      sessionId,
      todoUrl,
      token,
      enrichedPath,
      binPath,
      ...cliArgs,
    ];

    let stdout = "";
    try {
      const res = await this.exec()(hc, hcArgs, { timeout: HC_TIMEOUT_MS, maxBuffer: 512 * 1024, env });
      stdout = res.stdout;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new ApiError(502, "herdr_launch_failed", `向 Herdr 启动 ${executor.name} 失败：${msg.slice(0, 300)}`);
    }

    let terminal = termName;
    try {
      const parsed = JSON.parse(stdout) as { address?: unknown; id?: unknown };
      if (typeof parsed.address === "string" && parsed.address.trim()) terminal = parsed.address.trim();
      else if (typeof parsed.id === "string" && parsed.id.trim()) terminal = parsed.id.trim();
    } catch {
      // keep the requested terminal name
    }

    this.deps.db.prepare(
      `INSERT INTO opc_intake_cli_sessions (
        id, owner_id, status, executor_id, executor_name, project, repo_path,
        herdr_terminal, herdr_space_id, herdr_space_name, herdr_tab_id, cleaned_tab,
        token_hash, prompt_preview, created_tasks_json, created_at, updated_at
      ) VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '[]', ?, ?)`,
    ).run(
      sessionId,
      owner,
      executor.id,
      executor.name,
      project,
      cwd,
      terminal,
      resolvedSpace.spaceId,
      spaceName,
      tabId,
      tokenHash,
      promptPreview,
      now,
      now,
    );

    await this.renameBestEffort({ herdrApp, env, spaceId: resolvedSpace.spaceId, tabId, terminal, spaceTitle, tabTitle, reused: resolvedSpace.reused });
    return toView(this.mustRow(sessionId));
  }

  async getLatestSession(ownerId: string): Promise<IntakeCliSessionView | null> {
    const owner = requireOwner(ownerId);
    const row = this.deps.db.prepare(
      "SELECT * FROM opc_intake_cli_sessions WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(owner) as SessionRow | undefined;
    if (!row) return null;
    return this.probeRunning(row);
  }

  async sendFollowup(ownerId: string, sessionId: string, message: string): Promise<{ ok: true; session: IntakeCliSessionView }> {
    const row = this.mustOwned(requireOwner(ownerId), sessionId.trim());
    const text = requireText(message, "消息不能为空");
    if (row.status !== "running" || !row.herdr_terminal.trim()) {
      throw new ApiError(409, "intake_session_inactive", "没有可发送消息的运行中 Herdr 会话");
    }
    if (!TERMINAL_RE.test(row.herdr_terminal.trim())) {
      throw new ApiError(400, "invalid_terminal", "无效的 Herdr 终端地址");
    }
    const env = this.enrichedEnv();
    const hc = this.hcBinary(env.PATH ?? "");
    try {
      await this.exec()(hc, ["send", row.herdr_terminal.trim(), text], { timeout: 6000, env });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new ApiError(502, "herdr_send_failed", `向 Herdr 发送消息失败：${msg.slice(0, 300)}`);
    }
    const now = nowIso();
    this.deps.db.prepare("UPDATE opc_intake_cli_sessions SET updated_at = ? WHERE id = ?").run(now, row.id);
    return { ok: true, session: toView({ ...row, updated_at: now }) };
  }

  async closeSession(
    ownerId: string,
    sessionId: string,
  ): Promise<{ ok: true; killedTerminal: boolean; closedTab: boolean; session: IntakeCliSessionView }> {
    const row = this.mustOwned(requireOwner(ownerId), sessionId.trim());
    const env = this.enrichedEnv();
    const path = env.PATH ?? "";
    const result = await closeHerdrTerminalAndTab({
      execFn: this.exec(),
      hcBin: this.hcBinary(path),
      herdrAppBin: this.herdrAppBinary(path),
      env,
      terminal: row.herdr_terminal,
      tabId: row.herdr_tab_id,
    });
    const now = nowIso();
    const tabId = row.herdr_tab_id.trim() || result.resolvedTabId || "";
    this.deps.db.prepare(
      `UPDATE opc_intake_cli_sessions
       SET status = 'closed', cleaned_tab = 1, herdr_tab_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(tabId, now, row.id);
    return {
      ok: true,
      killedTerminal: result.killedTerminal,
      closedTab: result.closedTab,
      session: toView({ ...row, status: "closed", cleaned_tab: 1, herdr_tab_id: tabId, updated_at: now }),
    };
  }

  async createTodosFromHook(
    sessionId: string,
    suppliedToken: string,
    rawBody: unknown,
  ): Promise<{ ok: true; sessionId: string; created: IntakeCliCreatedTask[] }> {
    const id = sessionId.trim();
    const row = id ? this.rowById(id) : undefined;
    if (!row || !intakeTokenMatches(suppliedToken ?? "", row.token_hash)) {
      throw new ApiError(401, "unauthorized", "Intake token 无效或缺失");
    }
    const items = hookItems(parseHookBody(rawBody));
    if (items.length === 0) throw new ApiError(400, "bad_todo", "没有可创建的 Todo");
    if (items.length > 12) throw new ApiError(400, "too_many_todos", "单次最多创建 12 条 Todo");
    const fallbackProject = row.project.trim() || "default";
    const specs = items.map((item, index) => normalizeTodo(item, fallbackProject, row.id, index));
    const created: IntakeCliCreatedTask[] = [];
    let all = parseCreatedTasks(row.created_tasks_json);
    for (const spec of specs) {
      const admitted = await this.deps.admitTodo(spec);
      const entry: IntakeCliCreatedTask = {
        taskId: admitted.taskId,
        project: admitted.project,
        title: admitted.title,
        stage: asStage(admitted.stage),
        createdAt: nowIso(),
      };
      created.push(entry);
      all = [...all, entry];
      this.deps.db.prepare(
        "UPDATE opc_intake_cli_sessions SET created_tasks_json = ?, updated_at = ? WHERE id = ?",
      ).run(JSON.stringify(all), entry.createdAt, row.id);
    }
    const cleanupMs = this.deps.autoCleanupAfterHookMs ?? 6000;
    if (cleanupMs > 0 && row.status === "running" && (row.herdr_terminal.trim() || row.herdr_tab_id.trim())) {
      const timer = setTimeout(() => {
        const latest = this.rowById(row.id);
        if (!latest || latest.status !== "running" || Number(latest.cleaned_tab) === 1) return;
        void this.closeSession(latest.owner_id, latest.id).catch(() => undefined);
      }, cleanupMs);
      timer.unref?.();
    }
    return { ok: true, sessionId: row.id, created };
  }

  private inferProjectFromText(
    text: string,
    projects: Array<{ name: string; repoPath: string | null }>,
  ): { name: string; repoPath: string | null } | null {
    const lower = text.toLowerCase();
    let best: { item: { name: string; repoPath: string | null }; score: number } | null = null;
    for (const item of projects) {
      if (!item.name || item.name === "default") continue;
      const candidates = [
        item.name.toLowerCase(),
        item.name.split("/").filter(Boolean).at(-1)?.toLowerCase() ?? "",
        item.repoPath ? item.repoPath.split("/").filter(Boolean).at(-1)?.toLowerCase() ?? "" : "",
      ].filter((c) => c.length >= 3);
      for (const token of candidates) {
        if (lower.includes(token)) {
          const score = token.length + (item.repoPath ? 10 : 0);
          if (!best || score > best.score) best = { item, score };
        }
      }
    }
    return best?.item ?? null;
  }

  private resolveCwd(input: IntakeCliLaunchInput, inferredRepoPath: string | null = null): string {
    const explicit = input.cwd?.trim();
    if (explicit) return assertDirectory(explicit);
    const hint = input.projectHint?.trim();
    if (hint && this.deps.resolveRepoPath) {
      const resolved = this.deps.resolveRepoPath(hint);
      if (resolved?.trim()) return assertDirectory(resolved);
    }
    if (inferredRepoPath?.trim()) {
      try {
        return assertDirectory(inferredRepoPath);
      } catch {
        // fall through to cwd
      }
    }
    return assertDirectory(process.cwd());
  }

  private async pickExecutor(executorId?: string | null): Promise<{ executor: PipelineExecutorOption; spec: (typeof KNOWN_CODING_AGENTS)[number] }> {
    const scan = await this.deps.scanExecutors(false);
    const coding = scan.executors.filter((item) => item.kind === "coding_agent" && item.available);
    const requested = executorId?.trim() || "";
    let executor: PipelineExecutorOption | undefined;
    if (requested && requested !== "auto") {
      executor = coding.find((item) => item.id === requested || item.command === requested);
      if (!executor) throw new ApiError(400, "executor_not_available", `指定的 Coding Agent「${requested}」当前不可用。`);
    } else {
      executor = (scan.defaultExecutorId ? coding.find((item) => item.id === scan.defaultExecutorId) : undefined) ?? coding[0];
      if (!executor) {
        throw new ApiError(400, "executor_not_available", "本机没有可用的 Coding Agent，请先安装 claude / codex / agy 等 CLI。");
      }
    }
    const spec = KNOWN_CODING_AGENTS.find((item) => item.id === executor.id || item.command === executor.command);
    if (!spec) throw new ApiError(400, "executor_not_available", `无法为 ${executor.name} 构造官方交互启动参数。`);
    return { executor, spec };
  }

  private async loadProjects(): Promise<Array<{ name: string; repoPath: string | null }>> {
    if (!this.deps.loadProjectsContext) return [];
    const loaded = await this.deps.loadProjectsContext();
    if (!Array.isArray(loaded)) return [];
    return loaded
      .filter((item): item is { name: string; repoPath: string | null } => Boolean(item) && typeof item?.name === "string" && item.name.trim().length > 0)
      .map((item) => ({
        name: item.name.trim().slice(0, 200),
        repoPath: typeof item.repoPath === "string" && item.repoPath.trim() ? item.repoPath.trim() : null,
      }))
      .slice(0, 40);
  }

  private async retireStaleSessions(ownerId: string): Promise<void> {
    const rows = this.deps.db.prepare(
      `SELECT * FROM opc_intake_cli_sessions
       WHERE owner_id = ? AND cleaned_tab = 0 AND (herdr_terminal <> '' OR herdr_tab_id <> '')`,
    ).all(ownerId) as unknown as SessionRow[];
    if (rows.length === 0) return;
    const env = this.enrichedEnv();
    const path = env.PATH ?? "";
    for (const row of rows) {
      await closeHerdrTerminalAndTab({
        execFn: this.exec(),
        hcBin: this.hcBinary(path),
        herdrAppBin: this.herdrAppBinary(path),
        env,
        terminal: row.herdr_terminal,
        tabId: row.herdr_tab_id,
      });
      const status = row.status === "running" ? "closed" : row.status;
      this.deps.db.prepare(
        "UPDATE opc_intake_cli_sessions SET status = ?, cleaned_tab = 1, updated_at = ? WHERE id = ?",
      ).run(status, nowIso(), row.id);
    }
  }

  private async probeRunning(row: SessionRow): Promise<IntakeCliSessionView> {
    const terminal = row.herdr_terminal.trim();
    if (row.status !== "running" || !terminal || !TERMINAL_RE.test(terminal)) return toView(row);
    try {
      const env = this.enrichedEnv();
      const { stdout } = await this.exec()(this.hcBinary(env.PATH ?? ""), ["get", "--json", terminal], { timeout: 3000, env });
      const info = JSON.parse(stdout) as { state?: unknown; status?: unknown; exit_code?: unknown };
      const state = typeof info.state === "string" ? info.state : "";
      const status = typeof info.status === "string"
        ? info.status
        : info.status && typeof info.status === "object" && typeof (info.status as { state?: unknown }).state === "string"
          ? String((info.status as { state: string }).state)
          : "";
      const exitCode = typeof info.exit_code === "number" ? info.exit_code : null;
      const finished = state === "finished" || status === "done" || status === "error" || status === "failed";
      if (!finished) return toView(row);
      const next = status === "error" || status === "failed" || (exitCode !== null && exitCode !== 0) ? "failed" : "closed";
      const now = nowIso();
      this.deps.db.prepare("UPDATE opc_intake_cli_sessions SET status = ?, updated_at = ? WHERE id = ?").run(next, now, row.id);
      return toView({ ...row, status: next, updated_at: now });
    } catch {
      return toView(row);
    }
  }

  private async renameBestEffort(input: {
    herdrApp: string;
    env: NodeJS.ProcessEnv;
    spaceId: string;
    tabId: string;
    terminal: string;
    spaceTitle: string;
    tabTitle: string;
    reused: boolean;
  }): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const { stdout } = await this.exec()(input.herdrApp, ["ls"], { timeout: 1200, env: input.env });
        const state = JSON.parse(stdout) as { spaces?: Array<{ id?: string; tabs?: Array<{ id?: string }> }> };
        const space = state.spaces?.find((item) => item.id === input.spaceId);
        const ready = space?.tabs?.some((tab) => tab.id === input.tabId) ?? false;
        if (ready) {
          if (!input.reused) {
            await this.exec()(input.herdrApp, ["do", "space.rename", "--id", input.spaceId, "--name", input.spaceTitle], {
              timeout: 1200,
              env: input.env,
            }).catch(() => undefined);
          }
          await this.exec()(input.herdrApp, ["do", "tab.rename", "--id", input.tabId, "--name", input.tabTitle], {
            timeout: 1200,
            env: input.env,
          }).catch(() => undefined);
          await this.exec()(input.herdrApp, ["do", "agent.focus", "--terminal", input.terminal], {
            timeout: 1200,
            env: input.env,
          }).catch(() => undefined);
          return;
        }
      } catch {
        return;
      }
      if (attempt < 5) await delay(150);
    }
  }

  private todoUrl(sessionId: string): string {
    const base = this.deps.callbackBaseUrl?.trim()
      || process.env.OPC_PUBLIC_URL?.trim()
      || `http://127.0.0.1:${process.env.PORT ?? 8791}`;
    return `${base.replace(/\/+$/, "")}/api/opc/pipeline-hooks/intake/${encodeURIComponent(sessionId)}/todos`;
  }

  private exec(): DirectExecFn {
    return this.deps.execFn ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: "utf8" }));
  }

  private enrichedEnv(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: buildEnrichedPath(process.env.PATH ?? "") };
  }

  private hcBinary(enrichedPath: string): string {
    return resolveTool(
      this.deps.hcBin,
      "HC_BIN",
      "hc",
      join(homedir(), ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"),
      enrichedPath,
    );
  }

  private herdrAppBinary(enrichedPath: string): string {
    return resolveTool(this.deps.herdrAppBin, "HERDR_APP_BIN", "herdr-app", "/Applications/Herdr.app/Contents/MacOS/Herdr", enrichedPath);
  }

  private rowById(id: string): SessionRow | undefined {
    return this.deps.db.prepare("SELECT * FROM opc_intake_cli_sessions WHERE id = ?").get(id) as SessionRow | undefined;
  }

  private mustRow(id: string): SessionRow {
    const row = this.rowById(id);
    if (!row) throw new ApiError(404, "intake_session_not_found", "找不到该 CLI 会话");
    return row;
  }

  private mustOwned(ownerId: string, sessionId: string): SessionRow {
    if (!sessionId) throw new ApiError(404, "intake_session_not_found", "找不到该 CLI 会话");
    const row = this.deps.db.prepare(
      "SELECT * FROM opc_intake_cli_sessions WHERE id = ? AND owner_id = ?",
    ).get(sessionId, ownerId) as SessionRow | undefined;
    if (!row) throw new ApiError(404, "intake_session_not_found", "找不到该 CLI 会话");
    return row;
  }
}

export function registerIntakeHerdrCliRoutes(
  app: Hono,
  service: IntakeHerdrCliService,
  requireUser: (c: Context) => unknown,
): void {
  app.get("/api/opc/intake/cli-session", async (c) => {
    const ownerId = ownerIdFrom(requireUser, c);
    c.header("Cache-Control", "no-store");
    return c.json({ session: await service.getLatestSession(ownerId) });
  });

  app.post("/api/opc/intake/cli-launch", async (c) => {
    const ownerId = ownerIdFrom(requireUser, c);
    c.header("Cache-Control", "no-store");
    const body = await readJsonObject(c);
    const session = await service.launchSession(ownerId, {
      text: typeof body.text === "string" ? body.text : "",
      projectHint: typeof body.projectHint === "string" ? body.projectHint : null,
      executorId: typeof body.executorId === "string" ? body.executorId : body.executorId === null ? null : undefined,
      cwd: typeof body.cwd === "string" ? body.cwd : null,
      forceNew: body.forceNew === true,
    });
    return c.json({ session });
  });

  app.post("/api/opc/intake/cli-session/:id/send", async (c) => {
    const ownerId = ownerIdFrom(requireUser, c);
    c.header("Cache-Control", "no-store");
    const body = await readJsonObject(c);
    const message = typeof body.message === "string" ? body.message : typeof body.text === "string" ? body.text : "";
    return c.json(await service.sendFollowup(ownerId, c.req.param("id"), message));
  });

  app.post("/api/opc/intake/cli-session/:id/close", async (c) => {
    const ownerId = ownerIdFrom(requireUser, c);
    c.header("Cache-Control", "no-store");
    return c.json(await service.closeSession(ownerId, c.req.param("id")));
  });

  app.post("/api/opc/pipeline-hooks/intake/:id/todos", async (c) => {
    c.header("Cache-Control", "no-store");
    const bearer = /^Bearer\s+(\S+)/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim() ?? "";
    const headerToken = (c.req.header("x-opc-intake-token") ?? "").trim();
    return c.json(await service.createTodosFromHook(c.req.param("id"), bearer || headerToken, await c.req.text()));
  });
}
