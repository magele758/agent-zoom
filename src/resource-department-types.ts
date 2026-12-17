export type QuotaReading = {
  reportedRemaining: number | null;
  observedAt: string | null;
  resetsAt: string | null;
};

export type ManualPlanInput = QuotaReading & {
  name: string;
  window: string;
  unit: string;
  capacity: number | null;
  renewsOn: string | null;
  fee: number | null;
  currency: string | null;
  billingCycle: "monthly" | "yearly" | null;
};

export type ManualPlan = ManualPlanInput & { id: string; revision: number };

export type HubDiagnostic = "auth_expired" | "local_server_offline" | "quota_error";

export type HubToolUsage = {
  sessions7d: number;
  calls7d: number;
  tokens7d: number;
  cycleCalls: number | null;
  cycleStartAt: string | null;
  cycleResetAt: string | null;
  monthlyUsd: number | null;
  lastCycleUsedUsd: number | null;
};

export type HubQuotaTool = {
  tool: string;
  name: string;
  plan: string | null;
  applicable: boolean;
  windows: (QuotaReading & { name: string; live: boolean })[];
  balances: (QuotaReading & { name: string; unit: "credits" | "次" })[];
  fromHistory?: boolean;
  diagnostic?: HubDiagnostic;
  usage?: HubToolUsage;
};

export type SubscriptionFee = {
  tool: string;
  plan: string;
  monthlyUsd: number | null;
  paid: boolean;
  checked: string | null;
  since: string | null;
  until: string | null;
};

export type CollectionReceipt = {
  hub: ResourceDepartmentIndex["hub"];
  snapshotUpdated: boolean;
  recentReadings: number;
};

export type ProjectRunCostSplit = {
  project: string;
  acceptedUsd: number;
  sunkUsd: number;
  costLabel: string | null; // "成本未知" or null
};

export type ResourceDepartmentIndex = {
  canCollect: boolean;
  plans: ManualPlan[];
  hub: {
    generatedAt: string | null;
    tools: HubQuotaTool[];
    fees: SubscriptionFee[];
    feesAvailable: boolean;
  };
  projectCosts?: ProjectRunCostSplit[];
};

export function currentReading(reading: QuotaReading, now = Date.now(), fromHub = false) {
  if (reading.resetsAt && Date.parse(reading.resetsAt) <= now) return { remaining: null, state: "reset" } as const;
  if (reading.reportedRemaining === null || !reading.observedAt) return { remaining: null, state: "unknown" } as const;
  const stale = fromHub && now - Date.parse(reading.observedAt) > 3600000;
  return { remaining: reading.reportedRemaining, state: stale ? "stale" : "observed" } as const;
}
