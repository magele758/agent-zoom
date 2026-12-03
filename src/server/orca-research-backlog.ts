/**
 * Orca coding-agent 记忆与身份研究的结构化待办种子。
 *
 * 研究结论见 docs/research/orca-coding-agent-memory-identity.md。
 * 所有课题通过 sourceRef 幂等写入 TaskPlanningStore，且 metadata.pipeline.autoQueue=false，
 * 停留在待审 / 设计评估态，未经人工批准不得被夜间调度器自动入队。
 */

import type { PlanningTask } from "../task-planning-types.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

export const ORCA_RESEARCH_DOC_PATH = "docs/research/orca-coding-agent-memory-identity.md";
export const ORCA_RESEARCH_SOURCE_PREFIX = "research:orca-memory-identity:";
export const ORCA_RESEARCH_TAG = "orca-research";
export const PPENG_PROJECT = "ppeng-agent-core";
export const OPC_OS_PROJECT = "agent-chatroom";

/** ppeng-agent-core 课题必须内置的能力评估不降级验收说明。 */
export const PPENG_EVAL_GATE_NOTE = [
  "【能力评估门禁】本课题涉及 ppeng-agent-core 核心实现，仅单测通过不得收尾合入或发布：",
  "1) 构建与单测：node scripts/build-workspace.mjs && node scripts/ci/core-unit.mjs；",
  "2) 快速评估：node scripts/agent-eval/runner.mjs --mode fast --exit-on-fail --out <外部目录>（--out 必须在仓库外）；",
  "3) 收尾/发布前：hflow rules check --repo <repo_path> --stage closeout|release（可加 --produce 生成绑定干净 HEAD SHA 的评估证据），真实能力评估不得降级；",
  "4) 修改 packages/agent-loop 须同步 skills/agent-loop/SKILL.md；不得改动冻结 floor 文件；",
  "5) 未经人工批准，禁止夜间自动队列盲跑本课题。",
].join("\n");

export type OrcaResearchPhase = "p0" | "p1" | "p2";

export interface OrcaResearchBacklogSpec {
  phase: OrcaResearchPhase;
  sourceRef: string;
  project: string;
  title: string;
  description: string;
  priority: number;
  complexity: "medium" | "complex";
  verifyCommand: string;
  tags: string[];
  /** 是否涉及 ppeng-agent-core 能力评估门禁。 */
  evalGated: boolean;
}

const COMMON_DESCRIPTION_FOOTER = `\n\n研究报告：${ORCA_RESEARCH_DOC_PATH}`;

export const ORCA_RESEARCH_BACKLOG_SPECS: readonly OrcaResearchBacklogSpec[] = [
  {
    phase: "p0",
    sourceRef: `${ORCA_RESEARCH_SOURCE_PREFIX}p0`,
    project: OPC_OS_PROJECT,
    title: "[P0] OPC-OS 带日期只读记忆视图与变更回执",
    description:
      "借鉴 Orca MEMORY.md 带日期与 provenance 的索引：在 OPC-OS 从已有授权数据渲染有上限的 日期 / 来源 / scope / 事实摘要 列表与详情入口，变更回执优先展示计数和受权链接。" +
      "\n验收：空态、长条目、同名跨 scope、防越权（仅调用者有权限时显示正文），以及生成视图前后模型请求布局一致。" +
      "\n约束：只读，不引入可编辑 Markdown 文件协议；不改动 ppeng-agent-core。" +
      COMMON_DESCRIPTION_FOOTER,
    priority: 7,
    complexity: "medium",
    verifyCommand: "npm run typecheck",
    tags: [ORCA_RESEARCH_TAG, "memory", "p0"],
    evalGated: false,
  },
  {
    phase: "p1",
    sourceRef: `${ORCA_RESEARCH_SOURCE_PREFIX}p1`,
    project: PPENG_PROJECT,
    title: "[P1] ppeng-agent-core SOUL.md 人格与宿主契约分离及跨 CLI Profile 适配",
    description:
      "借鉴 Orca SOUL.md（用户可编辑人格）与 AGENTS.md / CLAUDE.md / bot.json（宿主受控契约）的职责分离，以及 canonical session 映射与多 CLI profile 适配器。" +
      "\n设计要点：先定义 persona 字段的写入权、版本、生效时点及与宿主显示名冲突时的行为；owner、tenant、工具 allowlist、shared-memory scope 继续由结构化策略决定，人格不承担授权；跨 CLI 先选一个明确 adapter，再扩展到本机/WSL、显式 home、默认 home、恢复 session 矩阵；profile 解析结果只公开来源类型等诊断信息。" +
      "\n验收：变更 persona 前后租户、owner、工具权限与共享 memory scope 一致。\n\n" +
      PPENG_EVAL_GATE_NOTE +
      COMMON_DESCRIPTION_FOOTER,
    priority: 6,
    complexity: "complex",
    verifyCommand: "node scripts/build-workspace.mjs && node scripts/ci/core-unit.mjs",
    tags: [ORCA_RESEARCH_TAG, "identity", "p1", "eval-gate"],
    evalGated: true,
  },
  {
    phase: "p2",
    sourceRef: `${ORCA_RESEARCH_SOURCE_PREFIX}p2`,
    project: PPENG_PROJECT,
    title: "[P2] ppeng-agent-core 渐进式记忆索引对账与 Prompt Cache / Live A/B 能力评估实验",
    description:
      "评估 Orca MEMORY.md 前 200 行索引 + memory/<topic>.md 渐进披露、turnEnded 基线对账防误删恢复、显式 forget 同步擦除与 90 天审计历史，在 ppeng-agent-core 五层 AgentMemoryStore / deletion-suppression / working-log / prompt-builder 用户侧附录之上的可行性。" +
      "\n实验设计：控制组 + 单变量实验组，固定 provider/model、任务集、工具授权与数据快照；分开测视图、召回内容与 prompt 放置；观测冷/热 cache 的 read/write token、输入成本、延迟、任务成功率、相关事实召回、过期事实干扰、删除后复现与跨 scope 泄漏。scope 泄漏与删除后复现视为契约失败。" +
      "\n硬性断言：同一事实不串 scope、明确移除后不复现、失败可重试且不丢失无关变更。双向文件编辑仅在外部编辑工作流确有需求时再立项。\n\n" +
      PPENG_EVAL_GATE_NOTE +
      COMMON_DESCRIPTION_FOOTER,
    priority: 5,
    complexity: "complex",
    verifyCommand: "node scripts/build-workspace.mjs && node scripts/ci/core-unit.mjs",
    tags: [ORCA_RESEARCH_TAG, "memory", "prompt-cache", "p2", "eval-gate"],
    evalGated: true,
  },
];

export interface EnsureOrcaResearchBacklogResult {
  created: PlanningTask[];
  existing: PlanningTask[];
}

/**
 * 幂等写入 Orca 研究待办：已存在相同 sourceRef 的任务（含已归档）不会重复创建。
 */
export function ensureOrcaResearchBacklogTasks(
  taskPlanning: Pick<TaskPlanningStore, "listTasks" | "createTask">,
): EnsureOrcaResearchBacklogResult {
  const known = new Map<string, PlanningTask>();
  for (const task of taskPlanning.listTasks({ includeSubtasks: true })) {
    if (task.sourceRef?.startsWith(ORCA_RESEARCH_SOURCE_PREFIX) && !known.has(task.sourceRef)) {
      known.set(task.sourceRef, task);
    }
  }

  const created: PlanningTask[] = [];
  const existing: PlanningTask[] = [];
  for (const spec of ORCA_RESEARCH_BACKLOG_SPECS) {
    const found = known.get(spec.sourceRef);
    if (found) {
      existing.push(found);
      continue;
    }
    const task = taskPlanning.createTask({
      project: spec.project,
      title: spec.title,
      description: spec.description,
      type: "task",
      status: "todo",
      priority: spec.priority,
      tags: spec.tags,
      assigneeType: "human",
      sourceRef: spec.sourceRef,
      verifyCommand: spec.verifyCommand,
      metadata: {
        researchDoc: ORCA_RESEARCH_DOC_PATH,
        researchPhase: spec.phase,
        evalGated: spec.evalGated,
        pipeline: {
          complexity: spec.complexity,
          riskTier: spec.evalGated ? "high" : "medium",
          autoQueue: false,
          autoAdvanceEligible: false,
        },
      },
    });
    created.push(task);
  }
  return { created, existing };
}
