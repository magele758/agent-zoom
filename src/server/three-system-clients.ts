import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  CgBundleView,
  CgNodeView,
  EakbProposalView,
  EakbSearchHitView,
  MessageEvidenceRef,
  ServiceProbeStatus,
} from "../three-system-types.ts";

export interface ThreeSystemConfig {
  enabled: boolean;
  autoDistillOnResolve: boolean;
  cgBaseUrl: string;
  cgToken: string;
  eakbBaseUrl: string;
  eakbSubmitApiKey: string;
  eakbReviewApiKey: string;
  defaultCorpusId: string;
  timeoutMs: number;
}

export function readThreeSystemConfig(env = process.env): ThreeSystemConfig {
  const timeout = Number(env.OPC_THREE_SYSTEM_TIMEOUT_MS?.trim() || 4_000);
  return {
    enabled: env.OPC_THREE_SYSTEM_ENABLED !== "0",
    autoDistillOnResolve: env.OPC_THREE_SYSTEM_AUTO_DISTILL !== "0",
    cgBaseUrl: env.CONTEXT_GRAPH_URL || env.OPC_CONTEXT_GRAPH_URL || "http://127.0.0.1:52341",
    cgToken: env.CONTEXT_GRAPH_TOKEN || env.CG_AUTH_TOKEN || "",
    eakbBaseUrl: env.EAKB_BASE_URL || env.OPC_EAKB_BASE_URL || "http://127.0.0.1:18080",
    eakbSubmitApiKey: env.EAKB_SUBMIT_API_KEY || env.EAKB_API_KEY || "",
    eakbReviewApiKey: env.EAKB_REVIEW_API_KEY || env.EAKB_API_KEY || "",
    defaultCorpusId: env.EAKB_DEFAULT_CORPUS_ID || "corp-main",
    timeoutMs: Number.isFinite(timeout) ? Math.min(15_000, Math.max(500, Math.trunc(timeout))) : 4_000,
  };
}

export function deterministicTopicGraphId(roomId: string, topicId: string): string {
  const digest = createHash("sha256").update(`opc:${roomId}:${topicId}`).digest("hex");
  return `chan_${digest.slice(0, 24)}`;
}

function httpBase(raw: string): URL | null {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return null;
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

function idSegment(id: string): string {
  if (!id || id === "." || id === "..") throw new Error("Invalid upstream resource ID");
  return encodeURIComponent(id);
}

async function request(
  base: URL | null,
  path: string,
  timeoutMs: number,
  auth: Record<string, string>,
  body?: object,
) {
  if (!base) throw new Error("Invalid upstream endpoint");
  const headers = { accept: "application/json", ...auth };
  const signal = AbortSignal.timeout(timeoutMs);
  const init = { signal, redirect: "error" as const };
  const response = await fetch(new URL(path, base), body === undefined ? { ...init, headers } : {
    ...init,
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { response, signal };
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

class ResponseTooLargeError extends Error {
  constructor() {
    super("Upstream response body exceeded byte limit");
    this.name = "ResponseTooLargeError";
  }
}

async function readBoundedText(response: Response, signal: AbortSignal, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError();
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new ResponseTooLargeError();
    return new TextDecoder().decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new ResponseTooLargeError();
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw error;
    signal.throwIfAborted();
    throw error;
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  let text: string;
  try {
    text = await readBoundedText(response, signal);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw error;
    signal.throwIfAborted();
    return null;
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function probe(
  base: URL | null, path: string, timeoutMs: number, auth: Record<string, string> = {},
): Promise<ServiceProbeStatus> {
  if (!base) return { configured: false, reachable: false, endpointHost: "", error: "invalid_endpoint" };

  const endpointHost = base.host;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const { response } = await request(base, path, timeoutMs, auth);
    await response.body?.cancel();
    return {
      configured: true,
      reachable: response.ok,
      endpointHost,
      latencyMs: elapsed(),
      ...(response.ok ? {} : { error: `http_${response.status}` }),
    };
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      endpointHost,
      latencyMs: elapsed(),
      error: isTimeout(error) ? "timeout" : "unreachable",
    };
  }
}

const cgNode = z.object({
  id: z.string().min(1),
  kind: z.string(),
  content: z.string(),
  tier: z.string().optional(),
  status: z.string().optional(),
  authority: z.string().optional(),
  version: z.number().optional(),
  resourceKey: z.string().nullish(),
  validFrom: z.string().optional(),
  recordedAt: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).transform(({ resourceKey, ...node }): CgNodeView =>
  resourceKey == null ? node : { ...node, resourceKey });

const cgBundle = z.object({
  graphId: z.string().min(1),
  generatedAt: z.string().optional(),
  markdown: z.string().optional(),
  items: z.array(z.object({
    nodeId: z.string().min(1),
    kind: z.string(),
    content: z.string(),
    authority: z.string().optional(),
    validFrom: z.string().optional(),
  })),
}).transform(({ graphId, generatedAt, markdown, items }): CgBundleView => ({
  graphId,
  nodeCount: items.length,
  nodes: items.map(({ nodeId, ...item }) => ({ id: nodeId, ...item })),
  markdown,
  exportedAt: generatedAt,
}));

interface AddCgNodeInput {
  kind: string;
  content: string;
  authority?: string;
  tier?: string;
  resourceKey?: string;
  metadata?: Record<string, unknown>;
}

export class ContextGraphClient {
  private readonly base: URL | null;
  private readonly auth: Record<string, string>;

  constructor(private readonly config = readThreeSystemConfig()) {
    this.base = httpBase(config.cgBaseUrl);
    this.auth = config.cgToken ? { authorization: `Bearer ${config.cgToken}` } : {};
  }

  health(): Promise<ServiceProbeStatus> {
    return probe(this.base, "health", this.config.timeoutMs, this.auth);
  }

  async ensureGraph(graphId: string, title?: string): Promise<boolean> {
    try {
      const { response } = await request(this.base, "v1/graphs", this.config.timeoutMs, this.auth, {
        id: graphId,
        name: title ?? graphId,
      });
      await response.body?.cancel();
      return [200, 201, 409].includes(response.status);
    } catch {
      return false;
    }
  }

  async listNodes(graphId: string): Promise<CgNodeView[]> {
    const { nodes } = await this.call(`v1/graphs/${idSegment(graphId)}/nodes`, z.object({ nodes: z.array(cgNode) }));
    return nodes;
  }

  async addNode(graphId: string, input: AddCgNodeInput): Promise<CgNodeView> {
    const { kind, content, authority, tier, resourceKey, metadata } = input;
    const { node } = await this.call(`v1/graphs/${idSegment(graphId)}/nodes`, z.object({ node: cgNode }), {
      kind, content, authority, tier, resourceKey, metadata,
    });
    return node;
  }

  async exportKnowledgeBundle(graphId: string): Promise<CgBundleView> {
    const bundle = await this.call(`v1/graphs/${idSegment(graphId)}/knowledge-bundle`, cgBundle, {});
    if (bundle.graphId !== graphId) throw new Error("Context Graph returned a mismatched graph ID");
    return bundle;
  }

  private async call<T>(path: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    const { response, signal } = await request(this.base, path, this.config.timeoutMs, this.auth, body);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Context Graph returned HTTP ${response.status}`);
    }
    const parsed = schema.safeParse(await readJson(response, signal));
    if (!parsed.success) throw new Error("Context Graph returned an invalid response");
    return parsed.data;
  }
}

const evidenceKind = z.enum(["im_event", "eakb_span", "cg_node", "file", "url"]);

function omitUndefined<T extends object>(view: T): T {
  return Object.fromEntries(Object.entries(view).filter(([, value]) => value !== undefined)) as T;
}

const proposal = z.object({
  proposal_id: z.string().min(1),
  corpus_id: z.string(),
  target_doc_id: z.string().optional(),
  title: z.string(),
  status: z.string(),
  authority_tier: z.string(),
  content: z.string(),
  source_graph_id: z.string().optional(),
  source_channel_id: z.string().optional(),
  evidence_refs: z.array(z.object({
    kind: z.string(),
    ref: z.string(),
    excerpt: z.string().optional(),
    digest: z.string().optional(),
  })).default([]),
  review_note: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
}).transform((wire): EakbProposalView => omitUndefined({
  id: wire.proposal_id,
  corpusId: wire.corpus_id,
  targetDocId: wire.target_doc_id,
  title: wire.title,
  status: wire.status,
  authorityTier: wire.authority_tier,
  content: wire.content,
  sourceGraphId: wire.source_graph_id,
  sourceChannelId: wire.source_channel_id,
  evidenceRefs: wire.evidence_refs.flatMap(({ kind, ...ref }) => {
    const parsed = evidenceKind.safeParse(kind);
    return parsed.success ? [{ kind: parsed.data, ...ref }] : [];
  }),
  reviewNote: wire.review_note,
  createdAt: wire.created_at,
  updatedAt: wire.updated_at,
}));

const searchHit = z.object({
  span_ref: z.object({ doc_ref: z.object({
    corpus_id: z.string(),
    doc_id: z.string(),
    version_id: z.string().optional(),
  }) }),
  title: z.string(),
  section_path: z.string().optional(),
  snippet: z.string(),
  score: z.number(),
}).transform((wire): EakbSearchHitView => omitUndefined({
  corpusId: wire.span_ref.doc_ref.corpus_id,
  docId: wire.span_ref.doc_ref.doc_id,
  versionId: wire.span_ref.doc_ref.version_id,
  title: wire.title,
  sectionPath: wire.section_path,
  snippet: wire.snippet,
  score: wire.score,
}));

interface SubmitProposalInput {
  corpusId?: string;
  targetDocId?: string;
  title: string;
  content: string;
  authorityTier?: "l1_verified_agent" | "l2_agent_draft";
  evidenceRefs?: MessageEvidenceRef[];
  sourceGraphId?: string;
  sourceChannelId?: string;
  idempotencyKey: string;
}

interface ReviewProposalInput {
  decision: "approve" | "reject";
  reviewNote?: string;
  allowOverrideL0?: boolean;
}

export class EakbClientError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "EakbClientError";
  }
}

const eakbError = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
  message: z.string().optional(),
});

export class EakbClient {
  private readonly base: URL | null;

  constructor(private readonly config = readThreeSystemConfig()) {
    this.base = httpBase(config.eakbBaseUrl);
  }

  health(): Promise<ServiceProbeStatus> {
    return probe(this.base, "healthz", this.config.timeoutMs);
  }

  submitProposal(input: SubmitProposalInput): Promise<{ proposal: EakbProposalView; deduped: boolean }> {
    return this.call("v1/proposals", this.config.eakbSubmitApiKey, z.object({ proposal, deduped: z.boolean() }), {
      corpus_id: input.corpusId ?? this.config.defaultCorpusId,
      target_doc_id: input.targetDocId,
      title: input.title,
      content: input.content,
      authority_tier: input.authorityTier ?? "l2_agent_draft",
      evidence_refs: input.evidenceRefs?.map(({ kind, ref, excerpt, digest }) => ({ kind, ref, excerpt, digest })),
      source_graph_id: input.sourceGraphId,
      source_channel_id: input.sourceChannelId,
      idempotency_key: input.idempotencyKey,
    });
  }

  async listProposals(status?: string): Promise<EakbProposalView[]> {
    const path = status ? `v1/proposals?${new URLSearchParams({ status })}` : "v1/proposals";
    const result = await this.call(path, this.config.eakbReviewApiKey, z.object({ proposals: z.array(proposal) }));
    return result.proposals;
  }

  async reviewProposal(proposalId: string, input: ReviewProposalInput): Promise<EakbProposalView> {
    const path = `v1/proposals/${idSegment(proposalId)}/review`;
    const result = await this.call(path, this.config.eakbReviewApiKey, z.object({ proposal }), {
      decision: input.decision,
      review_note: input.reviewNote,
      allow_override_l0: input.allowOverrideL0,
    });
    return result.proposal;
  }

  async searchHybrid(query: string, corpusId = this.config.defaultCorpusId, topK = 8): Promise<EakbSearchHitView[]> {
    const { hits } = await this.call("v1/search/hybrid", this.config.eakbSubmitApiKey, z.object({ hits: z.array(searchHit) }), {
      query,
      corpus_ids: [corpusId],
      limit: topK,
    });
    return hits;
  }

  private async call<T>(path: string, apiKey: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    let response: Response;
    let json: unknown;
    try {
      const result = await request(this.base, path, this.config.timeoutMs, apiKey ? { "X-API-Key": apiKey } : {}, body);
      response = result.response;
      json = await readJson(response, result.signal);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new EakbClientError(502, "response_too_large", "EAKB response body exceeded byte limit");
      }
      if (isTimeout(error)) throw new EakbClientError(504, "timeout", "EAKB request timed out");
      throw new EakbClientError(502, "unreachable", "EAKB request failed");
    }

    if (!response.ok) {
      const parsed = eakbError.safeParse(json);
      if (response.status === 409 && parsed.success && parsed.data.code === "l0_override_required") {
        let message = parsed.data.message || "EAKB requires explicit permission to override L0 authority";
        for (const key of [this.config.eakbSubmitApiKey, this.config.eakbReviewApiKey]) {
          if (key.trim()) message = message.replaceAll(key.trim(), "[REDACTED]");
        }
        throw new EakbClientError(409, parsed.data.code, message);
      }
      throw new EakbClientError(response.status, `http_${response.status}`, `EAKB returned HTTP ${response.status}`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new EakbClientError(502, "invalid_response", "EAKB returned an invalid response");
    return parsed.data;
  }
}
