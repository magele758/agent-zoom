import type {
  EvolutionConflictFinding,
  EvolutionDiffCheckResult,
  EvolutionLedgerEntry,
  EvolutionLedgerSummary,
  ModelValidationRecord,
} from "../src/evolution-ledger-types.ts";

export declare const DEFAULT_LEDGER_RELATIVE_PATH: string;
export declare const MAX_MODEL_VALIDATIONS: number;
export declare const TARGET_KINDS: readonly string[];
export declare const ENTRY_STATUSES: readonly string[];
export declare const VALIDATION_STATUSES: readonly string[];
export declare const USAGE: string;

export declare function isValidIsoTimestamp(raw: string): boolean;
export declare function nextMonotonicTimestamp(prevUpdatedAt: string, candidateNow: string): string;
export declare function compareTimestamps(a: string, b: string): number;
export declare function normalizeHarnessPath(raw: string): string;
export declare function isGovernedHarnessPath(rawPath: string, options?: { includeTests?: boolean }): boolean;
export declare function pathsOverlap(a: string, b: string): boolean;
export declare function validateEntry(
  raw: unknown,
  options?: { requireTimestamps?: boolean; requireId?: boolean },
): EvolutionLedgerEntry;
export declare function parseLedgerJsonl(raw: string): EvolutionLedgerEntry[];
export declare function serializeLedgerJsonl(entries: readonly EvolutionLedgerEntry[]): string;
export declare function loadLedgerFile(filePath: string): EvolutionLedgerEntry[];
export declare function fileContentHash(filePath: string): string | null;
export declare function readLedgerSnapshot(filePath: string): {
  exists: boolean;
  hash: string | null;
  rawBytes: Buffer | null;
  entries: EvolutionLedgerEntry[];
};
export declare function writeTempLedgerFile(filePath: string, entries: readonly EvolutionLedgerEntry[]): string;
export declare function saveLedgerFile(filePath: string, entries: readonly EvolutionLedgerEntry[]): void;
export declare function withLedgerFileLock<T>(filePath: string, fn: () => T): T;
export declare function buildSupersedesClosure(
  byId: Map<string, EvolutionLedgerEntry>,
): Map<string, Set<string>>;
export declare function latestValidationByModel(
  entry: Pick<EvolutionLedgerEntry, "modelValidations">,
): Map<string, ModelValidationRecord>;
export declare function hasLatestValidationFailure(
  entry: Pick<EvolutionLedgerEntry, "modelValidations">,
): boolean;
export declare function analyzeConflicts(
  entries: readonly EvolutionLedgerEntry[],
  options?: { targetModel?: string; path?: string },
): EvolutionConflictFinding[];
export declare function checkDiffCoverage(
  changedPaths: readonly string[],
  entries: readonly EvolutionLedgerEntry[],
  options?: { requiredEntryIds?: readonly string[]; includeTests?: boolean },
): EvolutionDiffCheckResult;
export declare function summarizeLedger(
  entries: readonly EvolutionLedgerEntry[],
  conflicts: readonly EvolutionConflictFinding[],
): EvolutionLedgerSummary;
export declare function sameCorePayload(
  existing: EvolutionLedgerEntry,
  next: EvolutionLedgerEntry,
  options?: { explicitVerifiedAt?: boolean; includeCreatedAt?: boolean } | boolean,
): boolean;
export declare function runCli(
  argv: string[],
  io?: { cwd?: string; stdout?: (text: string) => void; stderr?: (text: string) => void },
): number;
