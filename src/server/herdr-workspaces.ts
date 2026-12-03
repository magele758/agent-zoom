import { z } from "zod";
import type { DirectHerdrDispatchRecord, HerdrWorkspacePresence } from "../execution-pipeline-types.ts";
import type { DirectExecFn } from "./herdr-direct-dispatch.ts";

const desktopSchema = z.object({
  spaces: z.array(z.object({
    id: z.string(), name: z.string().nullish(),
    tabs: z.array(z.object({ id: z.string(), terminals: z.array(z.object({ terminal: z.string().nullish() })) })),
  })),
});
const coreSchema = z.object({
  terminals: z.array(z.object({
    address: z.string(), state: z.string(), labels: z.record(z.string(), z.string()).nullish(),
  })),
  machines: z.array(z.object({ name: z.string(), status: z.string().optional(), state: z.string().optional() })).optional(),
});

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
  return (taskId, dispatch) => {
    const address = dispatch.herdrTerminal ?? "";
    const terminal = terminals.get(address);
    const remote = address.includes("/") ? address.split("/")[0] : null;
    const machine = core?.machines?.find((m) => m.name.toLowerCase() === remote?.toLowerCase());
    const reachable = !remote || (machine?.status ?? machine?.state) === "connected";
    const labels = terminal?.labels;
    const otherRun = Boolean((labels?.["opc.task"] && labels["opc.task"] !== taskId) ||
      (dispatch.herdrTabId && labels?.["herdr.tab"] && labels["herdr.tab"] !== dispatch.herdrTabId));
    const paneSpace = otherRun ? undefined : panes.get(address);
    const space = paneSpace ?? spaces.get(dispatch.herdrSpaceId ?? "");
    return {
      tab: paneSpace ? "open" : layout ? "closed" : "unknown",
      process: terminal && !otherRun ? (terminal.state === "live" ? "live" : "ended")
        : core && reachable && address ? "ended" : "unknown",
      spaceId: space?.id ?? null,
      spaceName: space?.name ?? null,
      checkedAt,
    };
  };
}
