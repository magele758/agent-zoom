import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AvailableRepoOption, ResolvedRepoCandidate, TaskRepoResolution } from "../execution-pipeline-types.ts";

export interface TaskRepoProfile {
  name: string;
  repoPath: string;
  remoteSlug?: string | null;
  aliases?: string[];
  description?: string;
  keywords?: string[];
  readmeExcerpt?: string;
  topEntries?: string[];
  isFallback?: boolean;
}

export interface TaskRepoMatchInput {
  project: string;
  title: string;
  description?: string | null;
  tags?: string[] | null;
  sourceRef?: string | null;
  explicitCwd?: string | null;
}

export interface TaskRepoMatcherOptions {
  /** Fallback repository path when no specific open-source repo matches (e.g., agent-chatroom). */
  fallbackRepoPath?: string | null;
  /** Developer root directories to auto-scan for user-owned open-source git repositories. */
  devRoots?: string[];
  /** GitHub owner username filter for auto-scanned git remotes (default: "magele758"). */
  ownedRemoteOwner?: string;
  /** Optional static or dynamically loaded extra repo profiles (e.g., from kernel assets / repo evolution). */
  extraProfiles?: () => TaskRepoProfile[];
  /** Optional legacy project->path resolver for explicit non-umbrella project bindings. */
  resolveProjectPath?: (project: string) => string | null;
  /** Cache TTL in milliseconds (default: 5 minutes). */
  cacheTtlMs?: number;
}

export function isUmbrellaProjectName(project: string | null | undefined): boolean {
  const clean = (project ?? "").trim().toLowerCase();
  if (!clean) return true;
  return (
    clean === "opc-os" ||
    clean === "opc_os" ||
    clean === "default" ||
    clean === "agent-chatroom" ||
    clean === "agent-chatroom (opc os)" ||
    clean === "agent-zoom" ||
    clean === "system_patrol" ||
    clean === "opc-分析与内核-strata" ||
    clean === "opc-分析与内核"
  );
}

const METADATA_BYTES = 8 * 1024;
const DISPOSABLE_REPO = /(?:-eval-[a-f0-9]+|-fix|-audit-fixes|-remove-confirm|-wt-label|-model-arcitecture)$|^vibe-kanban$/i;
const IGNORED_ENTRIES = new Set([".git", "node_modules", "dist", "build", ".ds_store", "license", "package-lock.json"]);
const STOP_WORDS = new Set((
  "agent agents ai cli app src test tests scripts readme json ts python node github tool tools bot system mcp prompt model llm api web ui data docs " +
  "about add all an and are as at be by can change check code config create for from how improve in into is it new of on or our project repo repository " +
  "run support task that the this to update use using was what when where which will with your zh en md py js toml npm install usage overview quick start " +
  "not performance call react mac board review content engine local build mode open fast real multi single auto check " +
  "修复 更新 增加 添加 优化 实现 支持 说明 文档 测试 项目 系统 功能 任务 问题 方案 检查 使用 处理 当前 如何 快速 开始 介绍 实施 巡检 代码 文件 以及 一个 进行 可以 的 和 " +
  "参考 优先 工程 本地 业务 核心 验证 一条 通过 独立 提示 卡片 工具 核对 方法 步骤 结果 内容 信息 服务 环境 模式 逻辑 能力 策略 流程 场景 配置 数据 状态 管理 接口 组件 需要 应该 确保 避免 自动 手动 评估 排查 梳理 试点 落地 引入 建立 清理 对比 实测 关注 借鉴 对照 针对 基于 结合 同步 强制 默认 现有 高频 长程 团队 个人 日常 开源 仓库 脚本 规则 对话 工作流 自建"
).split(/\s+/));
const CHINESE_TERMS = "知识图谱 记忆 工作台 看板 沙箱 凭据 密码 浏览器插件 网关 股票 量化 八字 紫微 技能 队形 编排 审计 多智能体 知识库 音视频 翻译 面试 商业套件 增长 运维 字幕 间隔复习 闪卡 有声书 分镜 飞书机器人".split(" ");
const SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });

// The first row item identifies eligible repositories. Hints never invent a candidate.
const DOMAIN_HINTS = [
  ["herdr-flow", "hflow|herdr-flow|herdr|队形|赛马|结对|拆解|盲审|AGENTS.md|子 Agent 汇总|证据锚点|对抗评审|异构审查|异构双窗|多 Agent 编排|多 Agent 异步|Vercel Board|信息素|单主循环|异步 Subagent"],
  ["my-raw-agent-sdk", "my-raw-agent-sdk|SkillEvaluator|SkillSpector|EfficientSkill|演化原因账本|deadweight|PreToolUse|TaskCompleted|SKILL.md|Skill 瘦身|Skill 组织|Skill 自动修订|Agent Harness|HarnessCheck|Code Mode|ProblemState|spans|行为录制|录制校验|rust-anything|不可改规约|submit_feedback|Agent 评测|Agent Eval|Harness|skills"],
  ["ppeng-agent-bot", "agent home|ppeng-agent-bot|super bot|bot work|bot rooms"],
  ["learningharness", "learningharness|anki|间隔复习|记忆卡片|闪卡|背诵|复习间隔"],
  ["learn-agent", "learn-agent|proposition graph|自适应学习"],
  ["context-graph", "context-graph|supersede|知识图谱|记忆护城河|上下文编排|Zone 1|Prefix Cache|前缀稳定性|Context Factory|codegraph|图索引|Token 瘦身|长对话上下文|记忆"],
  ["password-one", "password-one|password|凭据|密钥|零知识|vault|scrubber"],
  ["agent-sandbox-microvm", "sandbox|microvm|沙箱|隔离环境|非生产环境安全|stdio MCP"],
  ["chromegate-gateway|chromegate", "chromegate|gateway|Agent 网关|tool_call|Allow/Ask/Block|Effect Sandwich|外发动作|强拦截|聚合 API 路由"],
  ["chrome-plugin-gemini|open-chrome-ai", "open-chrome-ai|chrome-plugin-gemini|Ollama|SGLang|Inkling|本地检索"],
  ["chrome-plugin-interpret|pagelens-interpret", "pagelens-interpret|同传|字幕|youtube|wwdc|coursera"],
  ["pagelens-agent", "pagelens|tiktok|页面分析|商品|浏览器代理"],
  ["enterprise-agentic-kb", "enterprise-agentic-kb|知识库|rag|openkb|Knowledge Factories"],
  ["obsidian-ai-plugin|obsidian-palace", "obsidian|memory palace|vault qa"],
  ["stock-research", "stock-research|stock|股票|akshare|a股|量化|行情|回测"],
  ["aigc-creator-platform", "aigc-creator-platform|FreeVideo|Genie|分镜|导演工作台|视频加速|短片"],
  ["audio-book-generator", "audio-book-generator|audiobook|有声书|朗读|tts"],
  ["local-asr-translate-project|translate-any-video", "translate-any-video|生肉|视频字幕|asr"],
  ["opc-commerce-kit", "opc-commerce-kit|commerce|商业套件|license|ed25519|收银|授权"],
  ["opc-gtm-kit", "opc-gtm-kit|gtm|获客|增长|seo|geo|radar|雷达"],
  ["opc-ops-kit", "opc-ops-kit|ops-kit|OpenObserve|Token/费用面板|运维|tailscale|ssh|fleet|监控|巡检机器|zram|VPS"],
  ["hyper-vibekanban", "hyper-vibekanban|vibekanban|独立工作区|手机上批准"],
  ["agent-termial|agent-term", "agent-term|agent-termial|crt|钥匙串|swift"],
  ["agent-db-research|strata", "agent-db-research|mvcc|wal|transactional database|存储引擎"],
  ["ai-interview-research|super-interview-helper", "super-interview-helper|ai-interview|面试|回声消除|双声道"],
  ["bazi-kanban|bazi-ziwei-learning", "八字|紫微|四柱|排盘|干支"],
  ["cose", "cose|doocs/md|多平台同步"],
  ["agent-chatroom|agent-zoom", "agent-chatroom|opc os|统一执行工作台|执行工作台|dispatch-hub|zoom|四态看板|派发单入口|飞书机器人|Webhook|每合并 PR 成本|存量 PR 上限|Feed 任务卡片|ACP 授权|回归测试集与回执校验"],
].map(([names, hints]) => ({ names: names.split("|"), hints: hints.split("|") }));

function entries(path: string) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readMetadata(path: string): string {
  try {
    if (!statSync(path).isFile()) return "";
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(METADATA_BYTES);
      return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function originSlug(repoPath: string): string | null {
  const path = join(repoPath, ".git", "config");
  let config: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 256 * 1024) return null;
    config = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const origin = config.split(/^\s*(?=\[)/m).find((section) => /^\[remote\s+"origin"\]/i.test(section));
  const url = origin?.match(/^\s*url\s*=\s*(?:"([^"]+)"|([^\s#;]+))/im);
  const remote = url?.[1] ?? url?.[2] ?? "";
  // Match the GitHub hostname explicitly, so another host's owner isn't treated as ours.
  const match = remote.match(/^(?:(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/|(?:[^/@:\s]+@)?github\.com:)([\w.-]+)\/([\w.-]+?)\/?$/i);
  return match ? `${match[1]}/${match[2].replace(/\.git$/i, "")}` : null;
}

function slugLeaf(slug?: string | null): string {
  return slug?.split("/").at(-1) ?? "";
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function cleanReadme(text: string): string {
  return text.replace(/<!--[^]*?(?:-->|$)/g, "")
    .replace(/^ {0,3}(```|~~~)[^\n]*\n[^]*?(?:^ {0,3}\1[^\S\n]*$|$(?![^]))/gm, "")
    .replace(/!?\[!\[[^\]]*\]\([^)]*\)\](?:\([^)]*\)|\[[^\]]*\])/g, "")
    .replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>|https?:\/\/[^\s)>]+/gi, "");
}

function firstParagraph(readme: string): string | undefined {
  const body = readme.replace(/^.*\n[ \t]*[=-]{2,}[ \t]*$/gm, "").replace(/^\s{0,3}#{1,6}\s+.*$/gm, "");
  return body.split(/\r?\n\s*\r?\n/).map((part) => part.trim())
    .find((part) => /^[\p{L}\p{N}*`]/u.test(part))?.replace(/\s+/g, " ");
}

function manifestDescription(text: string, sections: string[]): string | undefined {
  // ponytail: read simple manifest strings from the package table; use a TOML parser if richer values are needed.
  for (const section of sections) {
    const table = text.split(/^\s*(?=\[)/m).find((part) => part.startsWith(`[${section}]`));
    const match = table?.match(/^\s*description\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')/m);
    const description = (match?.[1] ?? match?.[2])?.trim();
    if (description) return description;
  }
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function significant(term: string): boolean {
  return term.length >= 2 && !/^\d+$/.test(term) && term.split(" ").some((word) => !STOP_WORDS.has(word));
}

function tokenize(text: string): string[] {
  const camelParts = text.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const normalized = normalize(text);
  return unique([
    ...normalized.matchAll(/[a-z0-9]+/g),
    ...normalize(camelParts).matchAll(/[a-z0-9]+/g),
  ].map(([word]) => word).concat(
    [...normalized.matchAll(/\p{Script=Han}+/gu)].flatMap(([han]) =>
      [...SEGMENTER.segment(han)].map(({ segment }) => segment)),
    CHINESE_TERMS.filter((term) => normalized.includes(term)),
  )).filter(significant);
}

function readProfile(repoPath: string, remoteSlug: string | null, isFallback: boolean): TaskRepoProfile {
  const name = basename(repoPath);
  let manifest: { name?: unknown; description?: unknown; keywords?: unknown } | null = null;
  try {
    manifest = JSON.parse(readMetadata(join(repoPath, "package.json")));
  } catch {
    // Missing, malformed or larger than the metadata budget.
  }
  const readme = cleanReadme(readMetadata(join(repoPath, "README.md"))).trim()
    || cleanReadme(readMetadata(join(repoPath, "README_CN.md"))).trim();
  const description = ((typeof manifest?.description === "string" && manifest.description.trim())
    || manifestDescription(readMetadata(join(repoPath, "pyproject.toml")), ["project", "tool.poetry"])
    || manifestDescription(readMetadata(join(repoPath, "Cargo.toml")), ["package"])
    || firstParagraph(readme) || "").slice(0, 1200);
  const headings = [...readme.matchAll(/^ {0,3}#{1,6}[ \t]+(.+)$|^([^\n]+)\r?\n[ \t]*[=-]{2,}[ \t]*$/gm)]
    .map((match) => match[1] ?? match[2]);
  const packageKeywords = Array.isArray(manifest?.keywords)
    ? manifest.keywords.filter((keyword): keyword is string => typeof keyword === "string").map((keyword) => keyword.trim())
    : [];
  return {
    name,
    repoPath,
    remoteSlug,
    aliases: unique([name, slugLeaf(remoteSlug), typeof manifest?.name === "string" ? manifest.name.trim() : ""]),
    description,
    keywords: unique([...packageKeywords, ...headings.map(normalize).filter(significant), ...tokenize([description, ...headings].join(" "))]).slice(0, 80),
    readmeExcerpt: readme.slice(0, 1200),
    topEntries: entries(repoPath).map((entry) => entry.name).filter((entry) => !IGNORED_ENTRIES.has(entry.toLowerCase())).sort(),
    isFallback,
  };
}

export function scanOwnedLocalRepos(opts: {
  devRoots?: string[];
  ownedRemoteOwner?: string;
  fallbackRepoPath?: string | null;
} = {}): TaskRepoProfile[] {
  const { devRoots = [join(homedir(), "developer/ai-github"), join(homedir(), "developer/self-test-grounding")],
    ownedRemoteOwner = "magele758", fallbackRepoPath } = opts;
  const fallback = fallbackRepoPath ? resolve(fallbackRepoPath) : null;
  const repos = new Map<string, { repoPath: string; remoteSlug: string | null }>();
  for (const root of devRoots) {
    for (const dir of entries(root)) {
      if (!dir.isDirectory() || dir.name.startsWith(".") || dir.name === "node_modules" || DISPOSABLE_REPO.test(dir.name)) continue;
      const repoPath = resolve(root, dir.name);
      const remoteSlug = originSlug(repoPath);
      if (repoPath !== fallback && remoteSlug?.split("/")[0].toLowerCase() !== ownedRemoteOwner.toLowerCase()) continue;
      if (repoPath === fallback && !remoteSlug && !existsSync(join(repoPath, ".git"))) continue;
      const key = remoteSlug?.toLowerCase() ?? repoPath;
      const current = repos.get(key);
      const leaf = slugLeaf(remoteSlug).toLowerCase();
      const preference = (name: string) => name.toLowerCase() === leaf ? 0 : name.length;
      const previousName = current ? basename(current.repoPath) : "";
      if (!current || preference(dir.name) < preference(previousName)
        || (preference(dir.name) === preference(previousName) && repoPath < current.repoPath)) {
        repos.set(key, { repoPath, remoteSlug });
      }
    }
  }
  return [...repos.values()].sort((a, b) => a.repoPath.localeCompare(b.repoPath)).map(({ repoPath, remoteSlug }) =>
    readProfile(repoPath, remoteSlug, repoPath === fallback || basename(repoPath) === "agent-chatroom"));
}

function profileNames(profile: TaskRepoProfile): string[] {
  return unique([profile.name, slugLeaf(profile.remoteSlug), ...(profile.aliases ?? [])]);
}

function textField(text: string, weight: number) {
  return { text: normalize(text), words: new Set(tokenize(text)), weight };
}

const TERM_REGEX_CACHE = new Map<string, RegExp>();

function containsTerm(text: string, term: string): boolean {
  if (!text || !term || !text.includes(term)) return false;
  // Latin identifiers need word boundaries; Chinese phrases can sit inside unspaced text.
  const needsStart = /^[a-z0-9]/.test(term);
  const needsEnd = /[a-z0-9]$/.test(term);
  if (!needsStart && !needsEnd) return true;
  let re = TERM_REGEX_CACHE.get(term);
  if (!re) {
    re = new RegExp(`${needsStart ? "(?<![a-z0-9])" : ""}${term}${needsEnd ? "(?![a-z0-9])" : ""}`, "u");
    if (TERM_REGEX_CACHE.size < 8192) TERM_REGEX_CACHE.set(term, re);
  }
  return re.test(text);
}

interface CompiledProfileEntry {
  profile: TaskRepoProfile;
  names: string[];
  originalNameTerms: Array<{ label: string; term: string }>;
  isAgentChatroom: boolean;
  domains: Array<{ hints: Array<{ label: string; term: string }> }>;
  keywords: string[];
  words: string[];
}

interface CompiledProfileIndex {
  entries: CompiledProfileEntry[];
  rarity: (term: string) => number;
}

function compileProfileIndex(profiles: TaskRepoProfile[]): CompiledProfileIndex {
  const frequency = new Map<string, number>();
  const entries = profiles.map((profile) => {
    const rawNames = profileNames(profile);
    const names = rawNames.map(normalize).filter(significant);
    const nameSet = new Set(names);
    const originalNameTerms = rawNames
      .map((label) => ({ label, term: normalize(label) }))
      .filter(({ term }) => nameSet.has(term));
    const isAgentChatroom = names.some((name) => name === "agent chatroom" || name === "agent zoom");
    const domains = DOMAIN_HINTS
      .filter(({ names: slugs }) => slugs.some((slug) => nameSet.has(normalize(slug))))
      .map(({ hints }) => ({ hints: hints.map((label) => ({ label, term: normalize(label) })) }));
    const keywords = (profile.keywords ?? []).map(normalize).filter(significant);
    const words = tokenize([profile.description ?? "", profile.readmeExcerpt ?? "", ...(profile.topEntries ?? [])].join(" "));
    const terms = new Set([...names, ...keywords, ...words, ...domains.flatMap(({ hints }) => hints.map(({ term }) => term))]);
    for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { profile, names, originalNameTerms, isAgentChatroom, domains, keywords, words };
  });
  const rarityCache = new Map<string, number>();
  for (const [term, count] of frequency) rarityCache.set(term, 1 / Math.sqrt(count));
  return {
    entries,
    rarity: (term: string) => rarityCache.get(term) ?? 1,
  };
}

function extractRelevantDescription(title: string, description: string | null | undefined): string {
  const raw = (description ?? "").trim();
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const checklistRe = /^\s*[-*]\s+\[[ xX]\]\s+/;
  const checklistCount = lines.filter((line) => checklistRe.test(line)).length;
  // Daily-review patrol tasks dump the full day's sibling checklist (- [ ] ...) into description.
  // Keep non-checklist context lines and only checklist items that overlap with this task's own title.
  if (checklistCount < 2) return raw;
  const titleNorm = normalize(title);
  const titlePrefix = titleNorm.slice(0, 16).trim();
  const kept: string[] = [];
  for (const line of lines) {
    if (!checklistRe.test(line)) {
      kept.push(line);
      continue;
    }
    const lineNorm = normalize(line);
    if (titlePrefix.length >= 6 && lineNorm.includes(titlePrefix)) {
      kept.push(line);
    }
  }
  return kept.join("\n").trim();
}

function rankReposWithIndex(input: TaskRepoMatchInput, compiled: CompiledProfileIndex): ResolvedRepoCandidate[] {
  const title = textField(input.title, 3);
  const cleanedDescription = extractRelevantDescription(input.title, input.description);
  const description = textField(cleanedDescription, 1.4);
  const source = textField(input.sourceRef ?? "", 2);
  const content = [title, ...(input.tags ?? []).map((tag) => textField(tag, 2.5)), description];
  const allFields = [...content, source];
  const umbrella = isUmbrellaProjectName(input.project);
  const { entries: index, rarity } = compiled;

  return index.flatMap(({ profile, originalNameTerms, isAgentChatroom, domains, keywords, words }) => {
    const fields = umbrella && isAgentChatroom ? content : allFields;
    const weight = (term: string) => {
      let best = 0;
      for (const field of fields) {
        if (field.weight > best && (field.words.has(term) || containsTerm(field.text, term))) {
          best = field.weight;
        }
      }
      return best;
    };
    const signals = new Map<string, { label: string; score: number }>();
    const match = (term: string, label: string, score: number) => {
      if (score > (signals.get(term)?.score ?? 0)) signals.set(term, { label, score });
    };
    for (const { label, term } of originalNameTerms) {
      // Exact names keep the whole alias intact (e.g. "Skill" cannot match "SkillEvaluator").
      match(term, label, containsTerm(title.text, term) ? 30 : containsTerm(description.text, term) ? 14 : 4.5 * weight(term));
    }
    for (const term of keywords) {
      const w = weight(term);
      if (w > 0) match(term, term, 4 * w * rarity(term));
    }
    for (const { hints } of domains) {
      const hitHints: Array<{ label: string; term: string; w: number }> = [];
      for (const h of hints) {
        const w = weight(h.term);
        if (w > 0) hitHints.push({ label: h.label, term: h.term, w });
      }
      for (const { label, term, w } of hitHints) {
        if (hitHints.some((other) => other.term !== term && containsTerm(other.term, term))) continue;
        const strength = STOP_WORDS.has(term) ? 2 : 12;
        match(term, label, strength * (0.65 + w / 6) * rarity(term));
      }
    }
    const weak: Array<{ label: string; score: number }> = [];
    for (const term of words) {
      if (signals.has(term)) continue;
      const w = weight(term);
      if (w > 0) weak.push({ label: term, score: 0.6 * w * rarity(term) });
    }
    weak.sort((a, b) => b.score - a.score);
    // Excerpt and file-name overlap can break ties, but can't select a working directory alone.
    let signalSum = 0;
    for (const hit of signals.values()) signalSum += hit.score;
    let weakSum = 0;
    for (const hit of weak) weakSum += hit.score;
    const score = signalSum + Math.min(8, weakSum);
    if (score <= 0) return [];
    const matchedTerms = [...signals.values(), ...weak].sort((a, b) => b.score - a.score).slice(0, 8).map(({ label }) => label);
    return [{ name: profile.name, repoPath: profile.repoPath, remoteSlug: profile.remoteSlug, score, matchedTerms,
      reason: `命中内容：${matchedTerms.slice(0, 4).join("、")}` }];
  }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.repoPath.localeCompare(b.repoPath));
}

export function scoreRepoRelevance(
  input: TaskRepoMatchInput,
  profiles: TaskRepoProfile[],
): ResolvedRepoCandidate[] {
  return rankReposWithIndex(input, compileProfileIndex(profiles)).slice(0, 6);
}

export class TaskRepoMatcher {
  private cache?: { profiles: TaskRepoProfile[]; compiled: CompiledProfileIndex; expiresAt: number };
  private resolutionMemo = new Map<string, TaskRepoResolution>();

  constructor(private readonly options: TaskRepoMatcherOptions = {}) {}

  refreshProfiles(): TaskRepoProfile[] {
    return this.getProfiles(true);
  }

  private getCompiledCache(forceRefresh = false): { profiles: TaskRepoProfile[]; compiled: CompiledProfileIndex } {
    if (!forceRefresh && this.cache && Date.now() < this.cache.expiresAt) return this.cache;

    const profiles = new Map<string, TaskRepoProfile>();
    for (const profile of [...scanOwnedLocalRepos(this.options), ...(this.options.extraProfiles?.() ?? [])]) {
      const repoPath = resolve(profile.repoPath);
      const previous = profiles.get(repoPath);
      const { fallbackRepoPath } = this.options;
      profiles.set(repoPath, {
        ...previous, ...profile, repoPath,
        aliases: unique([...(previous ? profileNames(previous) : []), ...(profile.aliases ?? [])]),
        keywords: unique([...(previous?.keywords ?? []), ...(profile.keywords ?? [])]),
        isFallback: Boolean(previous?.isFallback || profile.isFallback || basename(repoPath) === "agent-chatroom"
          || (fallbackRepoPath && repoPath === resolve(fallbackRepoPath))),
      });
    }
    const merged = [...profiles.values()];
    const compiled = compileProfileIndex(merged);
    this.cache = { profiles: merged, compiled, expiresAt: Date.now() + (this.options.cacheTtlMs ?? 5 * 60_000) };
    this.resolutionMemo.clear();
    return this.cache;
  }

  getProfiles(forceRefresh = false): TaskRepoProfile[] {
    return this.getCompiledCache(forceRefresh).profiles;
  }

  listCatalog(forceRefresh = false): AvailableRepoOption[] {
    return this.getProfiles(forceRefresh)
      .map((p) => ({
        name: p.name,
        repoPath: p.repoPath,
        remoteSlug: p.remoteSlug ?? null,
        description: (p.description ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
        isFallback: Boolean(p.isFallback),
      }))
      .sort((a, b) => Number(Boolean(a.isFallback)) - Number(Boolean(b.isFallback)) || a.name.localeCompare(b.name));
  }

  resolveForTask(input: TaskRepoMatchInput): TaskRepoResolution {
    const explicit = input.explicitCwd?.trim();
    if (explicit) {
      return {
        repoPath: explicit,
        repoName: basename(explicit) || null,
        source: "explicit",
        reason: "已手动指定工作目录",
        matchedTerms: [],
        candidates: [],
      };
    }

    const { profiles, compiled } = this.getCompiledCache();
    const memoKey = `${input.project}\u0000${input.title}\u0000${input.description ?? ""}\u0000${(input.tags ?? []).join(",")}\u0000${input.sourceRef ?? ""}`;
    const memoHit = this.resolutionMemo.get(memoKey);
    if (memoHit) return memoHit;

    const ranked = rankReposWithIndex(input, compiled);
    const candidates = ranked.slice(0, 6);
    const storeMemo = (res: TaskRepoResolution): TaskRepoResolution => {
      if (this.resolutionMemo.size >= 1024) this.resolutionMemo.clear();
      this.resolutionMemo.set(memoKey, res);
      return res;
    };

    let projectPath: string | null | undefined;
    if (!isUmbrellaProjectName(input.project)) {
      projectPath = this.options.resolveProjectPath?.(input.project);
      const project = input.project.trim().toLowerCase();
      const profile = projectPath
        ? profiles.find((item) => item.repoPath === resolve(projectPath!))
        : profiles.find((item) => [item.remoteSlug ?? "", ...profileNames(item)].some((name) => name.toLowerCase() === project));
      const repoPath = projectPath || profile?.repoPath;
      if (repoPath) return storeMemo({
        repoPath, repoName: profile?.name ?? basename(repoPath), source: "project_exact",
        reason: "按所属项目绑定目录", matchedTerms: [input.project], candidates,
      });
    }

    const fallbackProfiles = profiles.filter((profile) => profile.isFallback);
    const fallbackPaths = new Set(fallbackProfiles.map((profile) => profile.repoPath));
    const fallbackCandidate = ranked.find((candidate) => fallbackPaths.has(candidate.repoPath));
    const topNonFallback = ranked.find((candidate) => !fallbackPaths.has(candidate.repoPath));
    const match = topNonFallback && topNonFallback.score >= 10 && (!fallbackCandidate || topNonFallback.score >= fallbackCandidate.score * 0.9)
      ? topNonFallback : fallbackCandidate && fallbackCandidate.score >= 10 ? fallbackCandidate : undefined;
    if (match) {
      const prefix = match === fallbackCandidate ? "内容与 OPC OS / agent-chatroom 相关" : `按内容相关性定位到 ${match.name}`;
      return storeMemo({
        repoPath: match.repoPath, repoName: match.name, source: "content_match",
        reason: `${prefix}（命中：${match.matchedTerms.slice(0, 4).join("、")}）`, matchedTerms: match.matchedTerms, candidates,
      });
    }

    const fallbackPath = this.options.fallbackRepoPath || fallbackProfiles[0]?.repoPath
      || (projectPath === undefined ? this.options.resolveProjectPath?.(input.project) : projectPath) || null;
    const fallbackName = fallbackPath ? profiles.find((profile) => profile.repoPath === resolve(fallbackPath))?.name ?? basename(fallbackPath) : null;
    return storeMemo({
      repoPath: fallbackPath, repoName: fallbackName, source: "fallback",
      reason: `未命中特定开源库，兜底使用 ${fallbackName || "agent-chatroom"}`, matchedTerms: [], candidates,
    });
  }
}
