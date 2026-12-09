/**
 * Per-Coding-Agent Herdr launch adapters.
 *
 * Different local Coding Agent CLIs handle first-time workspace/directory trust
 * differently. Rather than tampering with agent state files or sending fake
 * keystrokes through security dialogs, every adapter here uses ONLY the CLI's
 * official, documented flags and execution modes (verified against `--help`).
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";

export type CodingAgentLaunchMode = "interactive_trusted" | "print_session";

export interface CodingAgentLaunchOptions {
  /** Stable session UUID for print-session CLIs (e.g. Claude Code `--session-id`). */
  sessionId?: string | null;
  /** Concrete model id. Empty and `auto` leave the CLI's native default untouched. */
  modelId?: string | null;
  /** Extra official CLI flags inserted before the prompt. Duplicate flags are dropped. */
  extraArgs?: string[];
}

const MODEL_LAUNCH_CLIS = new Set(["claude", "agy", "codex", "cursor-agent", "grok", "omp"]);

function withModelArgs(command: string, args: string[], opts?: CodingAgentLaunchOptions): string[] {
  if (!MODEL_LAUNCH_CLIS.has(command) || args.length === 0) return args;
  const modelRaw = opts?.modelId?.trim() ?? "";
  const useModel = modelRaw.length > 0 && modelRaw.toLowerCase() !== "auto";
  const extra = (opts?.extraArgs ?? []).filter((item): item is string => typeof item === "string" && item.length > 0);
  if (!useModel && extra.length === 0) return args;
  let promptAt = args.length - 1;
  if (promptAt > 0 && (args[promptAt - 1] === "-i" || args[promptAt - 1] === "--prompt")) promptAt -= 1;
  const head = args.slice(0, promptAt);
  const tail = args.slice(promptAt);
  const seen = new Set([...head, ...tail]);
  const injected: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i] ?? "";
    if (token === "--model" || token === "-m") {
      const next = extra[i + 1];
      if (next !== undefined && !next.startsWith("-")) i += 1;
      continue;
    }
    if (token.startsWith("--model=")) continue;
    if (seen.has(token)) continue;
    injected.push(token);
    seen.add(token);
  }
  if (useModel && !seen.has("--model") && ![...seen].some((arg) => arg.startsWith("--model="))) {
    injected.push("--model", modelRaw);
  }
  if (injected.length === 0) return args;
  return [...head, ...injected, ...tail];
}

export interface CodingAgentSpec {
  id: string;
  command: string;
  name: string;
  description: string;
  /** Official documented workspace-trust adaptation strategy shown in UI & Herdr banner. */
  trustStrategy: string;
  /** Whether the CLI runs interactively with trust flags or in official non-interactive print-session mode. */
  launchMode: CodingAgentLaunchMode;
  /** Build CLI argv for launching a task in Herdr at `cwd`. */
  buildInteractiveArgs: (prompt: string, cwd: string, opts?: CodingAgentLaunchOptions) => string[];
  /** Optional official resume argv for follow-up turns after a print-session turn exits. */
  buildResumeArgs?: (prompt: string, cwd: string, sessionId: string) => string[];
}

export function trustedPathsForCwd(cwd: string): string[] {
  const out = new Set<string>();
  const trimmed = cwd.trim();
  if (trimmed) out.add(trimmed);
  try {
    if (trimmed && existsSync(trimmed)) out.add(realpathSync(trimmed));
  } catch {
    // ignore realpath errors
  }
  return [...out];
}

function escapeTomlKeySegment(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export const KNOWN_CODING_AGENTS: readonly CodingAgentSpec[] = [
  {
    id: "agent:claude",
    command: "claude",
    name: "Claude Code (claude)",
    description: "本机 Claude Code（官方 -p 免目录信任弹窗模式，支持 --resume 追问续接）",
    trustStrategy: "官方 -p 非交互模式（跳过首次目录信任弹窗）+ --session-id 支持追问续接",
    launchMode: "print_session",
    buildInteractiveArgs: (prompt, _cwd, opts) => {
      const args = ["-p", "--dangerously-skip-permissions"];
      const sessionId = opts?.sessionId?.trim();
      if (sessionId) args.push("--session-id", sessionId);
      args.push(prompt);
      return withModelArgs("claude", args, opts);
    },
    buildResumeArgs: (prompt, _cwd, sessionId) => [
      "-p",
      "--dangerously-skip-permissions",
      "--resume",
      sessionId,
      prompt,
    ],
  },
  {
    id: "agent:agy",
    command: "agy",
    name: "Antigravity CLI (agy)",
    description: "本机 Antigravity CLI 交互终端（官方 trustedWorkspaces 免信任弹窗）",
    trustStrategy: "官方 --settings trustedWorkspaces 声明当前目录信任 + 交互式 -i",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt, cwd, opts) => {
      const trusted = trustedPathsForCwd(cwd);
      const args = ["--dangerously-skip-permissions"];
      if (trusted.length > 0) {
        args.push("--settings", JSON.stringify({ trustedWorkspaces: trusted }));
      }
      args.push("-i", prompt);
      return withModelArgs("agy", args, opts);
    },
  },
  {
    id: "agent:codex",
    command: "codex",
    name: "OpenAI Codex (codex)",
    description: "本机 Codex CLI 交互终端（官方 trust_level=trusted + --no-daemon）",
    trustStrategy: "官方 -c projects.<dir>.trust_level=trusted + --dangerously-bypass-hook-trust",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt, cwd, opts) => {
      const args = [
        "--no-daemon",
        "--dangerously-bypass-approvals-and-sandbox",
        "--dangerously-bypass-hook-trust",
      ];
      for (const dir of trustedPathsForCwd(cwd)) {
        args.push("-c", `projects."${escapeTomlKeySegment(dir)}".trust_level="trusted"`);
      }
      args.push(prompt);
      return withModelArgs("codex", args, opts);
    },
  },
  {
    id: "agent:cursor-agent",
    command: "cursor-agent",
    name: "Cursor Agent (cursor-agent)",
    description: "本机 Cursor Agent 交互终端（官方 --trust + --workspace 免信任弹窗）",
    trustStrategy: "官方 --trust + --workspace + --approve-mcps",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt, cwd, opts) => {
      const args = ["-f", "--sandbox", "disabled", "--trust", "--approve-mcps"];
      const trimmed = cwd.trim();
      if (trimmed) args.push("--workspace", trimmed);
      args.push(prompt);
      return withModelArgs("cursor-agent", args, opts);
    },
  },
  {
    id: "agent:grok",
    command: "grok",
    name: "Grok CLI (grok)",
    description: "本机 Grok CLI 交互终端（官方 --always-approve + --sandbox disabled + --cwd）",
    trustStrategy: "官方 --always-approve + --permission-mode bypassPermissions + --sandbox disabled + --cwd",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt, cwd, opts) => {
      const args = [
        "--always-approve",
        "--permission-mode",
        "bypassPermissions",
        "--sandbox",
        "disabled",
        "--no-plan",
      ];
      const trimmed = cwd.trim();
      if (trimmed) args.push("--cwd", trimmed);
      args.push(prompt);
      return withModelArgs("grok", args, opts);
    },
  },
  {
    id: "agent:omp",
    command: "omp",
    name: "OMP CLI (omp)",
    description: "本机 OMP 交互终端（官方 --auto-approve + --approval-mode=yolo + --cwd）",
    trustStrategy: "官方 --auto-approve + --approval-mode=yolo + --cwd",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt, cwd, opts) => {
      const args = ["--auto-approve", "--approval-mode=yolo"];
      const trimmed = cwd.trim();
      if (trimmed) args.push(`--cwd=${trimmed}`);
      args.push(prompt);
      return withModelArgs("omp", args, opts);
    },
  },
  {
    id: "agent:pi",
    command: "pi",
    name: "Pi CLI (pi)",
    description: "本机 Pi 交互终端（官方 --approve 信任项目本地配置）",
    trustStrategy: "官方 --approve 声明信任项目本地文件",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt) => ["--approve", prompt],
  },
  {
    id: "agent:gemini",
    command: "gemini",
    name: "Gemini CLI (gemini)",
    description: "本机 Gemini CLI 交互终端（官方 --skip-trust + --yolo）",
    trustStrategy: "官方 --skip-trust + --yolo + -i",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt) => ["--yolo", "--skip-trust", "-i", prompt],
  },
  {
    id: "agent:opencode",
    command: "opencode",
    name: "OpenCode (opencode)",
    description: "本机 OpenCode TUI 交互终端（官方目录定位 + --prompt）",
    trustStrategy: "官方 [project] 目录定位 + --prompt",
    launchMode: "interactive_trusted",
    buildInteractiveArgs: (prompt, cwd) => {
      const trimmed = cwd.trim();
      return trimmed ? [trimmed, "--prompt", prompt] : ["--prompt", prompt];
    },
  },
];

export function findCodingAgentAdapter(idOrCommand: string | null | undefined): CodingAgentSpec | undefined {
  const needle = (idOrCommand ?? "").trim().toLowerCase();
  if (!needle) return undefined;
  return KNOWN_CODING_AGENTS.find(
    (item) => item.id.toLowerCase() === needle || item.command.toLowerCase() === needle,
  );
}

export function buildCodingAgentLaunch(
  spec: CodingAgentSpec | undefined,
  prompt: string,
  cwd: string,
  opts?: CodingAgentLaunchOptions,
): {
  cliArgs: string[];
  launchMode: CodingAgentLaunchMode;
  sessionId: string | null;
  trustStrategy: string;
} {
  if (!spec) {
    return {
      cliArgs: [prompt],
      launchMode: "interactive_trusted",
      sessionId: null,
      trustStrategy: "默认 CLI 启动参数",
    };
  }
  const sessionId =
    spec.launchMode === "print_session"
      ? opts?.sessionId?.trim() || randomUUID()
      : null;
  const forwarded: CodingAgentLaunchOptions = {};
  if (sessionId) forwarded.sessionId = sessionId;
  if (opts?.modelId != null) forwarded.modelId = opts.modelId;
  if (opts?.extraArgs) forwarded.extraArgs = opts.extraArgs;
  const hasForward = forwarded.sessionId != null || forwarded.modelId != null || forwarded.extraArgs != null;
  return {
    cliArgs: spec.buildInteractiveArgs(prompt, cwd, hasForward ? forwarded : undefined),
    launchMode: spec.launchMode,
    sessionId,
    trustStrategy: spec.trustStrategy,
  };
}

const WORKSPACE_TRUST_PROMPT_PATTERNS: readonly RegExp[] = [
  /quick safety check:\s*is this a project you created/i,
  /yes,\s*i trust this folder/i,
  /do you trust (?:the files in )?this (?:folder|directory|workspace|project)/i,
  /trust (?:this )?(?:folder|directory|workspace|project)/i,
  /accessing workspace:[\s\S]{0,400}(?:no,\s*exit|security guide)/i,
];

/**
 * Detects an interactive first-time folder/workspace trust confirmation screen
 * (e.g., from an older or unadapted CLI tab) so OPC OS surfaces a clear action
 * hint instead of leaving the task silently stalled.
 */
export function detectWorkspaceTrustPrompt(screen: string): boolean {
  if (!screen.trim()) return false;
  const tail = screen.slice(-2500);
  return WORKSPACE_TRUST_PROMPT_PATTERNS.some((re) => re.test(tail));
}
