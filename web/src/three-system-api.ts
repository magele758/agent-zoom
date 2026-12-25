import type {
  BotDispatchResult,
  CgBundleView,
  CgNodeView,
  EakbProposalView,
  EakbSearchHitView,
  RoomTopicRecord,
  ThreeSystemHealthView,
  TopicMemoryRecord,
  TopicMessageRecord,
  TopicParticipantOption,
  TopicStatus,
} from "../../src/three-system-types.ts";

export class ThreeSystemApiError extends Error {
  status: number;
  code: string;
  body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { message: text };
  }
  if (!res.ok) {
    const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    const code = String(obj.code || obj.error || `http_${res.status}`);
    const message = String(obj.message || obj.error || `请求失败 (${res.status})`);
    throw new ThreeSystemApiError(res.status, code, message, parsed);
  }
  return parsed as T;
}

const BASE = "/api/opc/three-system";

export const threeSystemApi = {
  health: () => request<ThreeSystemHealthView>(`${BASE}/health`),

  listTopics: (roomId: string, status?: TopicStatus) => {
    const qs = new URLSearchParams();
    if (status) qs.set("status", status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return request<{ topics: RoomTopicRecord[]; participants: TopicParticipantOption[] }>(
      `${BASE}/rooms/${encodeURIComponent(roomId)}/topics${suffix}`,
    );
  },

  createTopic: (roomId: string, title: string) =>
    request<{ topic: RoomTopicRecord }>(
      `${BASE}/rooms/${encodeURIComponent(roomId)}/topics`,
      { method: "POST", body: JSON.stringify({ title }) },
    ),

  syncPpengBots: (roomId: string) =>
    request<{ synced: TopicParticipantOption[]; error?: string }>(
      `${BASE}/rooms/${encodeURIComponent(roomId)}/sync-bots`,
      { method: "POST", body: "{}" },
    ),

  getTopicDetail: (topicId: string) =>
    request<{
      topic: RoomTopicRecord;
      messages: TopicMessageRecord[];
      memories: TopicMemoryRecord[];
      participants: TopicParticipantOption[];
    }>(`${BASE}/topics/${encodeURIComponent(topicId)}`),

  postTopicMessage: (
    topicId: string,
    payload: { body: string; kind?: string; replyTo?: string; idempotencyKey?: string },
  ) =>
    request<{ message: TopicMessageRecord; botDispatches?: BotDispatchResult[] }>(
      `${BASE}/topics/${encodeURIComponent(topicId)}/messages`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  upsertTopicMemory: (topicId: string, key: string, value: string) =>
    request<{ memory: TopicMemoryRecord }>(
      `${BASE}/topics/${encodeURIComponent(topicId)}/memories`,
      { method: "PUT", body: JSON.stringify({ key, value }) },
    ),

  resolveTopic: (topicId: string, acceptedMessageId?: string) =>
    request<{ topic: RoomTopicRecord; proposalId?: string; distillError?: string }>(
      `${BASE}/topics/${encodeURIComponent(topicId)}/resolve`,
      { method: "POST", body: JSON.stringify({ acceptedMessageId }) },
    ),

  reopenTopic: (topicId: string) =>
    request<{ topic: RoomTopicRecord }>(
      `${BASE}/topics/${encodeURIComponent(topicId)}/reopen`,
      { method: "POST", body: "{}" },
    ),

  retryTopicDistill: (topicId: string) =>
    request<{ topic: RoomTopicRecord; proposalId?: string; distillError?: string }>(
      `${BASE}/topics/${encodeURIComponent(topicId)}/distill/retry`,
      { method: "POST", body: "{}" },
    ),

  getCgNodes: (graphId: string) =>
    request<{ graphId: string; nodes: CgNodeView[]; error?: string }>(
      `${BASE}/cg/graphs/${encodeURIComponent(graphId)}/nodes`,
    ),

  addCgNode: (
    graphId: string,
    payload: { kind: string; content: string; resourceKey?: string; authority?: string },
  ) =>
    request<{ node: CgNodeView }>(
      `${BASE}/cg/graphs/${encodeURIComponent(graphId)}/nodes`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  exportCgBundle: (graphId: string) =>
    request<{ bundle: CgBundleView }>(
      `${BASE}/cg/graphs/${encodeURIComponent(graphId)}/bundle`,
      { method: "POST", body: "{}" },
    ),

  listEakbProposals: (status?: string) => {
    const qs = status && status !== "all" ? `?status=${encodeURIComponent(status)}` : "";
    return request<{ proposals: EakbProposalView[]; error?: string }>(
      `${BASE}/eakb/proposals${qs}`,
    );
  },

  reviewEakbProposal: (
    proposalId: string,
    payload: { decision: "approve" | "reject"; reviewNote?: string; allowOverrideL0?: boolean },
  ) =>
    request<{ proposal: EakbProposalView }>(
      `${BASE}/eakb/proposals/${encodeURIComponent(proposalId)}/review`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  searchEakb: (query: string, corpusId?: string, topK = 8) =>
    request<{ hits: EakbSearchHitView[]; error?: string }>(
      `${BASE}/eakb/search`,
      { method: "POST", body: JSON.stringify({ query, corpusId, topK }) },
    ),
};
