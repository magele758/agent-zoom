import { z } from "zod";
import type { DirectHerdrDispatchRecord, HerdrWorkspacePresence } from "../execution-pipeline-types.ts";
import type { DirectExecFn } from "./herdr-direct-dispatch.ts";
import { extractChildWorkersFromHcJson } from "./hflow-v3-ledger.ts";

const desktopSchema = z.object({
  spaces: z.array(z.object({
    id: z.string(), name: z.string().nullish(),
    tabs: z.array(z.object({ id: z.string(), terminals: z.array(z.object({ terminal: z.string().nullish() })) })),
  })),
});
const coreTerminalSchema = z.object({
  address: z.string(),
  state: z.string(),
  name: z.string().optional(),
  parent: z.string().nullish(),
  argv: z.array(z.string()).optional(),
  status: z.union([z.string(), z.object({ state: z.string().optional() }).passthrough()]).nullish(),
  labels: z.record(z.string(), z.unknown()).nullish(),
}).passthrough();
const coreSchema = z.object({
  terminals: z.array(coreTerminalSchema),
  machines: z.array(z.object({ name: z.string(), status: z.string().optional(), state: z.string().optional() })).optional(),
});

function extractRawStatus(status: unknown): string | null {
  if (typeof status === "string") {
    const trimmed = status.trim();
    return trimmed || null;
  }
  if (status && typeof status === "object" && typeof (status as Record<string, unknown>).state === "string") {
    const trimmed = String((status as Record<string, unknown>).state).trim();
    return trimmed || null;
  }
  return null;
}

export type WorkspaceLookup = (taskId: string, dispatch: DirectHerdrDispatchRecord) => HerdrWorkspacePresence;

export async function readHerdrWorkspaces(exec: DirectExecFn, app: string, hc: string, env: NodeJS.ProcessEnv): Promise<WorkspaceLookup> {
  const options = { timeout: 2200, maxBuffer: 4 * 1024 * 1024, env };
  const [layout, core] = await Promise.all([
    exec(app, ["ls"], options).then(({ stdout }) => desktopSchema.parse(JSON.parse(stdout))).catch(() => null),
    exec(hc, ["ls", "--json"], options).then(({ stdout }) => coreSchema.parse(JSON.parse(stdout))).catch(() => null),
  ]);
  const checkedAt = new Date().toISOString();
  const terminals = new Map(core?.terminals.map((terminal) => [terminal.address, terminal]));
  const spaces = new Map(layout?.spaces.map((space) => [space.id, space]));
  const panes = new Map(layout?.spaces.flatMap((space) => space.tabs.flatMap((tab) =>
    tab.terminals.flatMap((pane) => pane.terminal ? [[pane.terminal, space] as const] : []))));
  const openPaneTerminals = new Set<string>(panes.keys());
  const allChildWorkers = core ? extractChildWorkersFromHcJson(core.terminals, openPaneTerminals) : [];

  return (taskId, dispatch) => {
    const address = dispatch.herdrTerminal ?? "";
    const terminal = terminals.get(address);
    const remote = address.includes("/") ? address.split("/")[0] : null;
    const machine = core?.machines?.find((m) => m.name.toLowerCase() === remote?.toLowerCase());
    const reachable = !remote || (machine?.status ?? machine?.state) === "connected";
    const labels = terminal?.labels;
    const labelTask = typeof labels?.["opc.task"] === "string" ? labels["opc.task"] : null;
    const labelTab = typeof labels?.["herdr.tab"] === "string" ? labels["herdr.tab"] : null;
    const otherRun = Boolean((labelTask && labelTask !== taskId) ||
      (dispatch.herdrTabId && labelTab && labelTab !== dispatch.herdrTabId));
    const paneSpace = otherRun ? undefined : panes.get(address);
    const space = paneSpace ?? spaces.get(dispatch.herdrSpaceId ?? "");
    const tab: HerdrWorkspacePresence["tab"] = paneSpace ? "open" : layout ? "closed" : "unknown";
    const process: HerdrWorkspacePresence["process"] =
      terminal && !otherRun
        ? (terminal.state === "live" ? "live" : "ended")
        : core && reachable && address
          ? "ended"
          : "unknown";
    const rawStatus = terminal && !otherRun ? extractRawStatus(terminal.status) : null;
    const hidden = process === "live" && tab === "closed";
    const dispatchRunId = dispatch.activeRunId?.trim() || dispatch.delivery?.activeRunId?.trim() || null;
    const childWorkers = allChildWorkers.filter((w) => {
      if (address && w.address === address) return false;
      if (!otherRun && address && w.parent === address) return true;
      if (dispatchRunId && w.runId === dispatchRunId) return true;
      return false;
    });
    const activeRunId = childWorkers.find((w) => w.runId)?.runId ?? dispatchRunId ?? null;
    return {
      tab,
      process,
      spaceId: space?.id ?? null,
      spaceName: space?.name ?? null,
      checkedAt,
      rawStatus,
      hidden,
      activeRunId,
      childWorkers,
    };
  };
}
