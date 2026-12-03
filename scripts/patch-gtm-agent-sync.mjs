#!/usr/bin/env node
// @opc/gtm-agent now runs on Ubuntu1 at http://100.108.223.41:52334.
// This patch still rewrites the in-repo OPC OS fallback from :4173 to
// http://127.0.0.1:52328 for same-host development. From Ubuntu1 that
// loopback address is not the Mac OPC OS. Set OPC_OS_URL on the Ubuntu1
// gtm-agent.service unit to the Mac Tailscale origin (port 52328).
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const GTM_AGENT_SERVER = "/Users/penglei/developer/self-test-grounding/agent-matrix/gtm-agent/src/server.ts";

const PORT_OLD = `    process.env.OPC_OS_URL ??\n    "http://127.0.0.1:4173"`;
const PORT_NEW = `    process.env.OPC_OS_URL ??\n    "http://127.0.0.1:52328"`;

const POST_JSON_OLD = `async function postJsonIfLive(
  endpoint: string,
  payload: unknown,
): Promise<"DELIVERED" | "OFFLINE_SKIPPED"> {
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    });
    return resp.ok ? "DELIVERED" : "OFFLINE_SKIPPED";
  } catch {
    return "OFFLINE_SKIPPED";
  }
}`;

const POST_JSON_NEW = `async function postJsonIfLive(
  endpoint: string,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): Promise<"DELIVERED" | "OFFLINE_SKIPPED"> {
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(extraHeaders ?? {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    });
    return resp.ok ? "DELIVERED" : "OFFLINE_SKIPPED";
  } catch {
    return "OFFLINE_SKIPPED";
  }
}`;

const POST_JSON_MARKER = "extraHeaders?: Record<string, string>";

const DISPATCH_OLD = `  if (!dryRun) {
    const [s1, s2, s3] = await Promise.all([
      postJsonIfLive(tasksEndpoint, { tasks: zoomTasks, growthEvents }),
      postJsonIfLive(repurposeEndpoint, {
        repurpose: repurposePayloads,
        cosePublishBundle: coseBundles,
      }),
      postJsonIfLive(importTracesEndpoint, {
        service: "opc-gtm-agent",
        columns: TRACE_COLUMNS,
        rows: traces,
      }),
    ]);
    opcOsStatus = s1;
    gtmKitStatus = s2;
    dataAnalysisStatus = s3;
  }`;

const DISPATCH_NEW = [
  "  if (!dryRun) {",
  "    const summary = await store.getPortfolioSummary();",
  "    const discoveryHeaders: Record<string, string> = {",
  '      "X-OPC-Source": "gtm-agent",',
  "    };",
  "    const submitToken = process.env.WORKFLOW_SUBMIT_TOKEN?.trim();",
  "    if (submitToken) {",
  "      discoveryHeaders.Authorization = `Bearer ${submitToken}`;",
  "    }",
  "    const [s1, s2, s3] = await Promise.all([",
  "      postJsonIfLive(tasksEndpoint, { tasks: zoomTasks, growthEvents }),",
  "      postJsonIfLive(repurposeEndpoint, {",
  "        repurpose: repurposePayloads,",
  "        cosePublishBundle: coseBundles,",
  "      }),",
  "      postJsonIfLive(importTracesEndpoint, {",
  '        service: "opc-gtm-agent",',
  "        columns: TRACE_COLUMNS,",
  "        rows: traces,",
  "      }),",
  "      postJsonIfLive(`${opcOsBase}/api/opc/discovery/ingest`, summary, discoveryHeaders),",
  "    ]);",
  "    opcOsStatus = s1;",
  "    gtmKitStatus = s2;",
  "    dataAnalysisStatus = s3;",
  "  }",
].join("\n");

const INGEST_MARKER = "/api/opc/discovery/ingest";

function count(haystack, needle) {
  if (!needle) return 0;
  let found = 0;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    found += 1;
    from = at + needle.length;
  }
  return found;
}

function replaceOnce(source, oldText, newText, label) {
  const oldCount = count(source, oldText);
  if (oldCount === 1) {
    return { source: source.replace(oldText, newText), note: `${label}: update`, changed: true };
  }
  if (oldCount === 0 && count(source, newText) === 1) {
    return { source, note: `${label}: already applied`, changed: false };
  }
  return {
    source,
    note: `${label}: anchor mismatch (old=${oldCount}, new=${count(source, newText)})`,
    changed: false,
    error: true,
  };
}

export function planGtmAgentSyncPatch(source) {
  const notes = [];
  let next = source;

  const port = replaceOnce(next, PORT_OLD, PORT_NEW, "port-default");
  notes.push(port.note);
  if (port.error) return { ok: false, changed: false, next: source, notes };
  next = port.source;

  const poster = replaceOnce(next, POST_JSON_OLD, POST_JSON_NEW, "postJsonIfLive");
  if (poster.error && count(next, POST_JSON_MARKER) === 1 && count(next, POST_JSON_OLD) === 0) {
    notes.push("postJsonIfLive: already applied");
  } else {
    notes.push(poster.note);
    if (poster.error) return { ok: false, changed: false, next: source, notes };
    next = poster.source;
  }

  const dispatch = replaceOnce(next, DISPATCH_OLD, DISPATCH_NEW, "discovery-ingest");
  if (dispatch.error && count(next, INGEST_MARKER) === 1 && count(next, DISPATCH_OLD) === 0) {
    notes.push("discovery-ingest: already applied");
  } else {
    notes.push(dispatch.note);
    if (dispatch.error) return { ok: false, changed: false, next: source, notes };
    next = dispatch.source;
  }

  if (count(next, INGEST_MARKER) !== 1 || count(next, POST_JSON_MARKER) !== 1 || count(next, PORT_NEW) !== 1) {
    notes.push("result: patched markers missing");
    return { ok: false, changed: false, next: source, notes };
  }
  if (next.includes("http://127.0.0.1:4173")) {
    notes.push("result: 4173 default still present");
    return { ok: false, changed: false, next: source, notes };
  }
  return { ok: true, changed: next !== source, next, notes };
}

function printPlan(plan, mode) {
  console.log(`patch-gtm-agent-sync: ${mode}`);
  console.log(`  target: ${GTM_AGENT_SERVER}`);
  for (const note of plan.notes) console.log(`  ${note}`);
  console.log(`  write: ${mode === "apply" && plan.ok && plan.changed ? "updated" : "skipped"}`);
}

function main(argv) {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length !== 1 || (args[0] !== "--dry-run" && args[0] !== "--apply")) {
    console.error("usage: node scripts/patch-gtm-agent-sync.mjs --dry-run|--apply");
    process.exit(2);
  }
  const mode = args[0] === "--apply" ? "apply" : "dry-run";
  const source = readFileSync(GTM_AGENT_SERVER, "utf8");
  const plan = planGtmAgentSyncPatch(source);
  printPlan(plan, mode);
  if (!plan.ok) process.exit(1);
  if (mode === "apply" && plan.changed) writeFileSync(GTM_AGENT_SERVER, plan.next);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
