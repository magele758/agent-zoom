/**
 * Safe Herdr terminal & tab cleanup helper shared by feature dispatch
 * (HerdrDirectDispatchService) and CLI intake (IntakeHerdrCliService).
 *
 * Guarantees we NEVER close unrelated user tabs: a tab is closed only when its
 * ID explicitly matches the OPC-created tabId OR its terminals belong solely
 * to the target OPC terminal.
 */
import type { DirectExecFn } from "./herdr-direct-dispatch.ts";

const TERMINAL_RE = /^(?:[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const TAB_ID_RE = /^[a-zA-Z0-9._-]{3,80}$/;

export interface CloseHerdrTabParams {
  execFn: DirectExecFn;
  hcBin: string;
  herdrAppBin: string;
  env: NodeJS.ProcessEnv;
  terminal?: string | null;
  tabId?: string | null;
  childTerminals?: string[];
}

export interface CloseHerdrTabResult {
  killedTerminal: boolean;
  closedTab: boolean;
  resolvedTabId: string | null;
  killedChildTerminals?: string[];
}

interface HerdrLsTab {
  id?: string;
  terminals?: Array<{ terminal?: string }>;
}

interface HerdrLsSpace {
  id?: string;
  tabs?: HerdrLsTab[];
}

export async function closeHerdrTerminalAndTab(params: CloseHerdrTabParams): Promise<CloseHerdrTabResult> {
  const { execFn, hcBin, herdrAppBin, env } = params;
  const terminal = params.terminal?.trim() ?? "";
  const explicitTabId = params.tabId?.trim() ?? "";
  const childTerminals = Array.from(
    new Set(
      (params.childTerminals ?? [])
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((item) => Boolean(item) && item !== terminal && TERMINAL_RE.test(item)),
    ),
  );
  const allowedSet = new Set<string>(childTerminals);
  if (terminal && TERMINAL_RE.test(terminal)) {
    allowedSet.add(terminal);
  }

  // First clean up owned child worker terminals (e.g. --view hidden / --view split hf-* workers)
  const killedChildTerminals: string[] = [];
  for (const child of childTerminals) {
    try {
      await execFn(hcBin, ["kill", child], { timeout: 4000, env });
      killedChildTerminals.push(child);
    } catch {
      // Child terminal may already have exited
    }
    try {
      await execFn(hcBin, ["rm", child], { timeout: 4000, env });
    } catch {
      // Child terminal may already be removed or rm unsupported
    }
  }

  let resolvedTabId: string | null = explicitTabId && TAB_ID_RE.test(explicitTabId) ? explicitTabId : null;
  let safeToCloseTab = Boolean(resolvedTabId);

  // Inspect live Herdr layout before killing main terminal so we can:
  // 1) discover tabId for older dispatches that only stored herdrTerminal
  // 2) verify we never close a tab that holds unrelated user terminals
  if ((terminal && TERMINAL_RE.test(terminal)) || resolvedTabId) {
    try {
      const { stdout } = await execFn(herdrAppBin, ["ls"], { timeout: 2500, env });
      const parsed = JSON.parse(stdout) as { spaces?: HerdrLsSpace[] };
      let matched = false;
      for (const space of parsed.spaces ?? []) {
        if (matched) break;
        for (const tab of space.tabs ?? []) {
          const tid = typeof tab.id === "string" ? tab.id.trim() : "";
          const terms = (tab.terminals ?? [])
            .map((t) => (typeof t.terminal === "string" ? t.terminal.trim() : ""))
            .filter(Boolean);

          if (resolvedTabId && tid === resolvedTabId) {
            safeToCloseTab =
              terms.length === 0 ||
              allowedSet.size === 0 ||
              terms.every((t) => t === terminal || allowedSet.has(t));
            matched = true;
            break;
          }
          if (!resolvedTabId && terminal && terms.includes(terminal) && tid && TAB_ID_RE.test(tid)) {
            if (terms.every((t) => t === terminal || allowedSet.has(t))) {
              resolvedTabId = tid;
              safeToCloseTab = true;
            }
            matched = true;
            break;
          }
        }
      }
    } catch {
      // Herdr desktop app may be closed/headless; keep explicitTabId best-effort
    }
  }

  let killedTerminal = false;
  if (terminal && TERMINAL_RE.test(terminal)) {
    try {
      await execFn(hcBin, ["kill", terminal], { timeout: 4000, env });
      killedTerminal = true;
    } catch {
      // Terminal may already have exited; still try closing the tab shell
    }
  }

  let closedTab = false;
  if (resolvedTabId && safeToCloseTab) {
    try {
      await execFn(herdrAppBin, ["do", "tab.close", "--id", resolvedTabId, "--confirmed"], { timeout: 3000, env });
      closedTab = true;
    } catch {
      try {
        await execFn(herdrAppBin, ["do", "tab.close", "--id", resolvedTabId], { timeout: 3000, env });
        closedTab = true;
      } catch {
        // Tab already closed or Herdr app unavailable
      }
    }
  }

  return killedChildTerminals.length > 0
    ? { killedTerminal, closedTab, resolvedTabId, killedChildTerminals }
    : { killedTerminal, closedTab, resolvedTabId };
}
