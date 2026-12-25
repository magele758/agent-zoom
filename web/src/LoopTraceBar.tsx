import { Fragment, type MouseEvent } from "react";
import type { ServiceProbeStatus, ThreeSystemHealthView } from "../../src/three-system-types.ts";
import "./three-system.css";

export type LoopTraceStage = "im" | "cg" | "eakb" | "task";

export type ProbeTone = "ok" | "warn" | "bad" | "muted";

/** 绿=可用，黄=未配置或已停用，红=已配置但不可达，灰=尚未取得探测结果。 */
export function probeMeta(
  probe: ServiceProbeStatus | null | undefined,
  enabled = true,
): { tone: ProbeTone; label: string } {
  if (!probe) return { tone: "muted", label: "状态未知" };
  if (!enabled) return { tone: "warn", label: "已停用" };
  if (!probe.configured) return { tone: "warn", label: probe.reachable ? "可达 · 配置不全" : "未配置" };
  if (!probe.reachable) return { tone: "bad", label: "不可达" };
  return {
    tone: "ok",
    label: typeof probe.latencyMs === "number" ? `${Math.round(probe.latencyMs)} ms` : "在线",
  };
}

export function LoopTraceBar({
  health,
  activeStage,
  roomId,
  topicId,
  graphId,
  proposalId,
  onNavigate,
}: {
  health?: ThreeSystemHealthView | null;
  activeStage?: LoopTraceStage;
  roomId?: string;
  topicId?: string;
  graphId?: string;
  proposalId?: string;
  /** 传入后由宿主接管跳转；不传则走普通 hash 链接。 */
  onNavigate?: (hash: string, stage: LoopTraceStage) => void;
}) {
  const channelQuery = new URLSearchParams();
  if (roomId) channelQuery.set("room", roomId);
  if (topicId) channelQuery.set("topic", topicId);

  const nodes: Array<{
    stage: LoopTraceStage;
    title: string;
    service: string;
    probe?: ServiceProbeStatus;
    href: string;
  }> = [
    {
      stage: "im",
      title: "IM 话题",
      service: "Zoom",
      probe: health?.zoom,
      href: channelQuery.size ? `#channels?${channelQuery}` : "",
    },
    {
      stage: "cg",
      title: "上下文图 v0.3",
      service: "Context Graph",
      probe: health?.contextGraph,
      href: graphId ? `#canvas?${new URLSearchParams({ graph: graphId })}` : "",
    },
    {
      stage: "eakb",
      title: "EAKB 知识库",
      service: "EAKB",
      probe: health?.eakb,
      href: proposalId ? `#mailbox?${new URLSearchParams({ proposal: proposalId })}` : "",
    },
    {
      stage: "task",
      title: "任务",
      service: "ppeng Bot",
      probe: health?.ppengBots,
      href: topicId || proposalId ? "#planning?tab=kanban" : "",
    },
  ];

  const follow = (event: MouseEvent<HTMLAnchorElement>, href: string, stage: LoopTraceStage) => {
    if (!onNavigate || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(href, stage);
  };

  return (
    <nav className="ts-loop" aria-label="知识飞轮链路" data-testid="loop-trace-bar">
      <ol>
        {nodes.map(({ stage, title, service, probe, href }, index) => {
          const meta = probeMeta(probe, health?.enabled);
          const detail = [probe?.endpointHost, probe?.error || probe?.detail].filter(Boolean).join(" · ");
          const content = (
            <>
              <span className="ts-loop-title">
                <span className="ts-dot" data-tone={meta.tone} aria-hidden="true" />
                {title}
                {href && <span aria-hidden="true">↗</span>}
              </span>
              <small>{service} · {meta.label}</small>
            </>
          );
          return (
            <Fragment key={stage}>
              {index > 0 && <li className="ts-loop-arrow" aria-hidden="true">→</li>}
              <li aria-current={activeStage === stage ? "step" : undefined} title={detail || undefined}>
                {href ? (
                  <a className="ts-loop-node" href={href} onClick={(event) => follow(event, href, stage)}>{content}</a>
                ) : (
                  <span className="ts-loop-node">{content}</span>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
