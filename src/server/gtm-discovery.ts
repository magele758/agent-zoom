import { createHash, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Hono } from "hono";
import type {
  FormationMode,
  GtmDiscoveryItem,
  GtmDiscoverySyncResult,
  TaskComplexity,
  TaskRiskTier,
} from "../execution-pipeline-types.ts";
import { ApiError } from "./logic.ts";
import type { TaskPlanningStore } from "./task-planning.ts";

export type { GtmDiscoveryItem };

const DEFAULT_GTM_AGENT_URL = "http://100.108.223.41:52334";
const PULL_TIMEOUT_MS = 4_000;
const SOURCE_REF_MAX = 300;
const SYNC_STATE_ID = "latest";
const TOKEN = /^[A-Za-z0-9._-]+$/;
const OWNER_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DISCOVERY_KINDS = new Set(["signal", "diagnostic_fix", "readme_audit", "geo_audit", "experiment"]);
const DRAFT_KINDS = new Set(["draft", "outreach", "outreach_draft", "social", "social_draft"]);
const COMPLEXITIES = new Set<TaskComplexity>(["simple", "medium", "complex"]);
const RISK_TIERS = new Set<TaskRiskTier>(["trivial", "low", "medium", "high"]);
const FORMATIONS = new Set<FormationMode>(["auto", "solo", "decompose", "race", "relay", "pair", "audit"]);
const GEO_FLAG_KEYS = [
  "hasClearSuitableBoundaries",
  "hasClearNonSuitableBoundaries",
  "hasExactInstallCommand",
  "readmeFirstParagraphAligned",
] as const;

export interface GtmDiscoveryDeps {
  db: DatabaseSync;
  taskPlanning: TaskPlanningStore;
  gtmAgentUrl?: string;
  fetchFn?: typeof fetch;
  isAutopilotEnabled?: () => boolean;
  onAutoAdvanceTask?: (taskId: string, item: GtmDiscoveryItem) => Promise<void>;
}

export interface FocusGateDecision {
  allowed: boolean;
  focusTier: string | null;
  reason: string;
}

export interface ExtractedGtmItem extends GtmDiscoveryItem {
  sourceRef: string;
  project: string;
}

export interface GtmExtractionResult {
  items: ExtractedGtmItem[];
  skippedDraftsCount: number;
  warnings: string[];
}

export interface GtmCompletionReceiptInput {
  taskId: string;
  sourceRef: string;
  productSlug?: string;
  commitSha?: string | null;
  prUrl?: string | null;
  summary?: string | null;
}

export interface GtmCompletionReceipt {
  id: string;
  taskId: string;
  sourceRef: string;
  productSlug: string;
  commitSha: string | null;
  prUrl: string | null;
  summary: string | null;
  createdAt: string;
}

export interface GtmDiscoveryStatus {
  gtmAgentUrl: string;
  lastSyncedAt: string | null;
  reachable: boolean | null;
  lastResult: GtmDiscoverySyncResult | null;
  receiptCount: number;
}

interface ProductRef {
  slug: string;
  name: string;
  repoUrl: string | null;
  project: string;
}

interface ReceiptRow {
  id: string;
  task_id: string;
  source_ref: string;
  product_slug: string;
  commit_sha: string | null;
  pr_url: string | null;
  summary: string | null;
  created_at: string;
}

interface SyncStateRow {
  last_synced_at: string | null;
  last_reachable: number | string | null;
  last_result_json: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error
      ? error.cause.message
      : typeof error.cause === "string"
        ? error.cause
        : "";
    return cause ? `${error.message} (${cause})` : error.message;
  }
  return String(error);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashBuffer(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function clip(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  if (max <= 1) return trimmed.slice(0, max);
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function priorityFromScore(score: number): number {
  if (score >= 90) return 9;
  if (score >= 80) return 8;
  if (score >= 72) return 7;
  if (score >= 50) return 6;
  return 5;
}

function pickEnum<T extends string>(value: unknown, allowed: Set<T>, fallback: T): T {
  const picked = text(value);
  return allowed.has(picked as T) ? picked as T : fallback;
}

function boundSourceRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.length <= SOURCE_REF_MAX) return trimmed;
  return `${trimmed.slice(0, 279)}:${digest(trimmed).slice(0, 20)}`;
}

function anonId(seed: string): string {
  return `anon-${digest(seed).slice(0, 16)}`;
}

function joinLines(parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join("\n");
}

function show(value: unknown): string {
  const numeric = numberOrNull(value);
  if (numeric !== null) return String(numeric);
  const written = text(value);
  return written || "n/a";
}

function parseGithubRepo(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const ssh = /^(?:ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s:]+)\/([^/\s]+?)(?:\.git)?$/i.exec(value);
  if (ssh?.[1] && ssh[2] && TOKEN.test(ssh[1]) && TOKEN.test(ssh[2])) return `${ssh[1]}/${ssh[2]}`;
  const web = /github\.com[/:]([^/\s]+)\/([^/\s?#]+)/i.exec(value);
  if (web?.[1] && web[2]) {
    const repo = web[2].replace(/\.git$/i, "");
    if (TOKEN.test(web[1]) && TOKEN.test(repo)) return `${web[1]}/${repo}`;
  }
  if (OWNER_REPO.test(value)) return value;
  return null;
}

function fallbackProject(productSlug: string): { project: string; repoUrl: string | null } {
  const slug = productSlug.trim();
  if (OWNER_REPO.test(slug)) return { project: slug, repoUrl: `https://github.com/${slug}` };
  if (slug && TOKEN.test(slug)) {
    return { project: `magele758/${slug}`, repoUrl: `https://github.com/magele758/${slug}` };
  }
  if (slug) return { project: slug.slice(0, 120), repoUrl: null };
  return { project: "", repoUrl: null };
}

function canonicalRepo(repoUrl: string | null, productSlug: string): { project: string; repoUrl: string | null } {
  const parsed = repoUrl ? parseGithubRepo(repoUrl) : null;
  if (parsed) return { project: parsed.slice(0, 120), repoUrl: repoUrl?.trim() || `https://github.com/${parsed}` };
  const fallback = fallbackProject(productSlug);
  if (repoUrl?.trim()) return { project: fallback.project, repoUrl: repoUrl.trim() };
  return fallback;
}

function rememberProduct(
  map: Map<string, ProductRef>,
  slugRaw: unknown,
  nameRaw: unknown,
  repoRaw: unknown,
): void {
  const slug = text(slugRaw);
  if (!slug) return;
  const name = text(nameRaw);
  const repoUrl = text(repoRaw) || null;
  const current = map.get(slug);
  if (!current) {
    const canon = canonicalRepo(repoUrl, slug);
    map.set(slug, { slug, name: name || slug, repoUrl: repoUrl || canon.repoUrl, project: canon.project });
    return;
  }
  if (name && current.name === current.slug) current.name = name;
  if (!repoUrl) return;
  const fallback = fallbackProject(slug).repoUrl;
  if (!current.repoUrl || current.repoUrl === fallback) {
    const canon = canonicalRepo(repoUrl, slug);
    current.repoUrl = repoUrl;
    if (canon.project) current.project = canon.project;
  }
}

function buildProductLookup(matrix: Record<string, unknown> | null, focusGate: unknown): Map<string, ProductRef> {
  const map = new Map<string, ProductRef>();
  if (matrix) {
    for (const product of asArray(matrix.products)) {
      if (!isRecord(product)) continue;
      rememberProduct(map, product.slug ?? product.productSlug, product.name ?? product.productName, product.repoUrl);
    }
    for (const diagnostic of asArray(matrix.diagnostics)) {
      if (!isRecord(diagnostic)) continue;
      rememberProduct(map, diagnostic.productSlug ?? diagnostic.slug, diagnostic.productName ?? diagnostic.name, diagnostic.repoUrl);
    }
  }
  if (isRecord(focusGate)) {
    for (const item of asArray(focusGate.items)) {
      if (!isRecord(item)) continue;
      rememberProduct(map, item.slug ?? item.productSlug, item.name ?? item.productName, item.repoUrl);
    }
  }
  return map;
}

function locateProduct(
  lookup: Map<string, ProductRef>,
  slug: string,
  name: string,
  explicitUrl: string | null,
): { productName: string; repoUrl: string | null; project: string } {
  const known = lookup.get(slug);
  const url = explicitUrl || known?.repoUrl || null;
  const canon = canonicalRepo(url, slug);
  return {
    productName: name || known?.name || slug,
    repoUrl: explicitUrl || known?.repoUrl || canon.repoUrl,
    project: (canon.project || known?.project || "").slice(0, 120),
  };
}

export function evaluateFocusGate(productSlug: string, focusGate?: unknown): FocusGateDecision {
  if (!isRecord(focusGate)) return { allowed: true, focusTier: null, reason: "focus gate absent" };
  const slug = productSlug.trim();
  const active = text(focusGate.activePrimarySpearhead);
  const unlocked = focusGate.secondarySpearheadUnlocked === true;
  const matched = asArray(focusGate.items).find((item): item is Record<string, unknown> =>
    isRecord(item) && text(item.slug ?? item.productSlug) === slug && slug !== "");
  const tier = matched ? text(matched.focusTier) || null : null;
  const pricingTrack = matched ? text(matched.pricingTrack) : "";
  const sniping = matched?.snipingPermittedNow === true;
  if (tier === "PRIMARY_SPEARHEAD") return { allowed: true, focusTier: tier, reason: "PRIMARY_SPEARHEAD" };
  if (tier === "FREE_WEDGE_FEEDER") return { allowed: true, focusTier: tier, reason: "FREE_WEDGE_FEEDER" };
  if (slug && active && slug === active) {
    return { allowed: true, focusTier: tier, reason: "active primary spearhead" };
  }
  if (sniping) return { allowed: true, focusTier: tier, reason: "sniping permitted now" };
  if (tier === "SECONDARY_SPEARHEAD") {
    return unlocked
      ? { allowed: true, focusTier: tier, reason: "SECONDARY_SPEARHEAD unlocked" }
      : { allowed: false, focusTier: tier, reason: "deferred: SECONDARY_SPEARHEAD is locked" };
  }
  if (tier === "WAVE2_CROSS_SELL" || tier === "FROZEN_ARCHIVE") {
    return { allowed: false, focusTier: tier, reason: `deferred: ${tier}` };
  }
  if (tier === "INFRA_TRUST_ONLY" || tier === "TRUST_INFRA_BACKBONE" || pricingTrack === "INFRA_TRUST_ONLY") {
    const label = tier === "INFRA_TRUST_ONLY" || tier === "TRUST_INFRA_BACKBONE" ? tier : pricingTrack;
    return { allowed: false, focusTier: tier, reason: `deferred: ${label}` };
  }
  if (!matched) return { allowed: false, focusTier: null, reason: "deferred: product not in focus gate" };
  return { allowed: false, focusTier: tier, reason: tier ? `deferred: ${tier}` : "deferred: product not in focus gate" };
}

function readFocusGate(matrix: Record<string, unknown> | null): unknown {
  if (!matrix) return undefined;
  if (isRecord(matrix.v2) && Object.hasOwn(matrix.v2, "focusGate")) return matrix.v2.focusGate;
  if (Object.hasOwn(matrix, "focusGate")) return matrix.focusGate;
  return undefined;
}

function looksLikeMatrix(value: Record<string, unknown>): boolean {
  return ["signals", "diagnostics", "experiments", "drafts", "products", "v2", "readmeAudits", "geoAudits", "focusGate"]
    .some((key) => Object.hasOwn(value, key));
}

function hasStructuredDemand(matrix: Record<string, unknown>): boolean {
  const v2 = isRecord(matrix.v2) ? matrix.v2 : null;
  return asArray(matrix.signals).length > 0
    || asArray(matrix.diagnostics).length > 0
    || asArray(matrix.experiments).length > 0
    || asArray(matrix.readmeAudits).length > 0
    || asArray(matrix.geoAudits).length > 0
    || (v2 !== null && (asArray(v2.readmeAudits).length > 0 || asArray(v2.geoAudits).length > 0));
}

function resolveMatrix(payload: unknown): Record<string, unknown> | null {
  if (Array.isArray(payload)) return null;
  if (!isRecord(payload)) return null;
  if (looksLikeMatrix(payload)) return payload;
  if (isRecord(payload.summary) && looksLikeMatrix(payload.summary)) return payload.summary;
  return null;
}

function auditConfidence(score: number | null, fallback: number): number {
  if (score === null) return fallback;
  return Math.round(clamp(100 - score, 55, 95));
}

function makeItem(
  draft: Omit<ExtractedGtmItem, "focusTier" | "focusAllowedForAutoAdvance" | "focusReason">,
  gate: unknown,
): ExtractedGtmItem {
  const decision = evaluateFocusGate(draft.productSlug, gate);
  return {
    ...draft,
    title: clip(draft.title, 300) || "GTM discovery",
    description: clip(draft.description, 10_000),
    sourceRef: boundSourceRef(draft.sourceRef),
    priority: clampInt(draft.priority, 1, 10),
    confidenceScore: Number.isFinite(draft.confidenceScore) ? draft.confidenceScore : 0,
    repoUrl: draft.repoUrl ?? null,
    sourceUrl: draft.sourceUrl ?? null,
    focusTier: decision.focusTier,
    focusAllowedForAutoAdvance: decision.allowed,
    focusReason: decision.reason,
  };
}

function isSignalLike(raw: Record<string, unknown>): boolean {
  return "intentScore" in raw || "intentTier" in raw || "extractedPainPoint" in raw || "speakerRole" in raw;
}

function signalQualifies(raw: Record<string, unknown>): boolean {
  const role = text(raw.speakerRole);
  if (role === "VENDOR_PITCH" || role === "BUILDER_BRAG") return false;
  if (text(raw.intentTier) === "HOT_SNIPER") return true;
  const score = numberOrNull(raw.intentScore);
  return score !== null && score >= 72;
}

function buildSignal(
  raw: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem | null {
  if (!signalQualifies(raw)) return null;
  const slug = text(raw.matchedProductSlug ?? raw.productSlug);
  const score = numberOrNull(raw.intentScore);
  const hot = text(raw.intentTier) === "HOT_SNIPER";
  const confidence = score ?? (hot ? 80 : 70);
  const high = score !== null && score >= 85;
  let externalId = text(raw.id ?? raw.externalId);
  if (!externalId) {
    externalId = anonId(JSON.stringify({
      pain: text(raw.extractedPainPoint),
      url: text(raw.sourceUrl),
      slug,
      title: text(raw.title),
    }));
    warnings.push("signal missing id; assigned stable anon id");
  }
  const located = locateProduct(lookup, slug, text(raw.matchedProductName ?? raw.productName), text(raw.repoUrl) || null);
  const pain = text(raw.extractedPainPoint) || "n/a";
  const headline = text(raw.title) || pain;
  return makeItem({
    kind: "signal",
    externalId,
    productSlug: slug,
    productName: located.productName,
    repoUrl: located.repoUrl,
    project: located.project,
    title: `GTM signal: ${located.productName}: ${headline}`,
    description: joinLines([
      headline ? `Signal: ${headline}` : "",
      located.productName ? `Product: ${located.productName}` : "",
      `Pain: "${pain}"`,
      `Channel: ${text(raw.sourceChannel ?? raw.channel) || "n/a"}`,
      `Source: ${text(raw.sourceUrl) || "n/a"}`,
      `Competitor: ${text(raw.competitorSlug) || "n/a"}`,
      `Wedge: ${text(raw.recommendedWedgeSlug) || "n/a"}`,
      `Intent score: ${score ?? confidence}`,
    ]),
    verifyCommand: text(raw.verifyCommand),
    priority: priorityFromScore(confidence),
    confidenceScore: confidence,
    complexity: high ? "complex" : "medium",
    riskTier: high ? "medium" : "low",
    recommendedFormation: high ? "decompose" : "solo",
    sourceUrl: text(raw.sourceUrl) || null,
    sourceRef: `gtm:signal:${externalId}`,
  }, gate);
}

function buildDiagnosticFixes(
  raw: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem[] {
  if (text(raw.gapDiagnosis) === "STRONG_PULL") return [];
  const slug = text(raw.productSlug ?? raw.slug);
  if (!slug) {
    warnings.push("diagnostic missing productSlug");
    return [];
  }
  const gap = text(raw.gapDiagnosis) || "UNSPECIFIED";
  const bottleneck = text(raw.primaryBottleneck ?? raw.bottleneckExplanation);
  const located = locateProduct(lookup, slug, text(raw.productName ?? raw.name), text(raw.repoUrl) || null);
  const confidence = gap === "CHASM_BLOCKED" ? 85 : gap === "FRAGILE_BRIDGE" ? 72 : 70;
  const complexity: TaskComplexity = gap === "CHASM_BLOCKED" ? "medium" : "simple";
  const riskTier: TaskRiskTier = gap === "CHASM_BLOCKED" ? "medium" : "low";
  const items: ExtractedGtmItem[] = [];
  for (const fix of asArray(raw.prescribedFixes)) {
    if (!isRecord(fix)) {
      warnings.push(`diagnostic fix missing layer for ${slug}`);
      continue;
    }
    const layer = text(fix.layer);
    if (!layer) {
      warnings.push(`diagnostic fix missing layer for ${slug}`);
      continue;
    }
    const action = text(fix.action) || "n/a";
    items.push(makeItem({
      kind: "diagnostic_fix",
      externalId: layer,
      productSlug: slug,
      productName: located.productName,
      repoUrl: located.repoUrl,
      project: located.project,
      title: `GTM fix ${layer}: ${located.productName}`,
      description: joinLines([
        `Gap: ${gap}`,
        `Bottleneck: ${bottleneck || "n/a"}`,
        `Layer: ${layer}`,
        `Action: ${action}`,
        `OSS module: ${text(fix.ossModuleUsed) || "n/a"}`,
        `Expected lift: ${show(fix.expectedLift)}`,
      ]),
      verifyCommand: text(fix.verifyCommand ?? raw.verifyCommand),
      priority: priorityFromScore(confidence),
      confidenceScore: confidence,
      complexity,
      riskTier,
      recommendedFormation: "solo",
      sourceUrl: text(raw.sourceUrl) || null,
      sourceRef: `gtm:fix:${slug}:${layer}`,
    }, gate));
  }
  return items;
}

function failedChecksOf(raw: Record<string, unknown>): string[] {
  const explicit = asArray(raw.failedChecks).map(show).filter((entry) => entry !== "n/a");
  const fromChecks = asArray(raw.checks).flatMap((check) => {
    if (!isRecord(check) || check.passed !== false) return [];
    const label = text(check.label ?? check.code) || "failed check";
    const fix = text(check.fixPrescription);
    return [fix ? `${label}: ${fix}` : label];
  });
  const missing = asArray(raw.missingBlocks).map((block) => text(block) || show(block)).filter((entry) => entry !== "n/a");
  return [...explicit, ...fromChecks, ...missing].slice(0, 12);
}

function buildReadmeAudit(
  raw: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem | null {
  const score = numberOrNull(raw.overallScore ?? raw.score);
  const failed = failedChecksOf(raw);
  if (!((score !== null && score < 80) || failed.length > 0)) return null;
  const slug = text(raw.productSlug ?? raw.repoSlug ?? raw.slug);
  if (!slug) {
    warnings.push("readme audit missing productSlug");
    return null;
  }
  const located = locateProduct(lookup, slug, text(raw.productName ?? raw.name), text(raw.repoUrl) || null);
  const confidence = auditConfidence(score, 78);
  return makeItem({
    kind: "readme_audit",
    externalId: slug,
    productSlug: slug,
    productName: located.productName,
    repoUrl: located.repoUrl,
    project: located.project,
    title: `GTM README audit: ${located.productName}`,
    description: joinLines([
      `README score: ${score ?? "n/a"}`,
      text(raw.verdict) ? `Verdict: ${text(raw.verdict)}` : "",
      failed.length ? `Gaps:\n- ${failed.join("\n- ")}` : "",
    ]),
    verifyCommand: text(raw.verifyCommand),
    priority: priorityFromScore(confidence),
    confidenceScore: confidence,
    complexity: "simple",
    riskTier: "low",
    recommendedFormation: "solo",
    sourceUrl: text(raw.sourceUrl) || null,
    sourceRef: `gtm:readme:${slug}`,
  }, gate);
}

function geoNotes(raw: Record<string, unknown>, score: number | null): string[] {
  const recommendations = asArray(raw.recommendations).map((entry) => {
    if (typeof entry === "string") return entry.trim();
    if (!isRecord(entry)) return "";
    return text(entry.text ?? entry.action ?? entry.recommendation ?? entry.label);
  }).filter(Boolean);
  if ((score !== null && score < 75) || recommendations.length > 0) return recommendations.slice(0, 12);
  if (score !== null) return [];
  const flags: string[] = [];
  if (raw.llmsTxtGenerated === "" || raw.llmsTxtGenerated === false) flags.push("llms.txt missing");
  for (const key of GEO_FLAG_KEYS) {
    if (raw[key] === false) flags.push(key);
  }
  return flags;
}

function buildGeoAudit(
  raw: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem | null {
  const score = numberOrNull(raw.score ?? raw.geoScore);
  const notes = geoNotes(raw, score);
  const below = score !== null && score < 75;
  if (!below && notes.length === 0) return null;
  const slug = text(raw.productSlug ?? raw.slug ?? raw.repoSlug);
  if (!slug) {
    warnings.push("geo audit missing productSlug");
    return null;
  }
  const located = locateProduct(lookup, slug, text(raw.productName ?? raw.name), text(raw.repoUrl) || null);
  const confidence = auditConfidence(score, 78);
  return makeItem({
    kind: "geo_audit",
    externalId: slug,
    productSlug: slug,
    productName: located.productName,
    repoUrl: located.repoUrl,
    project: located.project,
    title: `GTM GEO audit: ${located.productName}`,
    description: joinLines([
      `GEO score: ${score ?? "n/a"}`,
      notes.length ? `Recommendations:\n- ${notes.join("\n- ")}` : "",
    ]),
    verifyCommand: text(raw.verifyCommand),
    priority: priorityFromScore(confidence),
    confidenceScore: confidence,
    complexity: "simple",
    riskTier: "low",
    recommendedFormation: "solo",
    sourceUrl: text(raw.sourceUrl) || null,
    sourceRef: `gtm:geo:${slug}`,
  }, gate);
}

function buildExperiment(
  raw: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem | null {
  const verdict = text(raw.verdict);
  if (verdict !== "ITERATE" && verdict !== "SCALE") return null;
  const slug = text(raw.productSlug ?? raw.slug);
  let externalId = text(raw.id ?? raw.externalId);
  if (!externalId) {
    externalId = anonId(JSON.stringify({
      slug,
      hypothesis: text(raw.hypothesis),
      verdict,
      channel: text(raw.channel),
    }));
    warnings.push("experiment missing id; assigned stable anon id");
  }
  const located = locateProduct(lookup, slug, text(raw.productName ?? raw.name), text(raw.repoUrl) || null);
  const confidence = numberOrNull(raw.confidenceScore) ?? (verdict === "SCALE" ? 80 : 70);
  return makeItem({
    kind: "experiment",
    externalId,
    productSlug: slug,
    productName: located.productName,
    repoUrl: located.repoUrl,
    project: located.project,
    title: `GTM experiment ${verdict}: ${located.productName}`,
    description: joinLines([
      `Hypothesis: ${text(raw.hypothesis) || "n/a"}`,
      `Verdict: ${verdict}`,
      `Rationale: ${text(raw.decisionRationale) || "n/a"}`,
      `Next action: ${text(raw.nextAction) || "n/a"}`,
      `CTR: ${show(raw.ctrPct)}`,
      `Activate to paid: ${show(raw.activateToPaidPct)}`,
      `Median TTFV seconds: ${show(raw.medianTtfvSeconds)}`,
    ]),
    verifyCommand: text(raw.verifyCommand),
    priority: priorityFromScore(confidence),
    confidenceScore: confidence,
    complexity: "medium",
    riskTier: verdict === "SCALE" ? "medium" : "low",
    recommendedFormation: "solo",
    sourceUrl: text(raw.sourceUrl) || null,
    sourceRef: `gtm:exp:${externalId}`,
  }, gate);
}

function readAudits(matrix: Record<string, unknown>, key: "readmeAudits" | "geoAudits"): unknown[] {
  const v2 = isRecord(matrix.v2) ? matrix.v2 : null;
  const primary = v2 && Array.isArray(v2[key]) ? v2[key] : [];
  const secondary = Array.isArray(matrix[key]) ? matrix[key] : [];
  if (primary.length === 0) return secondary;
  if (secondary.length === 0) return primary;
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const row of [...primary, ...secondary]) {
    const slug = isRecord(row) ? text(row.productSlug ?? row.repoSlug ?? row.slug) : "";
    const id = slug || digest(JSON.stringify(row));
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(row);
  }
  return merged;
}

function collectMatrixItems(
  matrix: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem[] {
  const items: ExtractedGtmItem[] = [];
  for (const signal of asArray(matrix.signals)) {
    if (!isRecord(signal)) continue;
    const built = buildSignal(signal, lookup, gate, warnings);
    if (built) items.push(built);
  }
  for (const diagnostic of asArray(matrix.diagnostics)) {
    if (!isRecord(diagnostic)) continue;
    items.push(...buildDiagnosticFixes(diagnostic, lookup, gate, warnings));
  }
  for (const audit of readAudits(matrix, "readmeAudits")) {
    if (!isRecord(audit)) continue;
    const built = buildReadmeAudit(audit, lookup, gate, warnings);
    if (built) items.push(built);
  }
  for (const audit of readAudits(matrix, "geoAudits")) {
    if (!isRecord(audit)) continue;
    const built = buildGeoAudit(audit, lookup, gate, warnings);
    if (built) items.push(built);
  }
  for (const experiment of asArray(matrix.experiments)) {
    if (!isRecord(experiment)) continue;
    const built = buildExperiment(experiment, lookup, gate, warnings);
    if (built) items.push(built);
  }
  return items;
}

function coerceLooseItem(
  raw: Record<string, unknown>,
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem[] {
  const kind = text(raw.kind);
  if (DRAFT_KINDS.has(kind)) return [];
  if (isSignalLike(raw) && (!kind || kind === "signal")) {
    const built = buildSignal(raw, lookup, gate, warnings);
    return built ? [built] : [];
  }
  if ((!kind || kind === "diagnostic_fix") && (Array.isArray(raw.prescribedFixes) || "gapDiagnosis" in raw)) {
    return buildDiagnosticFixes(raw, lookup, gate, warnings);
  }
  if ((!kind || kind === "readme_audit") && ("overallScore" in raw || "checks" in raw || "missingBlocks" in raw || "failedChecks" in raw || "repoSlug" in raw)) {
    const built = buildReadmeAudit(raw, lookup, gate, warnings);
    return built ? [built] : [];
  }
  if ((!kind || kind === "geo_audit") && ("geoScore" in raw || "recommendations" in raw || "llmsTxtGenerated" in raw)) {
    const built = buildGeoAudit(raw, lookup, gate, warnings);
    return built ? [built] : [];
  }
  if ((!kind || kind === "experiment") && ("verdict" in raw || "hypothesis" in raw) && kind !== "diagnostic_fix") {
    if ("verdict" in raw && text(raw.verdict) !== "ITERATE" && text(raw.verdict) !== "SCALE") return [];
    const built = buildExperiment({ ...raw, verdict: text(raw.verdict) || "ITERATE" }, lookup, gate, warnings);
    return built ? [built] : [];
  }
  if (!DISCOVERY_KINDS.has(kind)) {
    warnings.push(`unrecognized discovery item kind: ${kind || "(missing)"}`);
    return [];
  }
  const discoveryKind = kind as ExtractedGtmItem["kind"];
  const slug = text(raw.productSlug ?? raw.repoSlug ?? raw.slug);
  let externalId = text(raw.externalId ?? raw.id);
  if (!externalId) {
    externalId = slug || anonId(JSON.stringify(raw));
    warnings.push(`${discoveryKind} item missing externalId; assigned stable id`);
  }
  const located = locateProduct(lookup, slug, text(raw.productName ?? raw.name), text(raw.repoUrl) || null);
  const audit = discoveryKind === "readme_audit" || discoveryKind === "geo_audit";
  const confidence = numberOrNull(raw.confidenceScore) ?? 70;
  const sourceRef = text(raw.sourceRef) || (
    discoveryKind === "signal" ? `gtm:signal:${externalId}`
      : discoveryKind === "diagnostic_fix" ? `gtm:fix:${slug}:${externalId}`
        : discoveryKind === "readme_audit" ? `gtm:readme:${slug}`
          : discoveryKind === "geo_audit" ? `gtm:geo:${slug}`
            : `gtm:exp:${externalId}`
  );
  return [makeItem({
    kind: discoveryKind,
    externalId,
    productSlug: slug,
    productName: located.productName,
    repoUrl: located.repoUrl,
    project: located.project,
    title: text(raw.title) || `GTM ${discoveryKind}: ${located.productName || externalId}`,
    description: text(raw.description) || text(raw.title) || discoveryKind,
    verifyCommand: text(raw.verifyCommand),
    priority: numberOrNull(raw.priority) ?? priorityFromScore(confidence),
    confidenceScore: confidence,
    complexity: audit ? "simple" : pickEnum(raw.complexity, COMPLEXITIES, "medium"),
    riskTier: audit ? "low" : pickEnum(raw.riskTier, RISK_TIERS, "low"),
    recommendedFormation: audit ? "solo" : pickEnum(raw.recommendedFormation ?? raw.formation, FORMATIONS, "solo"),
    sourceUrl: text(raw.sourceUrl) || null,
    sourceRef,
  }, gate)];
}

function countItemDrafts(items: unknown[]): number {
  return items.filter((item) => isRecord(item) && DRAFT_KINDS.has(text(item.kind))).length;
}

function collectLooseItems(
  items: unknown[],
  lookup: Map<string, ProductRef>,
  gate: unknown,
  warnings: string[],
): ExtractedGtmItem[] {
  const built: ExtractedGtmItem[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      if (!DRAFT_KINDS.has(text(item))) warnings.push("skipped non-object discovery item");
      continue;
    }
    built.push(...coerceLooseItem(item, lookup, gate, warnings));
  }
  return built;
}

export function extractActionableGtmItems(summary: unknown): GtmExtractionResult {
  try {
    if (summary === null || typeof summary !== "object") {
      return { items: [], skippedDraftsCount: 0, warnings: ["payload is not an object"] };
    }
    const warnings: string[] = [];
    if (Array.isArray(summary)) {
      const items = collectLooseItems(summary, new Map(), undefined, warnings);
      return { items, skippedDraftsCount: countItemDrafts(summary), warnings };
    }
    const matrix = resolveMatrix(summary);
    const gate = readFocusGate(matrix);
    const lookup = buildProductLookup(matrix, gate);
    const matrixDrafts = matrix ? asArray(matrix.drafts).length : 0;
    const loose = isRecord(summary) && Array.isArray(summary.items)
      ? summary.items
      : null;
    const useLoose = loose !== null && !(matrix && hasStructuredDemand(matrix));
    const items = [
      ...(matrix && (hasStructuredDemand(matrix) || !useLoose) ? collectMatrixItems(matrix, lookup, gate, warnings) : []),
      ...(useLoose ? collectLooseItems(loose, lookup, gate, warnings) : []),
    ];
    const skippedDraftsCount = matrixDrafts > 0 ? matrixDrafts : loose ? countItemDrafts(loose) : 0;
    return { items, skippedDraftsCount, warnings };
  } catch (error) {
    return { items: [], skippedDraftsCount: 0, warnings: [`extraction failed: ${messageOf(error)}`] };
  }
}

function blankResult(
  source: "pull" | "push",
  gtmAgentUrl: string,
  reachable: boolean,
  ok: boolean,
  warnings: string[],
): GtmDiscoverySyncResult {
  return {
    ok,
    source,
    gtmAgentUrl,
    reachable,
    scannedCount: 0,
    createdTaskIds: [],
    dedupedCount: 0,
    skippedDraftsCount: 0,
    autoAdvancedTaskIds: [],
    deferredByFocusGateIds: [],
    warnings,
    syncedAt: new Date().toISOString(),
  };
}

export class GtmDiscoveryService {
  constructor(private readonly deps: GtmDiscoveryDeps) {
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS opc_gtm_completion_receipts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        product_slug TEXT NOT NULL,
        commit_sha TEXT,
        pr_url TEXT,
        summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS opc_gtm_sync_state (
        id TEXT PRIMARY KEY,
        last_synced_at TEXT,
        last_reachable INTEGER,
        last_result_json TEXT
      );
    `);
  }

  private agentUrl(): string {
    const configured = this.deps.gtmAgentUrl?.trim();
    const raw = configured || process.env.OPC_GTM_AGENT_URL?.trim() || DEFAULT_GTM_AGENT_URL;
    return raw.replace(/\/+$/, "") || DEFAULT_GTM_AGENT_URL;
  }

  private remember(result: GtmDiscoverySyncResult): GtmDiscoverySyncResult {
    try {
      this.deps.db.prepare(`INSERT INTO opc_gtm_sync_state (id, last_synced_at, last_reachable, last_result_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          last_synced_at = excluded.last_synced_at,
          last_reachable = excluded.last_reachable,
          last_result_json = excluded.last_result_json`).run(
        SYNC_STATE_ID,
        result.syncedAt,
        result.reachable ? 1 : 0,
        JSON.stringify(result),
      );
    } catch (error) {
      result.warnings.push(`failed to persist sync state: ${messageOf(error)}`);
    }
    return result;
  }

  async pullFromGtmAgent(opts?: { autoAdvance?: boolean }): Promise<GtmDiscoverySyncResult> {
    const url = this.agentUrl();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PULL_TIMEOUT_MS);
    const fetchFn = this.deps.fetchFn ?? globalThis.fetch.bind(globalThis);
    try {
      const response = await fetchFn(`${url}/api/v1/summary`, {
        method: "GET",
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        return this.remember(blankResult("pull", url, false, false, [`gtm-agent responded HTTP ${response.status}`]));
      }
      try {
        return await this.ingestSnapshot(await response.json(), "pull", opts);
      } catch (error) {
        return this.remember(blankResult("pull", url, true, false, [`gtm-agent returned invalid JSON: ${messageOf(error)}`]));
      }
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      const warning = timedOut ? "gtm-agent request timed out" : `gtm-agent unreachable: ${messageOf(error)}`;
      return this.remember(blankResult("pull", url, false, false, [warning]));
    } finally {
      clearTimeout(timer);
    }
  }

  async ingestSnapshot(
    payload: unknown,
    source: "pull" | "push",
    opts?: { autoAdvance?: boolean },
  ): Promise<GtmDiscoverySyncResult> {
    const extracted = extractActionableGtmItems(payload);
    const parsedOk = payload !== null && typeof payload === "object";
    const result = blankResult(source, this.agentUrl(), true, parsedOk, [...extracted.warnings]);
    result.scannedCount = extracted.items.length;
    result.skippedDraftsCount = extracted.skippedDraftsCount;
    if (!parsedOk) return this.remember(result);

    let seen: Set<string>;
    try {
      seen = new Set(this.deps.taskPlanning.listTasks()
        .map((task) => (task.sourceRef ?? "").trim())
        .filter(Boolean));
    } catch (error) {
      result.ok = false;
      result.warnings.push(`failed to list existing tasks: ${messageOf(error)}`);
      return this.remember(result);
    }

    let autopilot = false;
    if ((opts?.autoAdvance ?? true) && this.deps.isAutopilotEnabled) {
      try {
        autopilot = Boolean(this.deps.isAutopilotEnabled());
      } catch (error) {
        result.warnings.push(`autopilot check failed: ${messageOf(error)}`);
      }
    }

    for (const item of extracted.items) {
      const sourceRef = item.sourceRef.trim();
      if (!sourceRef || seen.has(sourceRef)) {
        result.dedupedCount += 1;
        continue;
      }
      seen.add(sourceRef);
      try {
        const task = this.deps.taskPlanning.createTask(this.toTaskInput(item));
        result.createdTaskIds.push(task.id);
        if (!item.focusAllowedForAutoAdvance) {
          result.deferredByFocusGateIds.push(task.id);
          continue;
        }
        if (!(opts?.autoAdvance ?? true) || !autopilot || item.confidenceScore < 75) continue;
        const advance = this.deps.onAutoAdvanceTask;
        if (!advance) continue;
        try {
          await advance(task.id, item);
          result.autoAdvancedTaskIds.push(task.id);
        } catch (error) {
          result.warnings.push(`auto-advance failed for ${task.id}: ${messageOf(error)}`);
        }
      } catch (error) {
        result.warnings.push(`createTask failed for ${sourceRef}: ${messageOf(error)}`);
      }
    }
    return this.remember(result);
  }

  private toTaskInput(item: ExtractedGtmItem): Record<string, unknown> {
    const tags = ["gtm", item.kind];
    if (item.productSlug && item.productSlug.length <= 60) tags.push(item.productSlug);
    const input: Record<string, unknown> = {
      title: clip(item.title, 300) || "GTM discovery",
      description: clip(item.description, 10_000),
      status: "todo",
      priority: clampInt(item.priority, 1, 10),
      tags,
      sourceRef: item.sourceRef,
      metadata: {
        pipeline: {
          originSource: "gtm_agent",
          complexity: item.complexity,
          riskTier: item.riskTier,
          formation: item.recommendedFormation,
          targetHost: "auto",
          autoAdvanceEligible: item.focusAllowedForAutoAdvance && item.confidenceScore >= 75,
          focusGateStatus: item.focusAllowedForAutoAdvance ? "allowed" : "deferred",
          focusGateReason: item.focusReason ?? null,
          gtmSource: {
            kind: item.kind,
            externalId: item.externalId,
            productSlug: item.productSlug,
            score: item.confidenceScore,
            sourceUrl: item.sourceUrl ?? null,
            focusTier: item.focusTier ?? null,
          },
        },
      },
    };
    const project = item.project.trim().slice(0, 120);
    if (project) input.project = project;
    const verify = item.verifyCommand?.trim();
    if (verify) input.verifyCommand = verify.slice(0, 2_000);
    return input;
  }

  recordCompletionReceipt(input: GtmCompletionReceiptInput): GtmCompletionReceipt {
    const taskId = input.taskId.trim();
    const sourceRef = input.sourceRef.trim();
    if (!taskId || !sourceRef) {
      throw new ApiError(400, "gtm_receipt_input", "taskId 和 sourceRef 不能为空");
    }
    const commitSha = text(input.commitSha) || null;
    const prUrl = text(input.prUrl) || null;
    const summary = text(input.summary) || null;
    const productSlug = text(input.productSlug);
    const id = digest([taskId, sourceRef, commitSha ?? "", prUrl ?? ""].join("\0"));
    this.deps.db.prepare(`INSERT INTO opc_gtm_completion_receipts
      (id, task_id, source_ref, product_slug, commit_sha, pr_url, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`).run(
      id,
      taskId,
      sourceRef,
      productSlug,
      commitSha,
      prUrl,
      summary,
      new Date().toISOString(),
    );
    const row = this.deps.db.prepare(`SELECT id, task_id, source_ref, product_slug, commit_sha, pr_url, summary, created_at
      FROM opc_gtm_completion_receipts WHERE id = ?`).get(id) as ReceiptRow | undefined;
    if (!row) throw new ApiError(500, "gtm_receipt_write", "完成回执写入后未能读回");
    return mapReceipt(row);
  }

  getStatus(): GtmDiscoveryStatus {
    const state = this.deps.db.prepare(`SELECT last_synced_at, last_reachable, last_result_json
      FROM opc_gtm_sync_state WHERE id = ?`).get(SYNC_STATE_ID) as SyncStateRow | undefined;
    const count = this.deps.db.prepare("SELECT COUNT(*) AS n FROM opc_gtm_completion_receipts").get() as
      | { n?: number | bigint | string }
      | undefined;
    let lastResult: GtmDiscoverySyncResult | null = null;
    if (state && typeof state.last_result_json === "string" && state.last_result_json) {
      try {
        const parsed = JSON.parse(state.last_result_json) as unknown;
        lastResult = isRecord(parsed) ? parsed as unknown as GtmDiscoverySyncResult : null;
      } catch {
        lastResult = null;
      }
    }
    return {
      gtmAgentUrl: this.agentUrl(),
      lastSyncedAt: state?.last_synced_at ?? null,
      reachable: state == null || state.last_reachable == null ? false : Number(state.last_reachable) === 1,
      lastResult,
      receiptCount: Number(count?.n ?? 0),
    };
  }

  listReceipts(limit = 30): GtmCompletionReceipt[] {
    const size = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 30;
    const rows = this.deps.db.prepare(`SELECT id, task_id, source_ref, product_slug, commit_sha, pr_url, summary, created_at
      FROM opc_gtm_completion_receipts ORDER BY created_at DESC LIMIT ?`).all(size) as unknown as ReceiptRow[];
    return rows.map(mapReceipt);
  }
}

function mapReceipt(row: ReceiptRow): GtmCompletionReceipt {
  return {
    id: row.id,
    taskId: row.task_id,
    sourceRef: row.source_ref,
    productSlug: row.product_slug,
    commitSha: row.commit_sha,
    prUrl: row.pr_url,
    summary: row.summary,
    createdAt: row.created_at,
  };
}

function tokensEqual(supplied: string, expected: string): boolean {
  if (!expected || !supplied) return false;
  return timingSafeEqual(hashBuffer(supplied), hashBuffer(expected));
}

function isLoopback(c: Context): boolean {
  try {
    let address = (getConnInfo(c).remote.address ?? "").trim().toLowerCase();
    if (address.startsWith("::ffff:")) address = address.slice("::ffff:".length);
    return address === "127.0.0.1" || address === "::1";
  } catch {
    return false;
  }
}

function authorizeIngest(c: Context, requireUser: (c: Context) => unknown, submitToken?: string): void {
  try {
    if (requireUser(c)) return;
  } catch {
    // Cookie auth missed. Bearer and loopback gates still apply.
  }
  const authorization = c.req.header("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim() ?? "";
  if (submitToken && tokensEqual(bearer, submitToken)) return;
  // X-OPC-Source: gtm-agent marks the local pusher. A bad Authorization still rejects.
  if (!authorization.trim() && isLoopback(c)) return;
  throw new ApiError(401, "gtm_discovery_auth", "GTM 发现接入未授权");
}

export function registerGtmDiscoveryRoutes(
  app: Hono,
  service: GtmDiscoveryService,
  requireUser: (c: Context) => unknown,
  submitToken?: string,
): void {
  app.get("/api/opc/discovery/gtm/status", (c) => {
    requireUser(c);
    return c.json(service.getStatus());
  });
  app.post("/api/opc/discovery/gtm/sync", async (c) => {
    requireUser(c);
    return c.json(await service.pullFromGtmAgent());
  });
  app.get("/api/opc/discovery/gtm/receipts", (c) => {
    requireUser(c);
    const raw = c.req.query("limit");
    return c.json({ receipts: service.listReceipts(raw === undefined ? 30 : Number(raw)) });
  });
  app.post("/api/opc/discovery/ingest", async (c) => {
    authorizeIngest(c, requireUser, submitToken);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (error) {
      throw new ApiError(400, "gtm_discovery_body", `请求体不是合法 JSON: ${messageOf(error)}`);
    }
    return c.json(await service.ingestSnapshot(body, "push"));
  });
}
