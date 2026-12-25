/**
 * Shared contract types for the OPC OS Zoom <-> Context Graph v0.3 <-> EAKB
 * three-system collaboration & knowledge flywheel (Option C · P1).
 */

export type TopicStatus = "open" | "resolved" | "archived";

export type TopicDistillState = "none" | "pending" | "submitted" | "failed";

export type MessageAuthority =
  | "human_direct"
  | "bot_relayed"
  | "agent_worker"
  | "external_untrusted";

export type MessageAuthorKind = "human" | "bot" | "agent" | "system";

export interface MessageProvenance {
  authority: MessageAuthority;
  authorKind: MessageAuthorKind;
  authorId: string;
  authorHandle?: string;
  taintFlags?: string[];
  mustFenceAsData?: boolean;
}

export interface MessageEvidenceRef {
  kind: "im_event" | "eakb_span" | "cg_node" | "file" | "url";
  ref: string;
  excerpt?: string;
  digest?: string;
}

export interface MessageCausalEnvelope {
  causalRootId: string;
  hopCount: number;
  maxHops: number;
  activeCallStack: string[];
}

export interface RoomTopicRecord {
  id: string;
  roomId: string;
  title: string;
  status: TopicStatus;
  acceptedMessageId: string | null;
  graphId: string;
  botChannelId: string;
  distillState: TopicDistillState;
  distillError: string;
  proposalId: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface TopicMemoryRecord {
  id: string;
  topicId: string;
  roomId: string;
  key: string;
  value: string;
  authorType: string;
  authorId: string;
  updatedAt: string;
}

export interface TopicMessageRecord {
  id: string;
  roomId: string;
  topicId: string;
  seq: number;
  authorType: string;
  authorId: string;
  authorHandle?: string;
  authorKind?: MessageAuthorKind;
  kind: string;
  body: string;
  replyTo: string | null;
  idempotencyKey: string;
  addressed: string[];
  provenance: MessageProvenance | null;
  evidenceRefs: MessageEvidenceRef[];
  causal: MessageCausalEnvelope | null;
  createdAt: string;
}

export interface TopicParticipantOption {
  agentId: string;
  handle: string;
  displayName: string;
  kind: "cli" | "ppeng_bot";
  externalBotId: string;
  online: boolean;
}

export interface ServiceProbeStatus {
  configured: boolean;
  reachable: boolean;
  endpointHost: string;
  latencyMs?: number;
  error?: string;
  detail?: string;
}

export interface ThreeSystemHealthView {
  enabled: boolean;
  autoDistillOnResolve: boolean;
  defaultCorpusId: string;
  zoom: ServiceProbeStatus;
  contextGraph: ServiceProbeStatus;
  eakb: ServiceProbeStatus;
  ppengBots: ServiceProbeStatus;
}

export interface CgNodeView {
  id: string;
  kind: string;
  content: string;
  tier?: string;
  status?: string;
  authority?: string;
  version?: number;
  resourceKey?: string;
  validFrom?: string;
  recordedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface CgBundleView {
  graphId: string;
  nodeCount: number;
  nodes: CgNodeView[];
  markdown?: string;
  exportedAt?: string;
}

export interface EakbProposalView {
  id: string;
  corpusId: string;
  targetDocId?: string;
  title: string;
  status: string;
  authorityTier: string;
  content: string;
  sourceGraphId?: string;
  sourceChannelId?: string;
  evidenceRefs: MessageEvidenceRef[];
  reviewNote?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface EakbSearchHitView {
  corpusId: string;
  docId: string;
  versionId?: string;
  title: string;
  sectionPath?: string;
  snippet: string;
  score: number;
}

export interface ZoomLoopProvenance {
  id: string;
  roomId?: string;
  topicId?: string;
  graphId?: string;
  proposalId?: string;
  state:
    | "discussing"
    | "contextualized"
    | "distilling"
    | "proposal_pending"
    | "merged"
    | "failed";
  updatedAt: string;
}

export interface BotDispatchResult {
  botHandle: string;
  botId: string;
  ok: boolean;
  replyMessageId?: string;
  error?: string;
}
