import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "./server/http.ts";
import { openStore } from "./server/logic.ts";

test("HomeRoom routes reject agent bearer tokens instead of impersonating the local user", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "opc-home-room-security-"));
  const store = openStore(join(root, "opc.db"));
  t.after(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const app = createApp(store);
  const userResponse = await app.app.request("/api/me");
  const cookie = userResponse.headers.get("set-cookie")!.split(";", 1)[0];
  const local = store.localUser();
  const room = store.localRoom();
  const agentId = "security-agent";
  const token = "agt_security_" + randomBytes(12).toString("hex");
  const org = store.db.prepare("SELECT org_id FROM rooms WHERE id=?").get(room) as { org_id: string };
  store.db
    .prepare(
      `INSERT INTO agents(id,org_id,owner_user_id,handle,runtime,token_hash,paused,demo,created_at)
       VALUES (?,?,?,?,?,?,0,0,datetime('now'))`,
    )
    .run(
      agentId,
      org.org_id,
      local.id,
      "security-agent",
      "test",
      createHash("sha256").update(token).digest("hex"),
    );
  store.db
    .prepare(
      `INSERT INTO room_members(room_id,principal_type,principal_id,joined_at)
       VALUES (?, 'agent', ?, datetime('now'))`,
    )
    .run(room, agentId);

  const headers = { authorization: `Bearer ${token}`, cookie };
  const list = await app.app.request("/api/opc/home-rooms", { headers });
  assert.equal(list.status, 401);
  const directory = await app.app.request("/api/opc/home-rooms/directory", { headers });
  assert.equal(directory.status, 401);
  const bind = await app.app.request("/api/opc/home-rooms", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ localRoom: room, remoteRoom: "r1", botId: "b1" }),
  });
  assert.equal(bind.status, 401);
  const references = await app.app.request(
    "/api/opc/home-rooms/references?idea=22222222-3333-4444-8555-666666666666",
    { headers },
  );
  assert.equal(references.status, 401);
  const chatOverview = await app.app.request("/api/opc/home-chat/overview", { headers });
  assert.equal(chatOverview.status, 401);
  const delLink = await app.app.request("/api/opc/home-chat/links?scopeKey=test", {
    method: "DELETE",
    headers,
  });
  assert.equal(delLink.status, 401);
  const notifyPending = await app.app.request("/api/opc/home-chat/notify-pending", {
    method: "POST",
    headers,
  });
  assert.equal(notifyPending.status, 401);
});

test("unlinked Agent Home chat room IDs are rejected before remote access", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "opc-home-chat-security-"));
  const store = openStore(join(root, "opc.db"));
  t.after(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const app = createApp(store);
  const userResponse = await app.app.request("/api/me");
  const cookie = userResponse.headers.get("set-cookie")!.split(";", 1)[0];
  const response = await app.app.request("/api/opc/home-chat/rooms/foreign-room/messages", {
    headers: { cookie },
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "home_chat_room");
});
