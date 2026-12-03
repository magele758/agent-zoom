import type { AgentExecutionHost } from "./dark-factory-types.ts";
import type { FormationMode, TaskComplexity, TaskRiskTier } from "./execution-pipeline-types.ts";
import type { RepoEvolutionAutomationMode, RepoEvolutionStats } from "./repo-evolution-types.ts";
import type { PlanningTask } from "./task-planning-types.ts";

export type LoadBalanceStrategy = "balanced" | "least_loaded" | "quota_first" | "pinned";

export const LOAD_BALANCE_STRATEGY_LABELS: Record<LoadBalanceStrategy, string> = {
  balanced: "智能均衡（配额 + 并发 + 近期轮转）",
  least_loaded: "最少负载优先（纯并发 + 轮转）",
  quota_first: "高余量 / 临期额度优先",
  pinned: "指定 Coding Agent",
};

export interface ReferenceRepoContext {
  name: string;
  repoPath: string;
  branch?: string | null;
  role: "upstream" | "reference";
  summary?: string;
}

export interface AutopilotConfig {
  enabled: boolean;
  automationMode: RepoEvolutionAutomationMode;
  autoSyncIntervalHours: number;
  autoAnalyzeTopK: number;
  autoDispatchEnabled: boolean;
  autoCreatePr: boolean;
  autoMultiRepoUnlock: boolean;
  maxConcurrentAutopilotRuns: number;
  loadBalanceStrategy: LoadBalanceStrategy;
  lastTickAt: string | null;
  lastSyncAt: string | null;
  updatedAt: string;
}

export interface UpdateAutopilotConfigInput {
  enabled?: boolean;
  automationMode?: RepoEvolutionAutomationMode;
  autoSyncIntervalHours?: number;
  autoAnalyzeTopK?: number;
  autoDispatchEnabled?: boolean;
  autoCreatePr?: boolean;
  autoMultiRepoUnlock?: boolean;
  maxConcurrentAutopilotRuns?: number;
  loadBalanceStrategy?: LoadBalanceStrategy;
}

export interface AutopilotCycleSummary {
  id: string;
  triggeredBy: "scheduled" | "manual" | "toggle" | "event";
  dryRun: boolean;
  enabled: boolean;
  synced: boolean;
  analyzedLinks: number;
  submittedDecisions: number;
  dispatchedTasks: number;
  unlockedDownstreamTasks: number;
  absorbedLinks: number;
  gtmDiscoveredTasks?: number;
  skippedReason: string | null;
  notes: string[];
  startedAt: string;
  completedAt: string;
}

export interface AgentLoadBreakdown {
  capabilityScore: number;
  quotaHeadroomScore: number;
  urgencyBonus: number;
  activeLoadPenalty: number;
  fairnessPenalty: number;
}

export interface AgentLoadPoolItem {
  agentId: string;
  agentName: string;
  status: string;
  matchedTool: string | null;
  diagnostic: string | null;
  remainingPct: number | null;
  resetsAt: string | null;
  activeRuns: number;
  recentDispatches24h: number;
  recentSharePct: number;
  cooledDown: boolean;
  cooldownUntil: string | null;
  consecutiveFailures: number;
  capabilities: string[];
  eligible: boolean;
  excludeReason: string | null;
  lastScore: number;
  breakdown: AgentLoadBreakdown;
}

export interface AgentPoolSnapshot {
  generatedAt: string;
  strategy: LoadBalanceStrategy;
  totalAgents: number;
  eligibleAgents: number;
  activeRuns: number;
  maxConcurrentAgents: number;
  recommendedAgentId: string | null;
  recommendedAgentName: string | null;
  agents: AgentLoadPoolItem[];
}

export interface AutopilotStatusResponse {
  config: AutopilotConfig;
  repoEvolutionAvailable: boolean;
  activeAutopilotRuns: number;
  agentPool: AgentPoolSnapshot;
  recentCycles: AutopilotCycleSummary[];
  evolutionStats: RepoEvolutionStats | null;
}

export type UnifiedDispatchMode = "single" | "multi_repo" | "evolution_link" | "consolidation";

export interface MultiRepoDownstreamInput {
  project: string;
  repoPath?: string;
  title?: string;
  description: string;
  verifyCommand?: string;
  requiredCapabilities?: string[];
}

export interface UnifiedDispatchSubmitInput {
  mode?: UnifiedDispatchMode;
  title?: string;
  description?: string;
  project?: string;
  repoPath?: string;
  verifyCommand?: string;
  priority?: number;
  tags?: string[];
  requiredCapabilities?: string[];
  referenceRepos?: ReferenceRepoContext[];
  /** Multi-repo collaborative mode fields */
  upstreamProject?: string;
  upstreamRepoPath?: string;
  upstreamTitle?: string;
  upstreamDescription?: string;
  upstreamVerifyCommand?: string;
  downstreamRepos?: MultiRepoDownstreamInput[];
  /** Evolution absorption link mode */
  linkId?: string;
  /** Architecture primitive consolidation mode */
  primitiveId?: string;
  itemId?: string;
  /** Routing & execution overrides */
  strategy?: LoadBalanceStrategy;
  pinnedAgentId?: string;
  autoCreatePr?: boolean;
  executionHost?: AgentExecutionHost;
  isEmergencyBug?: boolean;
  dispatchImmediately?: boolean;
  /** Execution pipeline v2 overrides (forwarded to hflow v2 & four-stage board) */
  formation?: FormationMode;
  complexity?: TaskComplexity;
  riskTier?: TaskRiskTier;
  targetHost?: string;
  skipAudit?: boolean;
  maxFixRounds?: number;
}

export interface PlannedDispatchTaskPreview {
  role: "single" | "upstream" | "downstream";
  project: string;
  title: string;
  dependsOnIndices: number[];
  resolvedRepoPath: string | null;
  recommendedAgentId: string | null;
  recommendedAgentName: string | null;
  routingReason: string;
}

export interface UnifiedDispatchPreviewResult {
  mode: UnifiedDispatchMode;
  strategy: LoadBalanceStrategy;
  resolvedProject: string;
  resolvedRepoPath: string | null;
  chosenAgent: { id: string; name: string; score: number; reason: string } | null;
  candidateScores: AgentLoadPoolItem[];
  plannedTasks: PlannedDispatchTaskPreview[];
  warnings: string[];
}

export interface DispatchedRunReceipt {
  taskId: string;
  taskTitle: string;
  project: string;
  runId: string;
  agentId: string;
  agentName: string;
  status: string;
  reason: string;
  strategy: LoadBalanceStrategy;
}

export interface UnifiedDispatchSubmitResult {
  mode: UnifiedDispatchMode;
  epicId: string | null;
  tasks: PlanningTask[];
  dispatchedRuns: DispatchedRunReceipt[];
  deferredTaskIds: string[];
  linkId?: string | null;
  primitiveId?: string | null;
  itemId?: string | null;
  summary: string;
}

export interface MultiRepoWorkstreamTaskBrief {
  id: string;
  project: string;
  title: string;
  status: string;
  dependsOn: string[];
  assigneeName: string | null;
  latestRunId: string | null;
  prUrl: string | null;
  role: "upstream" | "downstream" | "single";
}

export interface MultiRepoWorkstreamSummary {
  epicId: string;
  title: string;
  project: string;
  status: string;
  sourceRef: string | null;
  createdAt: string;
  updatedAt: string;
  upstreamTask: MultiRepoWorkstreamTaskBrief | null;
  downstreamTasks: MultiRepoWorkstreamTaskBrief[];
  totalSubtasks: number;
  doneSubtasks: number;
  progressPct: number;
}
