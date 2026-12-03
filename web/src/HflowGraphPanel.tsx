import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  HflowGraphEdge,
  HflowGraphNode,
  HflowGraphResponse,
  HflowGraphSnapshot,
} from "../../src/execution-pipeline-types";
import { request } from "./api";

interface HflowGraphPanelProps {
  taskId: string;
  runId?: string | null;
  batchId?: string | null;
  repoPath?: string | null;
  active: boolean;
}

const CARD_WIDTH = 168;
const CARD_HEIGHT = 62;
const COLUMN = 218;
const ROW = 80;
const PAD = 16;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.75;
const KINDS: Record<string, string> = {
  run: "Run", batch: "Batch", task: "任务", attempt: "尝试", snapshot: "快照",
  selection: "选择", checkpoint: "检查点", verdict: "判决", comparison: "比较",
};
const HANDOFF: Record<string, string> = { next: "next", verdict: "verdict", sha_handoff: "sha" };

function display(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(display).filter(Boolean).join(" · ");
  return "";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record).filter((item) => item !== undefined) : [];
}

function digest(value: string): string {
  return value.length > 10 ? value.slice(0, 10) : value;
}

// Ownership supplies the implicit run → task → attempt hierarchy. Mentions are
// annotations and may form cycles, so they never constrain a DAG layer.
function layersOf(nodes: HflowGraphNode[], edges: HflowGraphEdge[]): Map<string, number> {
  const layer = new Map(nodes.map((node) => [node.id, 0]));
  const incoming = new Map(nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, Set<string>>();
  const link = (from: string, to: string) => {
    if (from === to || !layer.has(from) || !layer.has(to)) return;
    const targets = outgoing.get(from) ?? new Set<string>();
    if (targets.has(to)) return;
    targets.add(to);
    outgoing.set(from, targets);
    incoming.set(to, (incoming.get(to) ?? 0) + 1);
  };
  for (const node of nodes) if (node.owner) link(node.owner, node.id);
  for (const edge of edges) if (edge.kind !== "mention") link(edge.from, edge.to);
  const queue = nodes.filter((node) => incoming.get(node.id) === 0).map((node) => node.id);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    for (const target of outgoing.get(id) ?? []) {
      layer.set(target, Math.max(layer.get(target) ?? 0, (layer.get(id) ?? 0) + 1));
      const count = (incoming.get(target) ?? 1) - 1;
      incoming.set(target, count);
      if (count === 0) queue.push(target);
    }
  }
  return layer;
}

function belongsTo(node: HflowGraphNode, run: string, byId: Map<string, HflowGraphNode>): boolean {
  const seen = new Set<string>();
  for (let id: string | null = node.id; id && !seen.has(id); id = byId.get(id)?.owner ?? null) {
    if (id === run) return true;
    seen.add(id);
  }
  return false;
}

function plot(nodes: HflowGraphNode[], edges: HflowGraphEdge[]) {
  const layers = layersOf(nodes, edges);
  const lanes = new Map<number, number>();
  const points = new Map<string, { x: number; y: number }>();
  let width = 0;
  let height = 0;
  for (const node of nodes) {
    const column = layers.get(node.id) ?? 0;
    const lane = lanes.get(column) ?? 0;
    lanes.set(column, lane + 1);
    const x = PAD + column * COLUMN;
    const y = PAD + lane * ROW;
    points.set(node.id, { x, y });
    width = Math.max(width, x + CARD_WIDTH + PAD + 20);
    height = Math.max(height, y + CARD_HEIGHT + PAD);
  }
  return { nodes, edges, points, width, height };
}

type Plot = ReturnType<typeof plot>;

const GraphCanvas = memo(function GraphCanvas({ chart, selected, zoom, onSelect }: {
  chart: Plot;
  selected: string | undefined;
  zoom: number;
  onSelect: (id: string) => void;
}) {
  const arrow = useId();
  const clip = useId();
  return (
    <svg className="hfg-svg" role="group" aria-label="执行拓扑图"
      width={chart.width * zoom} height={chart.height * zoom} viewBox={`0 0 ${chart.width} ${chart.height}`}>
      <defs>
        <clipPath id={clip}><rect x="11" y="6" width={CARD_WIDTH - 22} height={CARD_HEIGHT - 12} /></clipPath>
        {[false, true].map((highlight) => (
          <marker key={String(highlight)} id={highlight ? `${arrow}-active` : arrow} viewBox="0 0 8 8"
            refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path className={highlight ? "hfg-arrow is-active" : "hfg-arrow"} d="M0 0 L8 4 L0 8 Z" />
          </marker>
        ))}
      </defs>
      {chart.edges.map((edge) => {
        const from = chart.points.get(edge.from);
        const to = chart.points.get(edge.to);
        if (!from || !to) return null;
        const forward = to.x > from.x;
        const sameColumn = to.x === from.x;
        const startX = from.x + (forward || sameColumn ? CARD_WIDTH : 0);
        const endX = to.x + (forward ? -3 : CARD_WIDTH + 3);
        const selfLoop = edge.from === edge.to;
        const startY = from.y + CARD_HEIGHT / 2 - (selfLoop ? 12 : 0);
        const endY = to.y + CARD_HEIGHT / 2 + (selfLoop ? 12 : 0);
        const bend = sameColumn ? startX + 28 : (startX + endX) / 2;
        const highlighted = edge.from === selected || edge.to === selected;
        const solid = edge.kind === "depends_on" || edge.kind === "continues";
        return (
          <path key={edge.id} className={`hfg-edge${solid ? "" : " is-dashed"}${highlighted ? " is-active" : ""}`}
            d={`M ${startX} ${startY} C ${bend} ${startY}, ${bend} ${endY}, ${endX} ${endY}`}
            markerEnd={`url(#${highlighted ? `${arrow}-active` : arrow})`}>
            <title>{edge.kind}</title>
          </path>
        );
      })}
      {chart.nodes.map((node) => {
        const point = chart.points.get(node.id)!;
        const kind = KINDS[node.kind] ?? node.kind;
        const label = node.label || node.id;
        const detail = display(node.data.formation ?? node.data.role ?? (node.kind === "batch" ? node.data.isolation : undefined));
        return (
          <g key={node.id} className="hfg-node" data-kind={node.kind}
            transform={`translate(${point.x} ${point.y})`} tabIndex={0} role="button"
            aria-pressed={node.id === selected} aria-label={`${kind} ${label}，${node.status}`}
            onClick={() => onSelect(node.id)} onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelect(node.id);
              }
            }}>
            <title>{label} · {node.status}</title>
            <rect width={CARD_WIDTH} height={CARD_HEIGHT} rx="7" />
            <g clipPath={`url(#${clip})`}>
              <text x="12" y="16" className="hfg-node-kind">{kind}{detail && ` · ${detail}`}</text>
              <text x="12" y="35" className="hfg-node-name">{label}</text>
              <text x="12" y="51" className="hfg-node-status">{node.status}</text>
            </g>
          </g>
        );
      })}
    </svg>
  );
});

function NodeInspector({ node, nodes, edges, live }: {
  node: HflowGraphNode;
  nodes: Map<string, HflowGraphNode>;
  edges: HflowGraphEdge[];
  live: HflowGraphSnapshot["live"];
}) {
  const [focusing, setFocusing] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const data = node.data;
  const owner = node.owner ? nodes.get(node.owner) : undefined;
  const terminal = live?.terminals[node.id];
  const address = display(terminal?.address) || display(data.terminal_id);
  const checks = records(data.verify_results);
  const latestCheck = checks.at(-1);
  const verdict = edges.find((edge) => edge.kind === "produces" && edge.from === node.id
    && nodes.get(edge.to)?.kind === "verdict");
  const verdictData = verdict ? nodes.get(verdict.to)?.data : undefined;
  const rows = [
    ["类型", KINDS[node.kind] ?? node.kind],
    ["状态", node.status],
    ["Runner", display(data.runner || data.runner_hint)],
    ["Host", display(data.host)],
    ["Branch", display(data.branch || data.target_ref)],
    ["SHA", display(data.subject_sha || data.accepted_sha || data.snapshot_sha || data.base_sha)],
    ["Allowed Paths", display(data.allowed_paths ?? data.owned_paths ?? owner?.data.allowed_paths)],
    ["Verify", display(data.verify_status ?? data.verify ?? latestCheck?.status ?? data.required_checks)],
    ["Verdict / 分数", [display(data.decision ?? data.verdict ?? verdictData?.decision ?? data.outcome),
      display(data.score ?? verdictData?.score)].filter(Boolean).join(" · ")],
    ["阻塞上游", display(data.blocked_by)],
  ];
  const ownEvents = records(data.recent_events);
  const run = display(data.run_id);
  const runNode = node.kind === "run" ? node : [...nodes.values()].find(
    (item) => item.kind === "run" && (run ? item.data.run_id === run : belongsTo(node, item.id, nodes)),
  );
  const events = ownEvents.length ? ownEvents : records(runNode?.data.recent_events).filter(
    (event) => node.kind === "run" || (node.kind === "attempt" && event.attempt_id === data.attempt_id)
      || (node.kind === "task" && event.task_id === data.task_id),
  );
  const recent = (events.length ? events : edges.flatMap<Record<string, unknown>>((edge) => {
    if ((edge.from === node.id || edge.to === node.id) && edge.data?.event_id) {
      return [{ ...edge.data, type: edge.kind }];
    }
    return [];
  })).slice(-5).reverse();

  async function focusTerminal() {
    setFocusing(true);
    setNotice(undefined);
    try {
      await request("/api/opc/herdr/focus", { method: "POST", body: JSON.stringify({ address }) });
      setNotice({ text: `已切换到 Herdr 终端 ${address}`, error: false });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "切换终端失败。", error: true });
    } finally {
      setFocusing(false);
    }
  }

  return (
    <section className="hfg-inspector" aria-label="节点详情">
      <h4>{node.label || node.id}</h4>
      <dl className="hfg-fields">{rows.map(([label, value]) => (
        <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>
      ))}</dl>
      <div className="hfg-events">
        <strong>最近事件</strong>
        {recent.length > 0 ? <ul>{recent.map((event, index) => (
          <li key={display(event.event_id) || index}>
            {[display(event.seq) && `#${display(event.seq)}`, display(event.type ?? event.event),
              display(event.ts), display(record(event.payload)?.summary ?? event.summary)].filter(Boolean).join(" · ")}
          </li>
        ))}</ul> : <p className="hfg-muted">快照中暂无此节点的事件。</p>}
      </div>
      {address ? <div className="hfg-terminal">
        <button type="button" className="ewb-btn-forest" disabled={focusing} onClick={() => void focusTerminal()}>
          切到 Herdr 终端 ↗
        </button>
        <span className="hfg-muted">{address}{terminal?.status && ` · ${terminal.status}`}</span>
      </div> : <p className="hfg-muted">此节点暂无可跳转的 Herdr 终端。</p>}
      {notice && <p className={notice.error ? "hfg-error" : "hfg-muted"} role={notice.error ? "alert" : "status"}>{notice.text}</p>}
    </section>
  );
}

export function HflowGraphPanel({ taskId, runId, batchId, repoPath, active }: HflowGraphPanelProps) {
  const path = `/api/opc/pipeline/tasks/${encodeURIComponent(taskId)}/graph`;
  const alternate = new URLSearchParams();
  if (!runId && repoPath?.trim()) {
    if (batchId) alternate.set("batchId", batchId);
    alternate.set("repoPath", repoPath.trim());
  }
  const fallback = alternate.size ? `/api/opc/hflow/graph?${alternate}` : undefined;
  return <GraphView key={JSON.stringify([path, runId, batchId])} path={path} fallback={fallback} active={active} />;
}

function GraphView({ path, fallback, active }: { path: string; fallback?: string; active: boolean }) {
  const [snapshot, setSnapshot] = useState<HflowGraphSnapshot>();
  const current = useRef<HflowGraphSnapshot>(undefined);
  const [source, setSource] = useState<HflowGraphResponse["source"]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [wave, setWave] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [zoom, setZoom] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const load = async (foreground: boolean) => {
      if (pending) return;
      pending = true;
      if (foreground) setLoading(true);
      const params = new URLSearchParams({ live: "1" });
      const revision = current.current?.revision;
      if (revision) params.set("ifRevision", revision);
      try {
        let response = await request<HflowGraphResponse>(`${path}?${params}`, { signal: controller.signal });
        if (!response.available && fallback && !controller.signal.aborted) {
          response = await request<HflowGraphResponse>(`${fallback}&${params}`, { signal: controller.signal });
        }
        if (controller.signal.aborted) return;
        const next = response.snapshot;
        if (response.available && next) {
          const previous = current.current;
          if (next.unchanged && previous?.revision === next.revision
              && previous.scope.id === next.scope.id && previous.scope.kind === next.scope.kind) {
            const previousTerminals = JSON.stringify([previous.live?.status, previous.live?.terminals]);
            const nextTerminals = JSON.stringify([next.live?.status, next.live?.terminals]);
            if (previousTerminals !== nextTerminals) {
              current.current = { ...previous, live: next.live };
              setSnapshot(current.current);
            }
          } else if (!next.unchanged) {
            current.current = next;
            setSnapshot(next);
          }
          setSource(response.source);
          setError("");
        } else {
          setError(response.error || "暂无可用的 hflow 拓扑快照。");
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "读取拓扑失败。");
      } finally {
        pending = false;
        if (foreground && !controller.signal.aborted) setLoading(false);
      }
    };
    void load(true);
    const poll = active ? window.setInterval(() => void load(false), 3000) : undefined;
    return () => {
      controller.abort();
      window.clearInterval(poll);
    };
  }, [path, fallback, active, refresh]);

  const topology = useMemo(() => {
    const nodes = snapshot?.nodes ?? [];
    const edges = snapshot?.edges ?? [];
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const runs = nodes.filter((node) => node.kind === "run");
    const continues = edges.filter((edge) => edge.kind === "continues");
    const runLayers = layersOf(runs, continues);
    const waves = continues.length && runs.length > 1 ? [...runs].sort(
      (a, b) => (runLayers.get(a.id) ?? 0) - (runLayers.get(b.id) ?? 0)
        || display(a.data.created_at).localeCompare(display(b.data.created_at)),
    ) : [];
    return { nodes, edges, byId, waves, continues };
  }, [snapshot?.nodes, snapshot?.edges]);

  const scoped = topology.nodes.find((node) => node.kind === snapshot?.scope.kind
    && node.data[`${node.kind}_id`] === snapshot.scope.id);
  const currentWave = topology.waves.find((item) => item.id === wave)
    ?? topology.waves.find((item) => item.id === scoped?.id) ?? topology.waves[0];
  const chart = useMemo(() => {
    if (!currentWave) return plot(topology.nodes, topology.edges);
    const local = new Set(topology.nodes.filter((node) => belongsTo(node, currentWave.id, topology.byId)).map((node) => node.id));
    const visible = new Set(local);
    for (const edge of topology.edges) {
      if (local.has(edge.from)) visible.add(edge.to);
      if (local.has(edge.to)) visible.add(edge.from);
    }
    return plot(topology.nodes.filter((node) => visible.has(node.id)),
      topology.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to)));
  }, [topology, currentWave]);

  const node = (selected && chart.points.has(selected) ? topology.byId.get(selected) : undefined)
    ?? currentWave ?? scoped ?? chart.nodes[0];

  return <div className="hfg-panel">
    {topology.waves.length > 0 && (
      <div className="hfg-pipe" role="group" aria-label="Pipe 波次">
        {topology.waves.map((item) => {
          const handoffs = topology.continues.filter((edge) => edge.to === item.id);
          return <div className="hfg-wave" key={item.id}>
            {handoffs.map((edge) => {
              const kind = display(edge.data?.provenance);
              const ref = display(edge.data?.ref_id ?? edge.data?.snapshot_sha ?? edge.data?.subject_sha);
              return <span key={edge.id} className="hfg-handoff" title={ref || undefined}>
                → {HANDOFF[kind] ?? kind}{ref && ` · ${digest(ref)}`}
              </span>;
            })}
            <button type="button" aria-pressed={item.id === currentWave?.id} title={item.label}
              onClick={() => {
                setWave(item.id);
                setSelected(item.id);
                viewport.current?.scrollTo({ left: 0, top: 0 });
              }}>
              {item.label || item.id}
            </button>
          </div>;
        })}
      </div>
    )}
    <div className="hfg-toolbar">
      <span className="hfg-muted">{source === "viz_cache" ? "缓存快照" : snapshot && chart.nodes.length ? `${chart.nodes.length} 个节点` : ""}</span>
      <div className="hfg-actions">
        {chart.nodes.length > 0 && <>
          <button type="button" aria-label="缩小" disabled={zoom <= MIN_ZOOM} onClick={() => setZoom(Math.max(MIN_ZOOM, zoom - 0.15))}>−</button>
          <button type="button" aria-label="放大" disabled={zoom >= MAX_ZOOM} onClick={() => setZoom(Math.min(MAX_ZOOM, zoom + 0.15))}>+</button>
          <button type="button" onClick={() => {
            const container = viewport.current;
            if (!container) return;
            setZoom(Math.min(1, (container.clientWidth - 2) / chart.width, 360 / chart.height));
            container.scrollTo({ left: 0, top: 0 });
          }}>适配</button>
        </>}
        <button type="button" disabled={loading} onClick={() => setRefresh((count) => count + 1)}>{loading ? "读取中…" : "刷新"}</button>
      </div>
    </div>
    {error && <p className="hfg-error" role="status">{error}</p>}
    {chart.nodes.length > 0 ? (
      <>
        <div ref={viewport} className="hfg-viewport" tabIndex={0} role="region" aria-label="可滚动的执行拓扑">
          <GraphCanvas chart={chart} selected={node?.id} zoom={zoom} onSelect={setSelected} />
        </div>
        {node && <NodeInspector key={node.id} node={node} nodes={topology.byId} edges={topology.edges} live={snapshot?.live} />}
      </>
    ) : !error && <p className="hfg-muted" role="status">{loading ? "正在读取执行拓扑…" : "快照中暂无执行节点。"}</p>}
  </div>;
}
