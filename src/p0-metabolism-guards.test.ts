import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ApiError } from "./server/logic.ts";
import {
  MetabolismStore,
  recentMonthLabels,
  signHupijiaoParams,
} from "./server/metabolism.ts";
import { ProvidersStore } from "./server/providers.ts";

function setupEnv() {
  const db = new DatabaseSync(":memory:");
  const providers = new ProvidersStore(db);
  return { db, providers };
}

function assertConflict(err: unknown, code: string): boolean {
  assert.ok(err instanceof ApiError);
  assert.equal(err.status, 409);
  assert.equal(err.code, code);
  return true;
}

function logText(logs: Array<{ message: string }>): string {
  return logs.map((entry) => entry.message).join("\n");
}

test("triggerDeployment skips when no deploy command is registered", () => {
  const { db, providers } = setupEnv();
  const store = new MetabolismStore(db, providers);
  const created = store.createDeployment({
    project: "NoCmd",
    targetHost: "local",
    deployCommand: "   ",
    version: "v0",
  });

  const skipped = store.triggerDeployment(created.id);
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.deployedAt, null);
  assert.doesNotMatch(logText(skipped.logs), /Healthy|健康探针/);
});

test("triggerDeployment records failure when the deploy command exits non-zero", () => {
  const { db, providers } = setupEnv();
  const store = new MetabolismStore(db, providers);
  const created = store.createDeployment({
    project: "BadCmd",
    targetHost: "local",
    deployCommand: 'node -e "process.exit(2)"',
    version: "v0",
  });

  const failed = store.triggerDeployment(created.id);
  assert.equal(failed.status, "failed");
  assert.notEqual(failed.status, "deployed");
  assert.equal(failed.deployedAt, null);
  assert.match(logText(failed.logs), /退出码 2/);
  assert.doesNotMatch(logText(failed.logs), /Healthy|健康探针/);
});

test("a second hupijiao payment callback conflicts with 409", () => {
  const { db, providers } = setupEnv();
  const secret = "hupi_guard_secret";
  providers.update({
    services: {
      payment: {
        domestic: {
          enabled: true,
          type: "hupijiao",
          endpoint: "https://api.xunhupay.com",
          appId: "20260001",
          appSecret: secret,
        },
      },
    },
  });
  const store = new MetabolismStore(db, providers);
  const order = store.createPaymentOrder({
    project: "PageLens",
    subject: "Pro",
    amount: 10,
    currency: "CNY",
    channel: "hupijiao",
  });
  const payload: Record<string, string> = {
    trade_order_id: order.outTradeNo,
    open_order_id: "XH-ONCE",
    total_fee: "10.00",
    trade_status: "OD",
    appid: "20260001",
  };
  payload.hash = signHupijiaoParams(payload, secret);

  const first = store.handlePaymentCallback("hupijiao", payload);
  assert.equal(first.success, true);
  assert.equal(first.order?.status, "paid");

  assert.throws(
    () => store.handlePaymentCallback("hupijiao", payload),
    (err: unknown) => assertConflict(err, "payment_callback_conflict"),
  );
  assert.equal(store.listPayments("PageLens")[0]?.transactionId, "XH-ONCE");
});

test("a second stripe payment callback conflicts with 409", () => {
  const { db, providers } = setupEnv();
  const webhookSecret = "whsec_guard";
  providers.update({
    services: {
      payment: {
        global: {
          enabled: true,
          type: "stripe",
          webhookSecret,
        },
      },
    },
  });
  const store = new MetabolismStore(db, providers);
  const order = store.createPaymentOrder({
    project: "AudioBook",
    subject: "Pro",
    amount: 29,
    currency: "USD",
    channel: "stripe",
  });
  const payload = {
    type: "checkout.session.completed",
    out_trade_no: order.outTradeNo,
    data: { object: { id: "cs_test_once", client_reference_id: order.outTradeNo } },
  };
  const rawBody = JSON.stringify(payload);
  const signature = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  const options = { rawBody, headers: { "stripe-signature": `v1=${signature}` } };

  const first = store.handlePaymentCallback("stripe", payload, options);
  assert.equal(first.success, true);
  assert.equal(first.order?.status, "paid");

  assert.throws(
    () => store.handlePaymentCallback("stripe", payload, options),
    (err: unknown) => assertConflict(err, "payment_callback_conflict"),
  );
});

test("a second identical distributeContent call conflicts with 409", async () => {
  const { db, providers } = setupEnv();
  const store = new MetabolismStore(db, providers);
  const payload = {
    title: "同一篇",
    content: "正文一次就够",
    channels: ["x", "telegram"] as const,
    sourceRef: "ref-1",
  };

  const first = await store.distributeContent(payload);
  assert.equal(first.status, "draft_ready");
  assert.equal(store.listDistributions().length, 1);

  await assert.rejects(
    () => store.distributeContent({ ...payload, channels: ["x", "telegram"] }),
    (err: unknown) => assertConflict(err, "distribution_conflict"),
  );
  assert.equal(store.listDistributions().length, 1);
});

test("unknown run cost does not invent spend or trip the kill switch", () => {
  const { db, providers } = setupEnv();
  const currentMonth = recentMonthLabels(6).at(-1);
  assert.ok(currentMonth);
  const store = new MetabolismStore(db, providers, {
    hooks: {
      readRunCostSplit: () => ({
        Ghost: { [currentMonth]: { acceptedUsd: 0, sunkUsd: 0, unknown: true } },
      }),
    },
  });

  const row = store.getCommercialHeatmap(6).projects.find((project) => project.project === "Ghost");
  assert.ok(row);
  assert.equal(row.costLabel, "成本未知");
  assert.equal(row.killSwitchAlert, false);
  assert.equal(row.totalCostUsd, 0);
});

test("accepted and sunk ledger dollars are real cost", () => {
  const { db, providers } = setupEnv();
  const currentMonth = recentMonthLabels(6).at(-1);
  assert.ok(currentMonth);
  const store = new MetabolismStore(db, providers, {
    hooks: {
      readRunCostSplit: () => ({
        LedgerProject: { [currentMonth]: { acceptedUsd: 10, sunkUsd: 4, unknown: false } },
      }),
    },
  });

  const row = store.getCommercialHeatmap(6).projects.find((project) => project.project === "LedgerProject");
  assert.ok(row);
  assert.equal(row.acceptedUsd, 10);
  assert.equal(row.sunkUsd, 4);
  assert.equal(row.totalCostUsd, 14);
  assert.equal(row.consecutiveLossMonths, 1);
  assert.equal(row.killSwitchAlert, false);
  assert.equal(row.costLabel, null);
});
