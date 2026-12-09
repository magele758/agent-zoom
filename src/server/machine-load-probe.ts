import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as os from "node:os";
import type { FleetNodeSummary, PipelineConcurrencySnapshot } from "../execution-pipeline-types.ts";
import type { MachineLoadSnapshot, QueueLoadFeederConfig, QueueSkipReason } from "../queue-load-feeder-types.ts";
import { normalizeCanonicalHostAlias } from "./hflow-v3-ledger.ts";

const BYTES_PER_MIB = 1024 ** 2;
const DARWIN_MIN_PRESSURE_FREE_RATIO = 0.35;

type MemorySample = Pick<MachineLoadSnapshot,
  "memTotalMb" | "memFreeRawMb" | "memHeadroomMb" | "memHeadroomRatio" | "memoryBasis" | "memoryPressure"
>;

export type LocalMachineLoadSample = MemorySample & Pick<MachineLoadSnapshot,
  "platform" | "observedAt" | "load1" | "ncpu" | "cpuLoadRatio"
>;

export interface MachineLoadProbeOptions {
  platform?: NodeJS.Platform;
  execFn?: (file: string, args: string[]) => string;
  readFileFn?: (path: string) => string;
  loadavg?: () => readonly number[];
  cpus?: () => readonly unknown[];
  totalmem?: () => number;
  freemem?: () => number;
  now?: () => Date;
}

interface MachineLoadSnapshotsInput {
  config: QueueLoadFeederConfig;
  local: LocalMachineLoadSample;
  fleetNodes: readonly FleetNodeSummary[];
  concurrency: PipelineConcurrencySnapshot;
}

function finiteNonnegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveInteger(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function platformName(value: string | null): MachineLoadSnapshot["platform"] {
  const name = value?.trim().toLowerCase() ?? "";
  if (/^(darwin|macos|mac os)\b/.test(name)) return "darwin";
  if (/^linux\b/.test(name)) return "linux";
  if (/^(win32|windows)\b/.test(name)) return "win32";
  return "unknown";
}

function tryRead(read: () => string): string {
  try {
    return read();
  } catch {
    return "";
  }
}

function readDarwinCommand(file: string, args: string[]): string {
  return execFileSync(`/usr/bin/${file}`, args, {
    encoding: "utf8",
    timeout: 1_000,
    maxBuffer: 128 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, LC_ALL: "C" },
  });
}

function parseDarwinPressureRatio(output: string): number | null {
  const match = /^System-wide memory free percentage:\s*(\d+(?:\.\d+)?)%\s*$/im.exec(output);
  const percent = match ? Number(match[1]) : NaN;
  return percent >= 0 && percent <= 100 ? percent / 100 : null;
}

function parseDarwinVmStat(output: string): { freeMb: number; headroomMb: number } | null {
  const pageSize = positiveInteger(Number(/\bpage size of (\d+) bytes\b/i.exec(output)?.[1]));
  if (pageSize === null) return null;
  const pages = new Map<string, number>();
  for (const [, kind, value] of output.matchAll(/^Pages (free|inactive|speculative):[ \t]*(\d+)\.?[ \t]*$/gim)) {
    pages.set(kind.toLowerCase(), Number(value));
  }
  const free = pages.get("free");
  if (free === undefined) return null;
  const inactive = pages.get("inactive") ?? 0;
  const speculative = pages.get("speculative") ?? 0;
  return {
    freeMb: free * pageSize / BYTES_PER_MIB,
    headroomMb: (free + inactive + speculative) * pageSize / BYTES_PER_MIB,
  };
}

function parseLinuxMemAvailable(output: string): number | null {
  const match = /^MemAvailable:[ \t]*(\d+)[ \t]+kB[ \t]*$/m.exec(output);
  return match ? finiteNonnegative(Number(match[1]) / 1024) : null;
}

function sampleLocalMemory(platform: MachineLoadSnapshot["platform"], options: MachineLoadProbeOptions): MemorySample {
  const total = finiteNonnegative((options.totalmem ?? os.totalmem)());
  const free = finiteNonnegative((options.freemem ?? os.freemem)());
  const memTotalMb = total === null || total === 0 ? null : total / BYTES_PER_MIB;
  let memFreeRawMb = free === null ? null : free / BYTES_PER_MIB;
  let memHeadroomMb = memFreeRawMb;
  let memoryBasis: MachineLoadSnapshot["memoryBasis"] = memHeadroomMb === null ? "unknown" : "os_freemem";
  let memoryPressure: MachineLoadSnapshot["memoryPressure"] = "unknown";

  if (platform === "darwin") {
    const exec = options.execFn ?? readDarwinCommand;
    const pressureRatio = parseDarwinPressureRatio(tryRead(() => exec("memory_pressure", ["-Q"])));
    const vm = parseDarwinVmStat(tryRead(() => exec("vm_stat", [])));
    const pressureHeadroom = pressureRatio === null || memTotalMb === null ? null : pressureRatio * memTotalMb;
    if (pressureRatio !== null) {
      memoryPressure = pressureRatio < DARWIN_MIN_PRESSURE_FREE_RATIO ? "elevated" : "normal";
    }
    if (vm) {
      memFreeRawMb = vm.freeMb;
      memHeadroomMb = vm.headroomMb;
      memoryBasis = "darwin_vm_stat";
    }
    // The pressure reading caps the reclaimable page estimate when the two disagree.
    if (pressureHeadroom !== null && (!vm || pressureHeadroom < vm.headroomMb)) {
      memHeadroomMb = pressureHeadroom;
      memoryBasis = "darwin_pressure";
    }
  } else if (platform === "linux") {
    const read = options.readFileFn ?? ((path) => readFileSync(path, "utf8"));
    const available = parseLinuxMemAvailable(tryRead(() => read("/proc/meminfo")));
    if (available !== null) {
      memHeadroomMb = available;
      memoryBasis = "linux_memavailable";
    }
  }

  const ratio = memHeadroomMb === null || memTotalMb === null ? null : memHeadroomMb / memTotalMb;
  return {
    memTotalMb,
    memFreeRawMb,
    memHeadroomMb,
    memHeadroomRatio: ratio === null || ratio > 1 ? null : ratio,
    memoryBasis,
    memoryPressure,
  };
}

export function probeLocalMachineLoad(options: MachineLoadProbeOptions = {}): LocalMachineLoadSample {
  const platform = platformName(options.platform ?? os.platform());
  const observedAt = (options.now ?? (() => new Date()))().toISOString();
  const load1 = finiteNonnegative((options.loadavg ?? os.loadavg)()[0]);
  const ncpu = positiveInteger((options.cpus ?? os.cpus)().length);
  return {
    platform,
    observedAt,
    load1,
    ncpu,
    cpuLoadRatio: load1 === null || ncpu === null ? null : load1 / ncpu,
    ...sampleLocalMemory(platform, options),
  };
}

function sampleFleetMemoryAndCpu(node: FleetNodeSummary | null | undefined, observedAt: string): LocalMachineLoadSample {
  const load1 = finiteNonnegative(node?.load1);
  const ncpu = positiveInteger(node?.ncpu);
  const headroom = finiteNonnegative(node?.memFreeMb);
  return {
    platform: platformName(node?.os ?? null),
    // The fleet contract has no per-node timestamp. Record when the summary was read.
    observedAt,
    load1,
    ncpu,
    cpuLoadRatio: load1 === null || ncpu === null ? null : load1 / ncpu,
    // Fleet summaries expose free memory only. Apply the absolute floor to remote samples.
    memTotalMb: null,
    memFreeRawMb: headroom,
    memHeadroomMb: headroom,
    memHeadroomRatio: null,
    memoryBasis: headroom === null ? "unknown" : "fleet_telemetry",
    memoryPressure: "unknown",
  };
}

export function buildMachineLoadSnapshots({ config, local, fleetNodes, concurrency }: MachineLoadSnapshotsInput): MachineLoadSnapshot[] {
  const localAliases = new Set(["local", ...fleetNodes.filter((node) => node.isLocal).map((node) => node.hostAlias.trim().toLowerCase())]);
  const machineKey = (alias: string) => {
    const trimmed = alias.trim();
    const canonical = normalizeCanonicalHostAlias(trimmed).toLowerCase();
    if (localAliases.has(trimmed.toLowerCase()) || localAliases.has(canonical) || canonical === "local") return "local";
    return canonical;
  };
  const hflowJobs = new Map<string, number>();
  const rememberHflowJobs = (key: string, jobs: number) => {
    if (!Number.isFinite(jobs) || jobs <= 0) return;
    hflowJobs.set(key, Math.max(hflowJobs.get(key) ?? 0, jobs));
  };
  const allowed = new Set(config.allowedMachines.map(machineKey));
  const names = new Map<string, string>([["local", "local"]]);
  const nodes = new Map<string, FleetNodeSummary | null>();
  for (const node of fleetNodes) {
    const key = machineKey(node.hostAlias);
    rememberHflowJobs(key, node.activeHflowJobs);
    if (!key || key === "local") continue;
    if (!names.has(key)) names.set(key, node.hostAlias.trim());
    nodes.set(key, nodes.has(key) ? null : node);
  }
  for (const alias of [...concurrency.machines.map((row) => row.machine), ...config.allowedMachines]) {
    const key = machineKey(alias);
    if (key && !names.has(key)) names.set(key, alias.trim());
  }
  const limits = new Map(Object.entries(concurrency.settings.perMachineLimits).map(([alias, limit]) => [machineKey(alias), limit]));

  return [...names].map(([key, machine]) => {
    const isLocal = key === "local";
    const node = nodes.get(key);
    const online = isLocal || node?.online === true;
    const sample = isLocal ? local : sampleFleetMemoryAndCpu(node, local.observedAt);
    const occupancy = concurrency.machines.filter((row) => machineKey(row.machine) === key);
    const machineLimit = occupancy.length > 0
      ? Math.min(...occupancy.map((row) => row.limit))
      : limits.get(key) ?? concurrency.settings.defaultMaxConcurrent;
    const activeCount = occupancy.reduce((count, row) => count + row.activeCount, 0);
    const queuedCount = occupancy.reduce((count, row) => count + row.queuedCount, 0);
    const effectiveActive = Math.max(activeCount, hflowJobs.get(key) ?? node?.activeHflowJobs ?? 0);
    const availableConcurrencySlots = Math.max(0, machineLimit - effectiveActive);
    const availableQueueSlots = Math.max(0, config.maxQueuedPerMachine - queuedCount);
    const insertSlots = Math.max(0, Math.min(availableConcurrencySlots - queuedCount, availableQueueSlots));
    const memoryPressured = sample.memoryPressure === "elevated"
      || (sample.memHeadroomMb !== null && sample.memHeadroomMb < config.minMemoryHeadroomMb)
      || (sample.memHeadroomRatio !== null && sample.memHeadroomRatio < config.minMemoryFreeRatio);
    const blockReasons: QueueSkipReason[] = [];
    if (!allowed.has(key)) blockReasons.push("machine_not_allowed");
    if (!online && node !== null) blockReasons.push("machine_offline");
    if (sample.cpuLoadRatio === null || sample.memHeadroomMb === null || (isLocal && sample.memHeadroomRatio === null)) {
      blockReasons.push("load_unknown");
    }
    if (sample.cpuLoadRatio !== null && sample.cpuLoadRatio > config.maxCpuLoadRatio) blockReasons.push("cpu_overloaded");
    if (memoryPressured) blockReasons.push("memory_pressured");
    const loadAdmissible = blockReasons.length === 0;
    if (insertSlots === 0) blockReasons.push("queue_full");
    let memoryPressure = sample.memoryPressure;
    if (memoryPressured) memoryPressure = "elevated";
    else if (isLocal && sample.memHeadroomRatio !== null) memoryPressure = "normal";

    return {
      ...sample,
      machine,
      online,
      source: isLocal ? "local_os" : "fleet_node",
      memoryPressure,
      machineLimit,
      activeCount,
      queuedCount,
      availableConcurrencySlots,
      availableQueueSlots,
      loadAdmissible,
      availableInsertSlots: loadAdmissible ? insertSlots : 0,
      blockReasons,
    };
  });
}
