import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import {
  ContextGraphClient,
  EakbClient,
  EakbClientError,
  deterministicTopicGraphId,
  readThreeSystemConfig,
} from "./server/three-system-clients.ts";

type RecordedRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
};

type MockResponse = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  partialBody?: string;
};

async function mockUpstream(
  t: TestContext,
  respond: (request: RecordedRequest) => MockResponse | undefined,
) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    try {
      let rawBody = "";
      req.setEncoding("utf8");
      for await (const chunk of req) rawBody += chunk;
      const request: RecordedRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      };
      requests.push(request);
      const response = respond(request);
      if (!response) return;
      res.writeHead(response.status, { "content-type": "application/json", ...response.headers });
      if (response.partialBody !== undefined) {
        res.write(response.partialBody);
        return;
      }
      res.end(response.body === undefined ? undefined : JSON.stringify(response.body));
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  return { baseUrl, requests, close };
}

test("reads three-system defaults, URL aliases, and per-operation EAKB keys", () => {
  assert.deepEqual(readThreeSystemConfig({}), {
    enabled: true,
    autoDistillOnResolve: true,
    cgBaseUrl: "http://127.0.0.1:52341",
    cgToken: "",
    eakbBaseUrl: "http://127.0.0.1:18080",
    eakbSubmitApiKey: "",
    eakbReviewApiKey: "",
    defaultCorpusId: "corp-main",
    timeoutMs: 4000,
  });

  const aliases = readThreeSystemConfig({
    OPC_THREE_SYSTEM_ENABLED: "0",
    OPC_THREE_SYSTEM_AUTO_DISTILL: "0",
    OPC_CONTEXT_GRAPH_URL: "https://cg-alias.example",
    CG_AUTH_TOKEN: "cg-alias-token",
    OPC_EAKB_BASE_URL: "https://kb-alias.example",
    EAKB_API_KEY: "legacy-key",
    EAKB_DEFAULT_CORPUS_ID: "corp-other",
    OPC_THREE_SYSTEM_TIMEOUT_MS: "1",
  });
  assert.deepEqual(aliases, {
    enabled: false,
    autoDistillOnResolve: false,
    cgBaseUrl: "https://cg-alias.example",
    cgToken: "cg-alias-token",
    eakbBaseUrl: "https://kb-alias.example",
    eakbSubmitApiKey: "legacy-key",
    eakbReviewApiKey: "legacy-key",
    defaultCorpusId: "corp-other",
    timeoutMs: 500,
  });

  const preferred = readThreeSystemConfig({
    OPC_CONTEXT_GRAPH_URL: "https://cg-alias.example",
    CONTEXT_GRAPH_URL: "https://cg.example",
    CG_AUTH_TOKEN: "cg-alias-token",
    CONTEXT_GRAPH_TOKEN: "cg-token",
    OPC_EAKB_BASE_URL: "https://kb-alias.example",
    EAKB_BASE_URL: "https://kb.example",
    EAKB_API_KEY: "legacy-key",
    EAKB_SUBMIT_API_KEY: "submit-key",
    EAKB_REVIEW_API_KEY: "review-key",
    OPC_THREE_SYSTEM_TIMEOUT_MS: "50000",
  });
  assert.equal(preferred.cgBaseUrl, "https://cg.example");
  assert.equal(preferred.cgToken, "cg-token");
  assert.equal(preferred.eakbBaseUrl, "https://kb.example");
  assert.equal(preferred.eakbSubmitApiKey, "submit-key");
  assert.equal(preferred.eakbReviewApiKey, "review-key");
  assert.equal(preferred.timeoutMs, 15000);
  assert.equal(readThreeSystemConfig({ OPC_THREE_SYSTEM_TIMEOUT_MS: "invalid" }).timeoutMs, 4000);
});

test("topic graph ID follows the shared room/topic derivation", () => {
  const graphId = deterministicTopicGraphId("room-test", "topic-test");
  assert.equal(graphId, "chan_204d4bcac06e411eefcc6685");
  assert.equal(deterministicTopicGraphId("room-test", "topic-test"), graphId);
  assert.notEqual(deterministicTopicGraphId("other-room", "topic-test"), graphId);
  assert.notEqual(deterministicTopicGraphId("room-test", "other-topic"), graphId);
});

test("Context Graph sends Bearer auth and maps v0.3 graph, node, and bundle responses", async (t) => {
  const graphId = "chan_test/one?";
  const graphPath = "/v1/graphs/chan_test%2Fone%3F";
  const timestamp = "2026-12-25T06:00:00.000Z";
  const nodeInput = {
    kind: "decision",
    content: "Adopt the proposal",
    tier: "stable_frame",
    authority: "human_pinned",
    resourceKey: "topic:accepted",
    metadata: { messageId: "message-1" },
  };
  const node = { id: "node-1", ...nodeInput, status: "active", version: 1, recordedAt: timestamp };
  let graphCreations = 0;
  const upstream = await mockUpstream(t, ({ method, path }) => {
    if (method === "GET" && path === "/health") {
      return { status: 200, body: { ok: true, service: "context-graph", version: "0.3.0" } };
    }
    if (method === "POST" && path === "/v1/graphs") {
      graphCreations++;
      if (graphCreations === 2) {
        return { status: 409, body: { ok: false, error: { code: "ALREADY_EXISTS" } } };
      }
      if (graphCreations === 3) return { status: 200 };
      return { status: 201, body: { ok: true, graph: { id: graphId, name: "Topic one" } } };
    }
    if (path === `${graphPath}/nodes` && method === "POST") {
      return { status: 201, body: { ok: true, node } };
    }
    if (path === `${graphPath}/nodes` && method === "GET") {
      return { status: 200, body: { ok: true, nodes: [node] } };
    }
    if (path === `${graphPath}/knowledge-bundle` && method === "POST") {
      return {
        status: 200,
        body: {
          ok: true,
          graphId,
          generatedAt: timestamp,
          items: [{
            nodeId: node.id,
            kind: node.kind,
            content: node.content,
            authority: node.authority,
            validFrom: timestamp,
          }],
          markdown: "## Adopt the proposal",
        },
      };
    }
    return { status: 404 };
  });
  const cg = new ContextGraphClient(readThreeSystemConfig({
    CONTEXT_GRAPH_URL: upstream.baseUrl,
    CONTEXT_GRAPH_TOKEN: "test-cg-token",
  }));

  const health = await cg.health();
  assert.equal(health.configured, true);
  assert.equal(health.reachable, true);
  assert.equal(health.endpointHost, new URL(upstream.baseUrl).host);
  assert.equal(await cg.ensureGraph(graphId, "Topic one"), true);
  assert.equal(await cg.ensureGraph(graphId, "Topic one"), true);
  assert.equal(await cg.ensureGraph(graphId, "Topic one"), true);
  assert.deepEqual(await cg.addNode(graphId, nodeInput), node);
  assert.deepEqual(await cg.listNodes(graphId), [node]);
  assert.deepEqual(await cg.exportKnowledgeBundle(graphId), {
    graphId,
    nodeCount: 1,
    nodes: [{
      id: node.id,
      kind: node.kind,
      content: node.content,
      authority: node.authority,
      validFrom: timestamp,
    }],
    markdown: "## Adopt the proposal",
    exportedAt: timestamp,
  });

  assert.deepEqual(upstream.requests.map(({ method, path, body }) => ({ method, path, body })), [
    { method: "GET", path: "/health", body: undefined },
    { method: "POST", path: "/v1/graphs", body: { id: graphId, name: "Topic one" } },
    { method: "POST", path: "/v1/graphs", body: { id: graphId, name: "Topic one" } },
    { method: "POST", path: "/v1/graphs", body: { id: graphId, name: "Topic one" } },
    { method: "POST", path: `${graphPath}/nodes`, body: nodeInput },
    { method: "GET", path: `${graphPath}/nodes`, body: undefined },
    { method: "POST", path: `${graphPath}/knowledge-bundle`, body: {} },
  ]);
  for (const { headers } of upstream.requests) {
    assert.equal(headers.authorization, "Bearer test-cg-token");
    assert.equal(headers["x-api-key"], undefined);
  }
});

const proposalId = "proposal-one";
const sourceGraphId = "chan_topic_one";
const sourceChannelId = "opc:room:topic";
const evidence = [{ kind: "im_event" as const, ref: "message-1", excerpt: "accepted" }];
const proposalWire = {
  proposal_id: proposalId,
  tenant_id: "tenant-one",
  corpus_id: "corp-main",
  target_doc_id: "doc-one",
  status: "pending",
  authority_tier: "l2_agent_draft",
  title: "Topic one",
  content: "Accepted conclusion",
  evidence_refs: evidence,
  source_graph_id: sourceGraphId,
  source_channel_id: sourceChannelId,
  created_at: "2026-12-25T06:00:00.000Z",
  updated_at: "2026-12-25T06:01:00.000Z",
};
const proposalView = {
  id: proposalId,
  corpusId: proposalWire.corpus_id,
  targetDocId: proposalWire.target_doc_id,
  status: proposalWire.status,
  authorityTier: proposalWire.authority_tier,
  title: proposalWire.title,
  content: proposalWire.content,
  evidenceRefs: evidence,
  sourceGraphId,
  sourceChannelId,
  createdAt: proposalWire.created_at,
  updatedAt: proposalWire.updated_at,
};

test("EAKB submits L2 drafts and searches with the submit key while listing with the review key", async (t) => {
  let submissions = 0;
  const searchHit = {
    span_ref: { doc_ref: { corpus_id: "corp-main", doc_id: "doc-one", version_id: "v-one" } },
    title: "Topic one",
    section_path: "Decisions",
    snippet: "Accepted conclusion",
    score: 0.92,
  };
  const upstream = await mockUpstream(t, ({ method, path }) => {
    if (method === "GET" && path === "/healthz") {
      return { status: 200, body: { status: "ok", uptime_s: 42 } };
    }
    if (method === "POST" && path === "/v1/proposals") {
      const deduped = submissions++ > 0;
      return { status: deduped ? 200 : 201, body: { proposal: proposalWire, deduped } };
    }
    if (method === "GET" && path === "/v1/proposals?status=pending") {
      return { status: 200, body: { proposals: [proposalWire] } };
    }
    if (method === "POST" && path === "/v1/search/hybrid") {
      return { status: 200, body: { status: "ok", hits: [searchHit] } };
    }
    return { status: 404 };
  });
  const kb = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_API_KEY: "legacy-key",
    EAKB_SUBMIT_API_KEY: "test-submit-key",
    EAKB_REVIEW_API_KEY: "test-review-key",
  }));
  const input = {
    title: proposalWire.title,
    content: proposalWire.content,
    targetDocId: proposalWire.target_doc_id,
    sourceGraphId,
    sourceChannelId,
    evidenceRefs: evidence,
    idempotencyKey: "topic-1-revision-1",
  };

  assert.equal((await kb.health()).reachable, true);
  assert.partialDeepStrictEqual(await kb.submitProposal(input), { proposal: proposalView, deduped: false });
  assert.partialDeepStrictEqual(await kb.submitProposal(input), { proposal: proposalView, deduped: true });
  const proposals = await kb.listProposals("pending");
  assert.equal(proposals.length, 1);
  assert.partialDeepStrictEqual(proposals[0], proposalView);
  assert.deepEqual(await kb.searchHybrid("accepted conclusion"), [{
    corpusId: "corp-main",
    docId: "doc-one",
    versionId: "v-one",
    title: searchHit.title,
    sectionPath: searchHit.section_path,
    snippet: searchHit.snippet,
    score: searchHit.score,
  }]);
  await kb.searchHybrid("alternate", "corp-other", 3);

  const submissionBody = {
    corpus_id: "corp-main",
    target_doc_id: input.targetDocId,
    title: input.title,
    content: input.content,
    authority_tier: "l2_agent_draft",
    evidence_refs: evidence,
    source_graph_id: sourceGraphId,
    source_channel_id: sourceChannelId,
    idempotency_key: input.idempotencyKey,
  };
  assert.deepEqual(upstream.requests.map(({ headers }) => headers["x-api-key"]), [
    undefined,
    "test-submit-key",
    "test-submit-key",
    "test-review-key",
    "test-submit-key",
    "test-submit-key",
  ]);
  assert.ok(upstream.requests.every(({ headers }) => headers.authorization === undefined));
  assert.deepEqual(upstream.requests.map(({ body }) => body), [
    undefined,
    submissionBody,
    submissionBody,
    undefined,
    { query: "accepted conclusion", corpus_ids: ["corp-main"], limit: 8 },
    { query: "alternate", corpus_ids: ["corp-other"], limit: 3 },
  ]);
});

test("EAKB preserves the L0 review conflict and sends an override only when requested", async (t) => {
  const message = "Explicit permission is required to override L0";
  const upstream = await mockUpstream(t, ({ method, path, body }) => {
    if (method !== "POST" || path !== `/v1/proposals/${proposalId}/review`) return { status: 404 };
    if ((body as Record<string, unknown>).allow_override_l0 !== true) {
      return { status: 409, body: { code: "l0_override_required", message } };
    }
    return {
      status: 200,
      body: { proposal: { ...proposalWire, status: "merged", review_note: "Confirmed" } },
    };
  });
  const kb = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_SUBMIT_API_KEY: "test-submit-key",
    EAKB_REVIEW_API_KEY: "test-review-key",
  }));
  await assert.rejects(kb.reviewProposal(proposalId, { decision: "approve" }), (error: unknown) => {
    assert.ok(error instanceof EakbClientError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "l0_override_required");
    assert.match(error.message, /override L0/i);
    return true;
  });
  assert.equal(upstream.requests.length, 1);
  assert.deepEqual(upstream.requests[0]?.body, { decision: "approve" });
  assert.deepEqual(await kb.reviewProposal(proposalId, {
    decision: "approve", reviewNote: "Confirmed", allowOverrideL0: true,
  }), { ...proposalView, status: "merged", reviewNote: "Confirmed" });
  assert.deepEqual(upstream.requests[1]?.body, {
    decision: "approve", review_note: "Confirmed", allow_override_l0: true,
  });
  assert.ok(upstream.requests.every(({ headers }) =>
    headers["x-api-key"] === "test-review-key" && headers.authorization === undefined));
});

test("EAKB keeps the other operation's key private when the required key is missing", async (t) => {
  const upstream = await mockUpstream(t, () => ({ status: 401 }));
  const reviewOnly = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_REVIEW_API_KEY: "test-review-key",
  }));
  const submitOnly = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_SUBMIT_API_KEY: "test-submit-key",
  }));
  await assert.rejects(reviewOnly.searchHybrid("content"));
  await assert.rejects(submitOnly.listProposals());
  assert.ok(upstream.requests.every(({ headers }) =>
    headers["x-api-key"] === undefined && headers.authorization === undefined));
});

test("EAKB refuses redirects on authenticated requests", async (t) => {
  const target = await mockUpstream(t, () => ({ status: 200, body: { proposals: [] } }));
  const upstream = await mockUpstream(t, () => ({
    status: 307,
    headers: { location: `${target.baseUrl}/v1/proposals` },
  }));
  const kb = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_REVIEW_API_KEY: "test-review-key",
  }));
  await assert.rejects(kb.listProposals());
  assert.equal(upstream.requests[0]?.headers["x-api-key"], "test-review-key");
  assert.deepEqual(target.requests, []);
});

test("health probes fail open when unreachable without reporting graph creation success", async (t) => {
  const upstream = await mockUpstream(t, () => ({ status: 503 }));
  const config = readThreeSystemConfig({
    CONTEXT_GRAPH_URL: upstream.baseUrl,
    EAKB_BASE_URL: upstream.baseUrl,
  });
  const cg = new ContextGraphClient(config);
  const kb = new EakbClient(config);
  assert.equal((await cg.health()).reachable, false);
  assert.equal((await kb.health()).reachable, false);
  assert.equal(await cg.ensureGraph("chan_offline"), false);
  await upstream.close();

  const healthStatuses = await Promise.all([cg.health(), kb.health()]);
  for (const health of healthStatuses) {
    assert.equal(health.configured, true);
    assert.equal(health.reachable, false);
    assert.equal(health.endpointHost, new URL(upstream.baseUrl).host);
    assert.ok(health.error);
  }
  assert.equal(await cg.ensureGraph("chan_offline"), false);
});

test("health probes time out against a stalled service", { timeout: 5000 }, async (t) => {
  const upstream = await mockUpstream(t, () => undefined);
  const config = readThreeSystemConfig({
    CONTEXT_GRAPH_URL: upstream.baseUrl,
    EAKB_BASE_URL: upstream.baseUrl,
    OPC_THREE_SYSTEM_TIMEOUT_MS: "500",
  });
  const cg = new ContextGraphClient(config);
  const kb = new EakbClient(config);
  const [cgHealth, kbHealth] = await Promise.all([cg.health(), kb.health()]);
  assert.equal(cgHealth.reachable, false);
  assert.equal(kbHealth.reachable, false);
  assert.deepEqual(upstream.requests.map(({ path }) => path).sort(), ["/health", "/healthz"]);
});

test("EAKB bounds response body reads by the request timeout", { timeout: 5000 }, async (t) => {
  const upstream = await mockUpstream(t, () => ({ status: 200, partialBody: '{"proposals":[' }));
  const kb = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_REVIEW_API_KEY: "test-review-key",
    OPC_THREE_SYSTEM_TIMEOUT_MS: "500",
  }));
  await assert.rejects(kb.listProposals(), (error: unknown) => {
    assert.ok(error instanceof EakbClientError);
    assert.equal(error.status, 504);
    assert.equal(error.code, "timeout");
    return true;
  });
  assert.equal(upstream.requests[0]?.path, "/v1/proposals");
});

test("clients reject malformed success bodies instead of manufacturing persisted results", async (t) => {
  const upstream = await mockUpstream(t, () => ({ status: 201, body: { ok: true } }));
  const config = readThreeSystemConfig({
    CONTEXT_GRAPH_URL: upstream.baseUrl,
    EAKB_BASE_URL: upstream.baseUrl,
    EAKB_SUBMIT_API_KEY: "test-submit-key",
  });
  const cg = new ContextGraphClient(config);
  const kb = new EakbClient(config);
  await assert.rejects(cg.addNode("chan_one", { kind: "fact", content: "First fact" }));
  await assert.rejects(cg.exportKnowledgeBundle("chan_one"));
  await assert.rejects(kb.submitProposal({
    title: "Topic one", content: "Accepted conclusion", idempotencyKey: "topic-one-resolved",
  }));
});

test("clients enforce response body byte cap without buffering unbounded payloads", async (t) => {
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const chunk = Buffer.alloc(512 * 1024, 0x20);
    // Stream >5 MiB without Content-Length to exercise streaming cap
    res.write('{"proposals":[');
    for (let i = 0; i < 11; i++) {
      if (!res.writableEnded) res.write(chunk);
    }
    res.end("]}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const kb = new EakbClient(readThreeSystemConfig({
    EAKB_BASE_URL: baseUrl,
    EAKB_REVIEW_API_KEY: "test-review-key",
    OPC_THREE_SYSTEM_TIMEOUT_MS: "2000",
  }));
  await assert.rejects(kb.listProposals(), (error: unknown) => {
    assert.ok(error instanceof EakbClientError);
    assert.equal(error.status, 502);
    assert.equal(error.code, "response_too_large");
    return true;
  });
  const cg = new ContextGraphClient(readThreeSystemConfig({
    CONTEXT_GRAPH_URL: baseUrl,
    OPC_THREE_SYSTEM_TIMEOUT_MS: "2000",
  }));
  await assert.rejects(cg.listNodes("chan_one"), /byte limit/);
});
