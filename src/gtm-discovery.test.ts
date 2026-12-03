import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Context } from "hono";
import { Hono } from "hono";
import { extractTaskPipelineMetadata } from "./execution-pipeline-types.ts";
import {
  GtmDiscoveryService,
  registerGtmDiscoveryRoutes,
  type GtmDiscoveryItem,
} from "./server/gtm-discovery.ts";
import { ApiError } from "./server/logic.ts";
import { TaskPlanningStore } from "./server/task-planning.ts";

const GTM_URL = "http://127.0.0.1:52334";
const SUBMIT_TOKEN = "gtm-discovery-test-submit-token";
const PAGE_LENS_PAIN = "页面语义抓取一刷新就丢，付费前没法在 90 秒内自己验。";
const FROZEN_PAIN = "归档仓库里的旧导入脚本在新版 Chrome 上直接崩溃。";

const EXPECTED_REFS = [
  "gtm:signal:sig_page_lens_buyer",
  "gtm:signal:sig_frozen_buyer",
  "gtm:fix:page-lens:SIGNAL_RADAR",
  "gtm:fix:page-lens:PROOF_MECHANISM",
  "gtm:readme:page-lens",
  "gtm:exp:exp_iterate_pl",
] as const;

function signal(input: {
  id: string;
  slug: string;
  name: string;
  role: "BUYER_HELP" | "VENDOR_PITCH" | "BUILDER_BRAG";
  tier: "HOT_SNIPER" | "WARM_NURTURE" | "NOISE_SKIP";
  score: number;
  pain: string;
  url: string;
}) {
  return {
    id: input.id,
    sourceChannel: "github_issues" as const,
    sourceUrl: input.url,
    authorHandle: "@buyer",
    title: input.pain,
    scrubbedBody: input.pain,
    redactionsApplied: 0,
    matchedProductSlug: input.slug,
    productSlug: input.slug,
    matchedProductName: input.name,
    intentScore: input.score,
    intentTier: input.tier,
    speakerRole: input.role,
    scoreBreakdown: {
      acutePainScore: 30,
      urgencyTriggerScore: 20,
      workaroundFailureScore: 15,
      icpFitScore: 16,
    },
    extractedPainPoint: input.pain,
    recommendedWedgeSlug: input.slug === "page-lens" ? "pagelens-interpret" : input.slug,
    competitorSlug: input.slug === "page-lens" ? "manual-dom-copy" : null,
    capturedAt: "2026-12-01T00:00:00.000Z",
  };
}

function portfolioSummary() {
  return {
    generatedAt: "2026-12-02T00:00:00.000Z",
    servicePort: 52334,
    products: [
      {
        slug: "page-lens",
        name: "Page Lens",
        repoUrl: "https://github.com/magele758/page-lens",
      },
      {
        slug: "shelf-archive",
        name: "Shelf Archive",
        repoUrl: "https://github.com/magele758/shelf-archive",
      },
    ],
    ossIntegrations: [],
    totals: {
      productsTracked: 2,
      signalsScored: 5,
      hotSignalsCount: 4,
      pendingApprovalsCount: 2,
      approvedOutreachCount: 0,
      totalGrossRevenueCents: 0,
      totalNetContributionCents: 0,
      scaleChannelsCount: 0,
      killChannelsCount: 1,
    },
    diagnostics: [
      {
        productSlug: "page-lens",
        productName: "Page Lens",
        perceivedValueScore: 6.2,
        totalFrictionScore: 8.1,
        netConversionForce: -1.9,
        gapDiagnosis: "CHASM_BLOCKED",
        primaryBottleneck: "DISCOVERY_BLINDNESS",
        bottleneckExplanation: "买家找不到 90 秒内验证 Page Lens 的路径。",
        prescribedFixes: [
          {
            layer: "SIGNAL_RADAR",
            action: "监听 GitHub Issues 里页面语义抓取失败的买家求助。",
            ossModuleUsed: "@opc/gtm-agent",
            expectedLift: "高意图线索 +30%",
          },
          {
            layer: "PROOF_MECHANISM",
            action: "在 README 加入可复现的前后对比与验证命令。",
            ossModuleUsed: "page-lens",
            expectedLift: "首屏信任 +20%",
          },
        ],
        messagingDiff: {
          beforeEngineerSpeak: "DOM distillation pipeline",
          afterJtbdHook: "90 秒看清这个页面到底在卖什么。",
          thirtySecondAhaDemo: "粘贴 URL，左右对比抓取结果。",
        },
        fourteenDayPlaybook: [],
      },
    ],
    signals: [
      signal({
        id: "sig_page_lens_buyer",
        slug: "page-lens",
        name: "Page Lens",
        role: "BUYER_HELP",
        tier: "HOT_SNIPER",
        score: 91,
        pain: PAGE_LENS_PAIN,
        url: "https://github.com/magele758/page-lens/issues/41",
      }),
      signal({
        id: "sig_vendor_pitch",
        slug: "page-lens",
        name: "Page Lens",
        role: "VENDOR_PITCH",
        tier: "HOT_SNIPER",
        score: 96,
        pain: "我们的代运营套餐可以包下你的获客。",
        url: "https://example.invalid/vendor-pitch",
      }),
      signal({
        id: "sig_builder_brag",
        slug: "page-lens",
        name: "Page Lens",
        role: "BUILDER_BRAG",
        tier: "HOT_SNIPER",
        score: 90,
        pain: "我做了个更强的爬虫框架，欢迎 star。",
        url: "https://example.invalid/builder-brag",
      }),
      signal({
        id: "sig_warm_skip",
        slug: "page-lens",
        name: "Page Lens",
        role: "BUYER_HELP",
        tier: "WARM_NURTURE",
        score: 60,
        pain: "有空再看看文档。",
        url: "https://example.invalid/warm",
      }),
      signal({
        id: "sig_frozen_buyer",
        slug: "shelf-archive",
        name: "Shelf Archive",
        role: "BUYER_HELP",
        tier: "HOT_SNIPER",
        score: 88,
        pain: FROZEN_PAIN,
        url: "https://github.com/magele758/shelf-archive/issues/9",
      }),
    ],
    drafts: [
      {
        id: "draft_outreach_1",
        signalId: "sig_page_lens_buyer",
        productSlug: "page-lens",
        channel: "github_issues",
        campaignSlug: "sniper-page-lens",
        utmUrl: "https://example.invalid/page-lens?utm_campaign=sniper",
        sniperReplyDraft: "先给你一个 90 秒本地验证命令，再决定要不要装完整版。",
        approvalStatus: "PENDING_ZOOM_APPROVAL",
        zoomTaskId: "zoom_draft_1",
        createdAt: "2026-12-02T01:00:00.000Z",
      },
      {
        id: "draft_outreach_2",
        signalId: "sig_frozen_buyer",
        productSlug: "shelf-archive",
        channel: "x",
        campaignSlug: "sniper-shelf",
        utmUrl: "https://example.invalid/shelf?utm_campaign=sniper",
        sniperReplyDraft: "这条是外联草稿，不应该变成写代码任务。",
        approvalStatus: "PENDING_ZOOM_APPROVAL",
        zoomTaskId: "zoom_draft_2",
        createdAt: "2026-12-02T01:05:00.000Z",
      },
    ],
    experiments: [
      {
        id: "exp_iterate_pl",
        productSlug: "page-lens",
        channel: "github_issues",
        hypothesis: "首屏改成买家痛点后，激活率会上去。",
        campaignSlug: "readme-hook",
        impressions: 1000,
        clicks: 80,
        acquiredCount: 20,
        activatedCount: 6,
        medianTtfvSeconds: 70,
        paidOrders: 1,
        grossRevenueCents: 2900,
        morFeeCents: 200,
        llmTokenCostCents: 40,
        channelSpendCents: 0,
        founderHoursSpent: 3,
        ctrPct: 8,
        acquireToActivatePct: 30,
        activateToPaidPct: 16.6,
        netContributionCents: 2660,
        netMarginPct: 91,
        effectiveCacCents: 0,
        estimatedLtvCents: 8000,
        ltvToCacRatio: 0,
        revenuePerFounderHourUsd: 9,
        verdict: "ITERATE",
        confidenceScore: 0.62,
        decisionRationale: "激活还不够稳，继续改首屏证明。",
        nextAction: "补上 90 秒安装片段并复测激活率。",
      },
      {
        id: "exp_kill_shelf",
        productSlug: "shelf-archive",
        channel: "x",
        hypothesis: "冷启动投放能救活归档仓库。",
        campaignSlug: "archive-ads",
        impressions: 500,
        clicks: 4,
        acquiredCount: 0,
        activatedCount: 0,
        medianTtfvSeconds: 0,
        paidOrders: 0,
        grossRevenueCents: 0,
        morFeeCents: 0,
        llmTokenCostCents: 10,
        channelSpendCents: 4000,
        founderHoursSpent: 6,
        ctrPct: 0.8,
        acquireToActivatePct: 0,
        activateToPaidPct: 0,
        netContributionCents: -4010,
        netMarginPct: -100,
        effectiveCacCents: 0,
        estimatedLtvCents: 0,
        ltvToCacRatio: 0,
        revenuePerFounderHourUsd: 0,
        verdict: "KILL",
        confidenceScore: 0.9,
        decisionRationale: "冻结产品继续买量只是在烧时间。",
        nextAction: "停止投放。",
      },
    ],
    v2: {
      version: "0.2.0",
      focusGate: {
        activePrimarySpearhead: "page-lens",
        secondarySpearhead: "agent-term",
        secondarySpearheadUnlocked: false,
        secondaryUnlockProgress: {
          personalLicensesSold: 0,
          targetPersonalLicenses: 10,
          qualifiedClicks: 12,
          targetClicks: 100,
          activateToPaidPct: 0,
          targetActivateToPaidPct: 3,
        },
        maxActiveSpearheads: 1,
        maxScaleChannels: 2,
        activeScaleChannels: [],
        focusViolationWarnings: [],
        totalNonZeroStars: 123,
        items: [
          {
            slug: "page-lens",
            name: "Page Lens",
            stars: 120,
            focusTier: "PRIMARY_SPEARHEAD",
            snipingPermittedNow: true,
            pricingTrack: "OPCL1_ONETIME_PLUS_TEAM",
            feedsSpearheadSlug: null,
            unlockCondition: "第一尖刀允许立即狙击。",
          },
          {
            slug: "shelf-archive",
            name: "Shelf Archive",
            stars: 3,
            focusTier: "FROZEN_ARCHIVE",
            snipingPermittedNow: false,
            pricingTrack: "FROZEN",
            feedsSpearheadSlug: null,
            unlockCondition: "冻结归档，禁止狙击与独立收费。",
          },
        ],
      },
      readmeAudits: [
        {
          repoSlug: "page-lens",
          productSlug: "page-lens",
          productName: "Page Lens",
          score: 62,
          overallScore: 62,
          verdict: "ITERATE_README",
          checks: [
            {
              code: "MISSING_90S_INSTALL_SNIPPET",
              label: "90 秒安装片段",
              passed: false,
              evidence: "README 首屏没有可复制的安装命令。",
              fixPrescription: "在首屏加入 90 秒零安装楔子命令。",
            },
            {
              code: "MISSING_PROOF_OR_DEMO",
              label: "证明或演示",
              passed: true,
              evidence: "已有演示 GIF。",
              fixPrescription: "",
            },
          ],
          failedChecks: ["MISSING_90S_INSTALL_SNIPPET"],
          missingBlocks: ["90s-install"],
          rewrittenFirstScreenMarkdown: "# Page Lens\n\n90 秒看清任意页面的购买意图。",
        },
      ],
      geoAudits: [],
    },
  };
}

function harness(options?: {
  summary?: { signals: ReadonlyArray<{ id: string; intentScore: number }>; drafts: readonly object[] };
  autopilot?: boolean;
  fail?: "refused" | "http";
}) {
  const db = new DatabaseSync(":memory:");
  const taskPlanning = new TaskPlanningStore(db);
  const summary = options?.summary ?? portfolioSummary();
  const calls: Array<{ taskId: string; item: GtmDiscoveryItem }> = [];
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (options?.fail === "refused") {
      const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:52334"), {
        code: "ECONNREFUSED",
      });
      throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED", cause });
    }
    if (options?.fail === "http") {
      return new Response(JSON.stringify({ error: "gtm-agent down" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(summary), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const service = new GtmDiscoveryService({
    db,
    taskPlanning,
    gtmAgentUrl: GTM_URL,
    fetchFn,
    isAutopilotEnabled: () => options?.autopilot ?? true,
    onAutoAdvanceTask: async (taskId: string, item: GtmDiscoveryItem) => {
      calls.push({ taskId, item });
    },
  });
  return { db, taskPlanning, service, calls, urls, summary };
}

function refsOf(store: TaskPlanningStore) {
  return store
    .listTasks({ includeSubtasks: true })
    .map((task) => task.sourceRef)
    .filter((ref): ref is string => Boolean(ref))
    .sort();
}

function taskByRef(store: TaskPlanningStore, sourceRef: string) {
  const task = store.listTasks({ includeSubtasks: true }).find((item) => item.sourceRef === sourceRef);
  assert.ok(task, `missing task ${sourceRef}`);
  return task;
}

function copyFields(value: object): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) record[key] = field;
  return record;
}

function reachableFlag(status: unknown): boolean | undefined {
  if (!status || typeof status !== "object" || Array.isArray(status)) return undefined;
  const record = copyFields(status);
  if (typeof record.reachable === "boolean") return record.reachable;
  if (typeof record.lastReachable === "boolean") return record.lastReachable;
  if (record.lastReachable === 0 || record.lastReachable === 1) return record.lastReachable === 1;
  if (typeof record.last_reachable === "number") return record.last_reachable === 1;
  const last = record.lastResult ?? record.last_result;
  if (last && typeof last === "object" && !Array.isArray(last)) {
    const nested = copyFields(last);
    if (typeof nested.reachable === "boolean") return nested.reachable;
  }
  return undefined;
}

function receiptRows(value: unknown): Array<Record<string, unknown>> {
  let list: unknown[] | undefined;
  if (Array.isArray(value)) list = value;
  else if (value && typeof value === "object" && "receipts" in value && Array.isArray(value.receipts)) {
    list = value.receipts;
  }
  if (!list) assert.fail(`receipts payload not a list: ${JSON.stringify(value)}`);
  const rows: Array<Record<string, unknown>> = [];
  for (const row of list) {
    if (row && typeof row === "object" && !Array.isArray(row)) rows.push(copyFields(row));
  }
  return rows;
}

function receiptField(row: Record<string, unknown>, camel: string, snake: string) {
  return row[camel] ?? row[snake];
}

function readSync(value: unknown) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "sync body is not an object");
  const outer = copyFields(value);
  const nested = outer.result;
  const body = nested && typeof nested === "object" && !Array.isArray(nested) ? copyFields(nested) : outer;
  assert.ok(Array.isArray(body.createdTaskIds), "createdTaskIds missing");
  const createdTaskIds = body.createdTaskIds.filter((id): id is string => typeof id === "string");
  assert.equal(createdTaskIds.length, body.createdTaskIds.length);
  assert.equal(typeof body.source, "string");
  assert.equal(typeof body.reachable, "boolean");
  return {
    ok: body.ok,
    source: body.source,
    reachable: body.reachable,
    createdTaskIds,
    dedupedCount: body.dedupedCount,
    skippedDraftsCount: body.skippedDraftsCount,
  };
}

function installErrors(app: Hono) {
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400);
    }
    const message = error instanceof Error ? error.message : "internal";
    return c.json({ error: "internal", message }, 500);
  });
}

function requireUser(c: Context) {
  if (c.req.header("x-opc-user") !== "founder") {
    throw new ApiError(401, "auth", "需要登录");
  }
  return { id: "founder", name: "founder" };
}

test("pull extracts coding tasks, skips outreach, and dedupes the second pull", async (t) => {
  const env = harness();
  t.after(() => env.db.close());

  const first = await env.service.pullFromGtmAgent();
  assert.equal(first.ok, true);
  assert.equal(first.source, "pull");
  assert.equal(first.reachable, true);
  assert.equal(first.gtmAgentUrl, GTM_URL);
  assert.equal(first.skippedDraftsCount, 2);
  assert.equal(first.createdTaskIds.length, EXPECTED_REFS.length);
  assert.deepEqual(refsOf(env.taskPlanning), [...EXPECTED_REFS].sort());
  assert.equal(env.urls.length, 1);
  assert.equal(env.urls[0], `${GTM_URL}/api/v1/summary`);
  for (const ref of refsOf(env.taskPlanning)) {
    assert.match(ref, /^gtm:(signal|fix|readme|exp):/);
    assert.equal(ref.includes("draft_outreach"), false);
    assert.equal(ref.includes("sig_vendor_pitch"), false);
    assert.equal(ref.includes("sig_builder_brag"), false);
    assert.equal(ref.includes("sig_warm_skip"), false);
    assert.equal(ref.includes("exp_kill_shelf"), false);
  }

  const spearhead = taskByRef(env.taskPlanning, "gtm:signal:sig_page_lens_buyer");
  const frozen = taskByRef(env.taskPlanning, "gtm:signal:sig_frozen_buyer");
  const spearheadMeta = extractTaskPipelineMetadata(spearhead.metadata, spearhead.sourceRef);
  const frozenMeta = extractTaskPipelineMetadata(frozen.metadata, frozen.sourceRef);
  assert.equal(spearheadMeta.originSource, "gtm_agent");
  assert.equal(spearheadMeta.focusGateStatus, "allowed");
  assert.equal(spearheadMeta.autoAdvanceEligible, true);
  assert.equal(spearheadMeta.gtmSource?.kind, "signal");
  assert.equal(spearheadMeta.gtmSource?.productSlug, "page-lens");
  assert.match(spearhead.description, /页面语义抓取/);
  assert.match(spearhead.description, /issues\/41/);
  assert.equal(frozen.status, "todo");
  assert.equal(frozenMeta.focusGateStatus, "deferred");
  assert.equal(frozenMeta.gtmSource?.focusTier, "FROZEN_ARCHIVE");
  assert.equal(first.autoAdvancedTaskIds.includes(spearhead.id), true);
  assert.equal(first.autoAdvancedTaskIds.includes(frozen.id), false);
  assert.equal(first.deferredByFocusGateIds.includes(frozen.id), true);
  assert.equal(first.deferredByFocusGateIds.includes(spearhead.id), false);
  const advanced = env.calls.filter((call) => call.item.externalId === "sig_page_lens_buyer");
  assert.equal(advanced.length, 1);
  assert.equal(advanced[0].taskId, spearhead.id);
  assert.equal(advanced[0].item.productSlug, "page-lens");
  assert.equal(advanced[0].item.focusAllowedForAutoAdvance, true);
  assert.ok(advanced[0].item.confidenceScore >= 75);
  assert.equal(
    env.calls.some((call) => call.taskId === frozen.id),
    false,
  );

  const readme = taskByRef(env.taskPlanning, "gtm:readme:page-lens");
  assert.match(readme.description, /62|MISSING_90S_INSTALL_SNIPPET|90 秒/);
  const fix = taskByRef(env.taskPlanning, "gtm:fix:page-lens:SIGNAL_RADAR");
  assert.match(fix.description, /GitHub Issues/);
  const experiment = taskByRef(env.taskPlanning, "gtm:exp:exp_iterate_pl");
  assert.match(experiment.description, /ITERATE/);
  assert.match(experiment.description, /首屏改成买家痛点/);

  const callsAfterFirst = env.calls.length;
  const second = await env.service.pullFromGtmAgent();
  assert.equal(second.ok, true);
  assert.equal(second.reachable, true);
  assert.deepEqual(second.createdTaskIds, []);
  assert.equal(second.dedupedCount, EXPECTED_REFS.length);
  assert.equal(second.skippedDraftsCount, 2);
  assert.equal(env.calls.length, callsAfterFirst);
  assert.deepEqual(refsOf(env.taskPlanning), [...EXPECTED_REFS].sort());
  assert.equal(taskByRef(env.taskPlanning, frozen.sourceRef!).status, "todo");

  env.service.recordCompletionReceipt({
    taskId: frozen.id,
    sourceRef: frozen.sourceRef!,
    productSlug: "shelf-archive",
    commitSha: "abc123def456",
    prUrl: "https://github.com/magele758/shelf-archive/pull/7",
    summary: "归档信号只留回执，不自动推进。",
  });
  env.service.recordCompletionReceipt({
    taskId: spearhead.id,
    sourceRef: spearhead.sourceRef!,
    productSlug: "page-lens",
    commitSha: null,
    prUrl: null,
    summary: "尖刀信号已接手。",
  });
  const listed = receiptRows(env.service.listReceipts());
  assert.equal(listed.length, 2);
  const frozenReceipt = listed.find((row) => receiptField(row, "taskId", "task_id") === frozen.id);
  assert.ok(frozenReceipt);
  assert.equal(receiptField(frozenReceipt, "sourceRef", "source_ref"), frozen.sourceRef);
  assert.equal(receiptField(frozenReceipt, "productSlug", "product_slug"), "shelf-archive");
  assert.equal(receiptField(frozenReceipt, "commitSha", "commit_sha"), "abc123def456");
  assert.equal(receiptField(frozenReceipt, "prUrl", "pr_url"), "https://github.com/magele758/shelf-archive/pull/7");
  assert.match(String(receiptField(frozenReceipt, "summary", "summary")), /归档信号/);
  assert.equal(receiptRows(env.service.listReceipts(1)).length, 1);

  const reopened = new GtmDiscoveryService({
    db: env.db,
    taskPlanning: env.taskPlanning,
    gtmAgentUrl: GTM_URL,
    isAutopilotEnabled: () => false,
  });
  const persisted = receiptRows(reopened.listReceipts());
  assert.equal(persisted.length, 2);
  assert.ok(persisted.some((row) => receiptField(row, "taskId", "task_id") === frozen.id));
});

test("offline gtm-agent and non-2xx responses stay reachable:false", async (t) => {
  const refused = harness({ fail: "refused" });
  const down = harness({ fail: "http" });
  t.after(() => {
    refused.db.close();
    down.db.close();
  });

  const refusedResult = await refused.service.pullFromGtmAgent();
  assert.equal(refusedResult.ok, false);
  assert.equal(refusedResult.reachable, false);
  assert.deepEqual(refusedResult.createdTaskIds, []);
  assert.equal(refused.calls.length, 0);
  assert.equal(refsOf(refused.taskPlanning).length, 0);
  assert.equal(reachableFlag(refused.service.getStatus()), false);

  const downResult = await down.service.pullFromGtmAgent();
  assert.equal(downResult.ok, false);
  assert.equal(downResult.reachable, false);
  assert.deepEqual(downResult.createdTaskIds, []);
  assert.equal(reachableFlag(down.service.getStatus()), false);
});

test("autopilot off and sub-75 confidence do not auto-advance the spearhead", async (t) => {
  const summary = portfolioSummary();
  summary.signals = summary.signals.filter((item) => item.id === "sig_page_lens_buyer");
  summary.drafts = [];
  const disabled = harness({ summary, autopilot: false });
  const lowSummary = portfolioSummary();
  lowSummary.signals = lowSummary.signals
    .filter((item) => item.id === "sig_page_lens_buyer")
    .map((item) => ({ ...item, id: "sig_page_lens_low", intentScore: 74 }));
  lowSummary.drafts = [];
  const low = harness({ summary: lowSummary, autopilot: true });
  t.after(() => {
    disabled.db.close();
    low.db.close();
  });

  const disabledResult = await disabled.service.pullFromGtmAgent();
  assert.ok(disabledResult.createdTaskIds.length > 0);
  assert.equal(disabledResult.skippedDraftsCount, 0);
  assert.ok(refsOf(disabled.taskPlanning).includes("gtm:signal:sig_page_lens_buyer"));
  assert.equal(refsOf(disabled.taskPlanning).includes("gtm:signal:sig_frozen_buyer"), false);
  assert.deepEqual(disabledResult.autoAdvancedTaskIds, []);
  assert.equal(disabled.calls.length, 0);
  const lowResult = await low.service.pullFromGtmAgent();
  const lowTask = taskByRef(low.taskPlanning, "gtm:signal:sig_page_lens_low");
  assert.equal(lowResult.autoAdvancedTaskIds.includes(lowTask.id), false);
  assert.equal(low.calls.some((call) => call.taskId === lowTask.id), false);
  assert.equal(extractTaskPipelineMetadata(lowTask.metadata, lowTask.sourceRef).focusGateStatus, "allowed");
});

test("discovery routes require a user, and ingest accepts bearer push plus wrapped summary", async (t) => {
  const env = harness();
  t.after(() => env.db.close());
  const app = new Hono();
  installErrors(app);
  registerGtmDiscoveryRoutes(app, env.service, requireUser, SUBMIT_TOKEN);

  assert.equal((await app.request("/api/opc/discovery/gtm/status")).status, 401);
  assert.equal((await app.request("/api/opc/discovery/gtm/sync", { method: "POST" })).status, 401);
  assert.equal((await app.request("/api/opc/discovery/gtm/receipts")).status, 401);

  const status = await app.request("/api/opc/discovery/gtm/status", {
    headers: { "x-opc-user": "founder" },
  });
  assert.equal(status.status, 200);
  assert.equal(reachableFlag(await status.json()), false);

  const synced = await app.request("/api/opc/discovery/gtm/sync", {
    method: "POST",
    headers: { "x-opc-user": "founder", "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(synced.status, 200);
  const syncedBody = readSync(await synced.json());
  assert.equal(syncedBody.reachable, true);
  assert.equal(syncedBody.source, "pull");
  assert.equal(syncedBody.createdTaskIds.length, EXPECTED_REFS.length);
  assert.equal(env.urls.at(-1), `${GTM_URL}/api/v1/summary`);

  const pushed = await app.request("/api/opc/discovery/ingest", {
    method: "POST",
    headers: {
      authorization: `Bearer ${SUBMIT_TOKEN}`,
      "content-type": "application/json",
      "x-opc-source": "gtm-agent",
    },
    body: JSON.stringify(env.summary),
  });
  assert.ok(pushed.status === 200 || pushed.status === 201, `ingest status ${pushed.status}`);
  const pushedBody = readSync(await pushed.json());
  assert.equal(pushedBody.ok, true);
  assert.equal(pushedBody.source, "push");
  assert.deepEqual(pushedBody.createdTaskIds, []);
  assert.equal(pushedBody.dedupedCount, EXPECTED_REFS.length);
  assert.equal(pushedBody.skippedDraftsCount, 2);

  const fresh = harness();
  t.after(() => fresh.db.close());
  const ingestApp = new Hono();
  installErrors(ingestApp);
  registerGtmDiscoveryRoutes(ingestApp, fresh.service, requireUser, SUBMIT_TOKEN);
  const created = await ingestApp.request("/api/opc/discovery/ingest", {
    method: "POST",
    headers: {
      authorization: `Bearer ${SUBMIT_TOKEN}`,
      "content-type": "application/json",
      "x-opc-source": "gtm-agent",
    },
    body: JSON.stringify({ summary: fresh.summary }),
  });
  assert.ok(created.status === 200 || created.status === 201, `ingest status ${created.status}`);
  const createdBody = readSync(await created.json());
  assert.equal(createdBody.source, "push");
  assert.equal(createdBody.createdTaskIds.length, EXPECTED_REFS.length);
  assert.equal(createdBody.skippedDraftsCount, 2);
  assert.deepEqual(refsOf(fresh.taskPlanning), [...EXPECTED_REFS].sort());

  const founder = taskByRef(env.taskPlanning, "gtm:signal:sig_page_lens_buyer");
  env.service.recordCompletionReceipt({
    taskId: founder.id,
    sourceRef: founder.sourceRef!,
    productSlug: "page-lens",
    summary: "路由回执可读。",
  });
  const receipts = await app.request("/api/opc/discovery/gtm/receipts", {
    headers: { "x-opc-user": "founder" },
  });
  assert.equal(receipts.status, 200);
  const rows = receiptRows(await receipts.json());
  assert.ok(rows.some((row) => receiptField(row, "taskId", "task_id") === founder.id));
  assert.equal(reachableFlag(env.service.getStatus()), true);
});

test("默认 gtmAgentUrl 指向 Ubuntu1，OPC_GTM_AGENT_URL 可覆盖，显式 deps 优先", async (t) => {
  const previous = process.env.OPC_GTM_AGENT_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.OPC_GTM_AGENT_URL;
    else process.env.OPC_GTM_AGENT_URL = previous;
  });
  delete process.env.OPC_GTM_AGENT_URL;

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const taskPlanning = new TaskPlanningStore(db);
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response(JSON.stringify({ error: "offline" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  };

  const ubuntu1 = "http://100.108.223.41:52334";
  const service = new GtmDiscoveryService({ db, taskPlanning, fetchFn });
  const pulled = await service.pullFromGtmAgent({ autoAdvance: false });
  assert.equal(pulled.gtmAgentUrl, ubuntu1);
  assert.equal(service.getStatus().gtmAgentUrl, ubuntu1);
  assert.equal(urls[0], `${ubuntu1}/api/v1/summary`);

  process.env.OPC_GTM_AGENT_URL = "http://100.64.0.9:52334/";
  const override = new GtmDiscoveryService({ db, taskPlanning, fetchFn });
  const again = await override.pullFromGtmAgent({ autoAdvance: false });
  assert.equal(again.gtmAgentUrl, "http://100.64.0.9:52334");
  assert.equal(override.getStatus().gtmAgentUrl, "http://100.64.0.9:52334");
  assert.equal(urls.at(-1), "http://100.64.0.9:52334/api/v1/summary");

  const explicit = new GtmDiscoveryService({
    db,
    taskPlanning,
    fetchFn,
    gtmAgentUrl: "http://127.0.0.1:52334",
  });
  assert.equal(explicit.getStatus().gtmAgentUrl, "http://127.0.0.1:52334");
});
