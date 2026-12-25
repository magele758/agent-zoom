import { Fragment, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Token, Tokens } from "marked";
import type {
  EakbProposalView,
  EakbSearchHitView,
  MessageEvidenceRef,
  ThreeSystemHealthView,
} from "../../src/three-system-types.ts";
import { probeMeta } from "./LoopTraceBar";
import { ThreeSystemApiError, threeSystemApi } from "./three-system-api.ts";
import "./three-system.css";

type ProposalFilter = "pending" | "approved" | "merged" | "rejected" | "all";
type Decision = "approve" | "reject";
type Tone = "ok" | "warn" | "bad" | "info";

const FILTERS: Array<{ id: ProposalFilter; label: string }> = [
  { id: "pending", label: "待评审" },
  { id: "approved", label: "已批准" },
  { id: "merged", label: "已合并" },
  { id: "rejected", label: "已拒绝" },
  { id: "all", label: "全部" },
];

const STATUS_META: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "待评审", tone: "warn" },
  approved: { label: "已批准", tone: "info" },
  merged: { label: "已合并", tone: "ok" },
  rejected: { label: "已拒绝", tone: "bad" },
};

const EVIDENCE_LABELS: Record<MessageEvidenceRef["kind"], string> = {
  im_event: "消息",
  eakb_span: "知识片段",
  cg_node: "上下文节点",
  file: "文件",
  url: "链接",
};

const failureText = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;

function tierMeta(tier: string): { label: string; tone?: Tone } {
  if (/^l0/i.test(tier)) return { label: "L0 权威文档", tone: "bad" };
  if (/^l1/i.test(tier)) return { label: "L1 已验证", tone: "ok" };
  if (/^l2/i.test(tier)) return { label: "L2 Agent 草稿", tone: "warn" };
  return { label: tier || "未标注等级" };
}

/** `opc:<roomId>:<topicId>`；只有一段时视为 topicId。 */
function parseOpcChannel(channelId?: string): { topicId: string; roomId?: string } | null {
  if (!channelId?.startsWith("opc:")) return null;
  const parts = channelId.slice("opc:".length).split(":").filter(Boolean);
  const topicId = parts.at(-1);
  return topicId ? { topicId, roomId: parts.length > 1 ? parts[0] : undefined } : null;
}

function safeHref(value: string): string {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch { /* 非绝对地址一律按文本展示 */ }
  return "";
}

function formatTime(value?: string): string {
  const time = value ? new Date(value) : null;
  return time && !Number.isNaN(time.getTime()) ? time.toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" }) : "";
}

function renderTokens(tokens: Token[]): ReactNode[] {
  return tokens.map((token, index) => <Fragment key={index}>{renderToken(token)}</Fragment>);
}

function renderToken(token: Token): ReactNode {
  const kids = () => ("tokens" in token && token.tokens ? renderTokens(token.tokens) : "text" in token ? token.text : "");
  switch (token.type) {
    case "space": return null;
    // 提案正文的标题降级，避免打乱宿主页面的标题层级。
    case "heading": return token.depth <= 2 ? <h5>{kids()}</h5> : <h6>{kids()}</h6>;
    case "paragraph": return <p>{kids()}</p>;
    case "strong": return <strong>{kids()}</strong>;
    case "em": return <em>{kids()}</em>;
    case "del": return <del>{kids()}</del>;
    case "text":
    case "escape": return kids();
    case "codespan": return <code>{token.text}</code>;
    case "code": return <pre><code>{token.text}</code></pre>;
    case "br": return <br />;
    case "hr": return <hr />;
    case "blockquote": return <blockquote>{kids()}</blockquote>;
    case "link": {
      const href = safeHref(token.href);
      return href ? <a href={href} target="_blank" rel="noreferrer">{kids()}</a> : <span className="ts-md-raw">{token.raw}</span>;
    }
    case "list": {
      const list = token as Tokens.List;
      const items = list.items.map((item, index) => <li key={index}>{renderTokens(item.tokens)}</li>);
      return list.ordered ? <ol start={list.start || 1}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table": {
      const table = token as Tokens.Table;
      return (
        <table>
          <thead><tr>{table.header.map((cell, index) => <th scope="col" key={index}>{renderTokens(cell.tokens)}</th>)}</tr></thead>
          <tbody>
            {table.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>{row.map((cell, index) => <td key={index}>{renderTokens(cell.tokens)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      );
    }
    // HTML、图片等不渲染，但必须以原文可见：评审者要看到将被合并的全部内容。
    default: return <span className="ts-md-raw">{token.raw}</span>;
  }
}

function MarkdownPreview({ text }: { text: string }) {
  const [parsed, setParsed] = useState<{ text: string; tokens: Token[] } | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let active = true;
    import("marked")
      .then(({ marked }) => { if (active) setParsed({ text, tokens: marked.lexer(text) }); })
      .catch(() => { if (active) setParsed(null); });
    return () => { active = false; };
  }, [text]);

  if (!text.trim()) return <p className="ts-muted">该提案没有正文。</p>;
  const long = text.length > 480 || text.split("\n").length > 12;
  return (
    <div className="ts-kpr-preview">
      <div className="ts-md" data-expanded={expanded || !long} role="region" aria-label="提案正文" tabIndex={0}>
        {parsed?.text === text ? renderTokens(parsed.tokens) : <span className="ts-md-raw">{text}</span>}
      </div>
      {long && (
        <button type="button" className="ts-btn" data-variant="link" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "收起正文" : "展开全文"}
        </button>
      )}
    </div>
  );
}

function EvidenceBadge({ evidence }: { evidence: MessageEvidenceRef }) {
  const label = `${EVIDENCE_LABELS[evidence.kind] ?? evidence.kind} · ${evidence.ref}`;
  const href = evidence.kind === "url" ? safeHref(evidence.ref) : "";
  const title = evidence.excerpt || evidence.ref;
  return href
    ? <a className="ts-badge" data-tone="info" href={href} target="_blank" rel="noreferrer" title={title}>{label} ↗</a>
    : <span className="ts-badge" title={title}>{label}</span>;
}

function ProposalCard({
  proposal,
  focused,
  onReviewed,
  onJumpToTopic,
}: {
  proposal: EakbProposalView;
  focused: boolean;
  onReviewed: (proposal: EakbProposalView, decision: Decision) => void;
  onJumpToTopic?: (topicId: string, roomId?: string) => void;
}) {
  const titleId = useId();
  const cardRef = useRef<HTMLLIElement>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<Decision | "">("");
  const [error, setError] = useState("");
  const [l0Message, setL0Message] = useState("");
  const [l0Confirmed, setL0Confirmed] = useState(false);

  useEffect(() => {
    if (focused) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [focused]);

  const closeL0 = () => { setL0Message(""); setL0Confirmed(false); };

  const review = async (decision: Decision, allowOverrideL0 = false) => {
    if (busy) return;
    setBusy(decision);
    setError("");
    try {
      const result = await threeSystemApi.reviewEakbProposal(proposal.id, {
        decision,
        ...(note.trim() ? { reviewNote: note.trim() } : {}),
        ...(allowOverrideL0 ? { allowOverrideL0: true } : {}),
      });
      closeL0();
      onReviewed(result.proposal, decision);
    } catch (failure) {
      // 每次命中红线都要求重新勾选，不沿用上一次的确认。
      closeL0();
      if (failure instanceof ThreeSystemApiError && failure.code === "l0_override_required") {
        setL0Message(failureText(failure, "该提案会覆盖 L0 权威文档。"));
      } else {
        setError(failureText(failure, "评审提交失败，请稍后重试。"));
      }
    } finally {
      setBusy("");
    }
  };

  const status = STATUS_META[proposal.status] ?? { label: proposal.status || "未知状态", tone: undefined };
  const tier = tierMeta(proposal.authorityTier);
  const topic = parseOpcChannel(proposal.sourceChannelId);
  const time = formatTime(proposal.updatedAt || proposal.createdAt);

  const jump = () => {
    if (!topic) return;
    if (onJumpToTopic) { onJumpToTopic(topic.topicId, topic.roomId); return; }
    location.hash = "#channels?" + new URLSearchParams({ ...(topic.roomId ? { room: topic.roomId } : {}), topic: topic.topicId });
  };

  return (
    <li ref={cardRef} className="ts-kpr-card" data-focused={focused || undefined} aria-labelledby={titleId}>
      <header>
        <h4 id={titleId}>{proposal.title || "未命名提案"}</h4>
        <div className="ts-row">
          <span className="ts-badge" data-tone={tier.tone} title={proposal.authorityTier}>{tier.label}</span>
          <span className="ts-badge" data-tone={status.tone}>{status.label}</span>
        </div>
      </header>

      <dl className="ts-kpr-meta">
        <div><dt>知识库</dt><dd><code>{proposal.corpusId}</code></dd></div>
        {proposal.targetDocId && <div><dt>目标文档</dt><dd><code>{proposal.targetDocId}</code></dd></div>}
        {proposal.sourceGraphId && <div><dt>来源图</dt><dd><code>{proposal.sourceGraphId}</code></dd></div>}
        {proposal.sourceChannelId && (
          <div>
            <dt>来源话题</dt>
            <dd>
              <code>{proposal.sourceChannelId}</code>
              {topic && <button type="button" className="ts-btn" data-variant="link" onClick={jump}>回到原话题</button>}
            </dd>
          </div>
        )}
        {time && <div><dt>更新于</dt><dd>{time}</dd></div>}
      </dl>

      <MarkdownPreview text={proposal.content} />

      {proposal.evidenceRefs.length > 0 && (
        <div className="ts-row" role="group" aria-label="证据引用">
          {proposal.evidenceRefs.map((evidence, index) => <EvidenceBadge key={`${evidence.kind}:${evidence.ref}:${index}`} evidence={evidence} />)}
        </div>
      )}

      {proposal.status !== "pending" && proposal.reviewNote && <p className="ts-muted">评审意见：{proposal.reviewNote}</p>}

      {proposal.status === "pending" && (
        <div className="ts-kpr-review">
          <label className="ts-field">
            评审意见（选填）
            <input className="ts-input" value={note} maxLength={1000} disabled={Boolean(busy)} onChange={(event) => setNote(event.target.value)} />
          </label>
          <div className="ts-row">
            <button type="button" className="ts-btn" data-variant="primary" disabled={Boolean(busy || l0Message)} onClick={() => void review("approve")}>
              {busy === "approve" && !l0Message ? "正在批准…" : "批准并合并"}
            </button>
            <button type="button" className="ts-btn" data-variant="danger" disabled={Boolean(busy)} onClick={() => void review("reject")}>
              {busy === "reject" ? "正在拒绝…" : "拒绝"}
            </button>
          </div>
        </div>
      )}

      {l0Message && (
        <div className="ts-kpr-redline" role="alert" data-testid="l0-override-guard">
          <strong>此操作会覆盖 L0 权威文档</strong>
          <p>
            {l0Message}
            {proposal.targetDocId && <> 目标文档：<code>{proposal.targetDocId}</code></>}
          </p>
          <label className="ts-check">
            <input type="checkbox" checked={l0Confirmed} disabled={Boolean(busy)} onChange={(event) => setL0Confirmed(event.target.checked)} />
            我已核实内容，以负责人身份允许覆盖 L0 权威文档
          </label>
          <div className="ts-row">
            <button type="button" className="ts-btn" data-variant="danger-solid" disabled={!l0Confirmed || Boolean(busy)} onClick={() => void review("approve", true)}>
              {busy === "approve" ? "正在覆盖…" : "确认覆盖并批准"}
            </button>
            <button type="button" className="ts-btn" disabled={Boolean(busy)} onClick={closeL0}>取消</button>
          </div>
        </div>
      )}

      {error && <p className="ts-notice" data-tone="bad" role="alert">{error}</p>}
    </li>
  );
}

function KnowledgeSearch() {
  const headingId = useId();
  const requestSeq = useRef(0);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ query: string; hits: EakbSearchHitView[] } | null>(null);

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const text = query.trim();
    if (!text) return;
    const seq = ++requestSeq.current;
    setBusy(true);
    setError("");
    try {
      const response = await threeSystemApi.searchEakb(text);
      if (seq !== requestSeq.current) return;
      setResult(response.error ? null : { query: text, hits: response.hits });
      setError(response.error ?? "");
    } catch (failure) {
      if (seq !== requestSeq.current) return;
      setResult(null);
      setError(failureText(failure, "检索失败，请稍后重试。"));
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  };

  return (
    <section className="ts-kpr-search" aria-labelledby={headingId}>
      <h4 id={headingId}>企业知识库混合检索</h4>
      <form className="ts-row" role="search" onSubmit={(event) => void search(event)}>
        <input
          type="search"
          className="ts-input"
          aria-label="检索企业知识库"
          placeholder="输入问题或关键词"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="submit" className="ts-btn" disabled={busy || !query.trim()}>{busy ? "检索中…" : "检索"}</button>
      </form>
      {error && <p className="ts-notice" data-tone="bad" role="alert">{error}</p>}
      {result && (
        <div role="status" className="ts-muted">
          {result.hits.length ? `「${result.query}」命中 ${result.hits.length} 条` : `没有找到与「${result.query}」相关的内容。`}
        </div>
      )}
      {result && result.hits.length > 0 && (
        <ol className="ts-kpr-hits">
          {result.hits.map((hit, index) => (
            <li key={`${hit.docId}:${hit.sectionPath ?? ""}:${index}`}>
              <div className="ts-kpr-hit-head">
                <strong>{hit.title || hit.docId}</strong>
                <span className="ts-score">相关度 {hit.score.toFixed(3)}</span>
              </div>
              {hit.sectionPath && <small>{hit.sectionPath}</small>}
              <p>{hit.snippet}</p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function KnowledgePrPanel({
  focusProposalId,
  onJumpToTopic,
  onHealthChange,
}: {
  /** 深链定位：切到「全部」并高亮该提案。 */
  focusProposalId?: string;
  onJumpToTopic?: (topicId: string, roomId?: string) => void;
  onHealthChange?: (health: ThreeSystemHealthView | null) => void;
}) {
  const headingId = useId();
  const [filter, setFilter] = useState<ProposalFilter>(focusProposalId ? "all" : "pending");
  const [reload, setReload] = useState(0);
  const [health, setHealth] = useState<ThreeSystemHealthView | null>(null);
  const [loaded, setLoaded] = useState<{ filter: ProposalFilter; proposals: EakbProposalView[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);

  useEffect(() => {
    if (focusProposalId) setFilter("all");
  }, [focusProposalId]);

  useEffect(() => {
    let active = true;
    threeSystemApi.health()
      .then((next) => {
        if (!active) return;
        setHealth(next);
        onHealthChange?.(next);
      })
      .catch(() => {
        if (!active) return;
        setHealth(null);
        onHealthChange?.(null);
      });
    return () => { active = false; };
  }, [reload, onHealthChange]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    threeSystemApi.listEakbProposals(filter)
      .then((response) => {
        if (!active) return;
        // 服务端 fail-open 会返回空列表 + error，不能当成「没有提案」。
        if (response.error) setError(response.error);
        else setLoaded({ filter, proposals: response.proposals });
      })
      .catch((failure) => { if (active) setError(failureText(failure, "无法读取知识提案。")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [filter, reload]);

  const refresh = () => { setNotice(null); setReload((n) => n + 1); };

  const reviewed = (proposal: EakbProposalView, decision: Decision) => {
    const status = STATUS_META[proposal.status]?.label ?? proposal.status;
    setNotice({
      tone: decision === "approve" ? "ok" : "warn",
      text: `《${proposal.title}》${decision === "approve" ? "已批准" : "已拒绝"}，当前状态：${status}。`,
    });
    setReload((n) => n + 1);
  };

  const proposals = loaded?.filter === filter ? loaded.proposals : null;
  const probe = probeMeta(health?.eakb, health?.enabled);
  const focusMissing = Boolean(focusProposalId && filter === "all" && proposals && !proposals.some((item) => item.id === focusProposalId));

  return (
    <section className="ts-panel ts-kpr" aria-labelledby={headingId} data-testid="knowledge-pr-panel">
      <header className="ts-head">
        <h3 id={headingId}>知识提案评审</h3>
        <span className="ts-badge" data-tone={probe.tone} title={health?.eakb.error || health?.eakb.endpointHost}>
          <span className="ts-dot" data-tone={probe.tone} aria-hidden="true" />
          EAKB · {probe.label}
        </span>
        <button type="button" className="ts-btn ts-push" disabled={loading} onClick={refresh}>{loading ? "刷新中…" : "刷新"}</button>
      </header>

      <div className="ts-row" role="group" aria-label="按状态筛选提案">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            className="ts-pill"
            aria-pressed={filter === item.id}
            onClick={() => { setNotice(null); setFilter(item.id); }}
          >
            {item.label}
            {filter === item.id && proposals && ` ${proposals.length}`}
          </button>
        ))}
      </div>

      {notice && <p className="ts-notice" data-tone={notice.tone} role="status">{notice.text}</p>}
      {error && (
        <div className="ts-notice" data-tone="bad" role="alert">
          <span>无法读取 EAKB 提案：{error}</span>
          <button type="button" className="ts-btn" disabled={loading} onClick={refresh}>重试</button>
        </div>
      )}
      {focusMissing && <p className="ts-notice" data-tone="warn" role="status">列表中没有找到提案 <code>{focusProposalId}</code>。</p>}

      <div className="ts-kpr-body">
        <div>
          {!proposals && loading && <p className="ts-empty" role="status">正在读取知识提案…</p>}
          {proposals?.length === 0 && (
            <p className="ts-empty">{filter === "pending" ? "没有待评审的提案。话题标记为已解决后，蒸馏出的提案会出现在这里。" : "该状态下没有提案。"}</p>
          )}
          {proposals && proposals.length > 0 && (
            <ul className="ts-kpr-list">
              {proposals.map((proposal) => (
                // key 带上 updatedAt：提案内容变化后，旧的 L0 确认随卡片一起作废。
                <ProposalCard
                  key={`${proposal.id}:${proposal.updatedAt ?? ""}`}
                  proposal={proposal}
                  focused={proposal.id === focusProposalId}
                  onReviewed={reviewed}
                  onJumpToTopic={onJumpToTopic}
                />
              ))}
            </ul>
          )}
        </div>
        <KnowledgeSearch />
      </div>
    </section>
  );
}
