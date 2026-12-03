import { z } from "zod";

/* ============================================================================
 * Queue & Machine-Load Auto-Feeder Contracts (OPC OS)
 * Periodically scans Todo backlog + machine CPU/memory load + dispatch queue
 * occupancy to safely insert eligible tasks into the execution queue.
 * ============================================================================ */

export const FEEDER_SCHEDULE_MODES = ["night_window", "all_day"] as const;
export type FeederScheduleMode = (typeof FEEDER_SCHEDULE_MODES)[number];

export const FEEDER_OPT_IN_MODES = ["all_ready", "verified_only", "explicit_only"] as const;
export type FeederOptInMode = (typeof FEEDER_OPT_IN_MODES)[number];

export const QUEUE_SKIP_REASONS = [
  "disabled",
  "outside_window",
  "tick_in_flight",
  "stopped",
  "budget_exhausted",
  "not_todo",
  "snoozed",
  "epic_or_parent",
  "noise_title",
  "opt_out",
  "not_opted_in",
  "not_verified",
  "design_required",
  "dependency_blocked",
  "repo_unresolved",
  "repo_busy",
  "already_dispatched",
  "machine_not_allowed",
  "machine_offline",
  "load_unknown",
  "cpu_overloaded",
  "memory_pressured",
  "queue_full",
  "dispatch_error",
] as const;
export type QueueSkipReason = (typeof QUEUE_SKIP_REASONS)[number];

export interface QueueLoadFeederConfig {
  enabled: boolean;
  scheduleMode: FeederScheduleMode;
  timeZone: string;
  windowStart: string; // HH:mm, inclusive (e.g. "22:00")
  windowEnd: string;   // HH:mm, exclusive (e.g. "08:00")
  optInMode: FeederOptInMode;
  intervalSec: number; // 10..3600
  maxEnqueuePerTick: number; // 1..16
  maxQueuedPerMachine: number; // 1..32
  maxCpuLoadRatio: number; // load1 / ncpu ceiling, e.g. 0.75
  minMemoryFreeRatio: number; // headroom / totalmem floor, e.g. 0.10
  minMemoryHeadroomMb: number; // absolute MB floor, e.g. 1536
  defaultIsolation: "worktree" | "auto";
  allowedMachines: string[]; // e.g. ["local"]
  updatedAt: string;
}

export const DEFAULT_QUEUE_LOAD_FEEDER_CONFIG: QueueLoadFeederConfig = {
  enabled: false,
  scheduleMode: "night_window",
  timeZone: "Asia/Shanghai",
  windowStart: "22:00",
  windowEnd: "08:00",
  optInMode: "verified_only",
  intervalSec: 60,
  maxEnqueuePerTick: 2,
  maxQueuedPerMachine: 2,
  maxCpuLoadRatio: 0.75,
  minMemoryFreeRatio: 0.10,
  minMemoryHeadroomMb: 1536,
  defaultIsolation: "worktree",
  allowedMachines: ["local"],
  updatedAt: "",
};

export const QueueLoadFeederPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    scheduleMode: z.enum(FEEDER_SCHEDULE_MODES).optional(),
    timeZone: z.string().trim().min(1).max(80).optional(),
    windowStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    windowEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    optInMode: z.enum(FEEDER_OPT_IN_MODES).optional(),
    intervalSec: z.number().int().min(10).max(3600).optional(),
    maxEnqueuePerTick: z.number().int().min(1).max(16).optional(),
    maxQueuedPerMachine: z.number().int().min(1).max(32).optional(),
    maxCpuLoadRatio: z.number().min(0.1).max(2.0).optional(),
    minMemoryFreeRatio: z.number().min(0.02).max(0.8).optional(),
    minMemoryHeadroomMb: z.number().int().min(256).max(65536).optional(),
    defaultIsolation: z.enum(["worktree", "auto"]).optional(),
    allowedMachines: z.array(z.string().trim().min(1).max(80)).min(1).max(32).optional(),
  })
  .strict();

export type QueueLoadFeederPatch = z.infer<typeof QueueLoadFeederPatchSchema>;

export type MachineMemoryBasis =
  | "darwin_pressure"
  | "darwin_vm_stat"
  | "linux_memavailable"
  | "os_freemem"
  | "fleet_telemetry"
  | "unknown";

export interface MachineLoadSnapshot {
  machine: string;
  platform: "darwin" | "linux" | "win32" | "unknown";
  online: boolean;
  source: "local_os" | "fleet_node";
  observedAt: string;
  load1: number | null;
  ncpu: number | null;
  cpuLoadRatio: number | null;
  memTotalMb: number | null;
  memFreeRawMb: number | null;
  memHeadroomMb: number | null;
  memHeadroomRatio: number | null;
  memoryBasis: MachineMemoryBasis;
  memoryPressure: "normal" | "elevated" | "unknown";
  machineLimit: number;
  activeCount: number;
  queuedCount: number;
  availableConcurrencySlots: number;
  availableQueueSlots: number;
  loadAdmissible: boolean;
  availableInsertSlots: number;
  blockReasons: QueueSkipReason[];
}

export interface FeederCandidateItem {
  taskId: string;
  title: string;
  project: string;
  priority: number;
  createdAt: string;
  repoKey: string;
  repoPath: string;
  targetMachine: string;
  verifyCommand: string | null;
  autoQueue: boolean | null;
}

export interface FeederQueuedReceipt {
  taskId: string;
  title: string;
  machine: string;
  repoPath: string;
  queued: boolean;
  dispatchStatus: string;
  at: string;
}

export interface FeederSkippedItem {
  taskId: string | null;
  title?: string;
  reason: QueueSkipReason;
  detail?: string;
}

export interface QueueLoadFeederTickResult {
  tickId: string;
  trigger: "scheduled" | "manual";
  dryRun: boolean;
  inScheduleWindow: boolean;
  startedAt: string;
  finishedAt: string;
  scannedCount: number;
  eligibleCount: number;
  machines: MachineLoadSnapshot[];
  proposed: FeederCandidateItem[];
  enqueued: FeederQueuedReceipt[];
  skipped: FeederSkippedItem[];
}

export interface QueueLoadFeederStatusView {
  config: QueueLoadFeederConfig;
  inScheduleWindow: boolean;
  machines: MachineLoadSnapshot[];
  eligiblePreview: FeederCandidateItem[];
  lastTick: QueueLoadFeederTickResult | null;
}
