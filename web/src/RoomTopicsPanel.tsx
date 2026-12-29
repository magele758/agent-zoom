import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  RoomTopicRecord,
  TopicMessageRecord,
  TopicStatus,
} from "../../src/three-system-types.ts";
import { mentionAtCaret, splitMentions } from "./mentions";
import { threeSystemApi } from "./three-system-api.ts";
import { TopicCgDrawer } from "./TopicCgDrawer.tsx";
import {
  buildTopicParticipantsView,
  extractRecentParticipantHandles,
  PARTICIPANT_KIND_FILTERS,
  participantKindLabel,
  type ParticipantKindFilter,
} from "./topic-participants.ts";
import "./three-system.css";

export interface RoomTopicsPanelProps {
  roomId: string;
  roomName: string;
  initialTopicId?: string;
  onOpenProposal?: (proposalId: string) => void;
  onOpenCanvasGraph?: (graphId: string) => void;
}

type TopicFilter = TopicStatus | "all";
type TopicDetail = Awaited<ReturnType<typeof threeSystemApi.getTopicDetail>>;
type TopicAction = "send" | "sync" | "resolve" | "reopen" | "retry" | "memory";

const FILTERS = [
  ["open", "进行中"],
  ["resolved", "已解决"],
  ["all", "全部"],
] as const;
const STATUSES: Record<TopicStatus, string> = {
  open: "进行中",
  resolved: "已解决",
  archived: "已归档",
};
const DISTILL_LABELS = {
  none: "",
  pending: "待重试",
  submitted: "已提提案",
  failed: "失败",
};
const DISTILL_TONES = { none: undefined, pending: "warn", submitted: "ok", failed: "bad" };
const POLL_INTERVAL_MS = 5_000;
const MESSAGE_BODY_LIMIT = 8_000;
const MESSAGE_TIME = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function newMessageKey() {
  const words = crypto.getRandomValues(new Uint32Array(4));
  return Array.from(words, (word) => word.toString(16).padStart(8, "0")).join("");
}

function TopicBadges({ topic }: { topic: RoomTopicRecord }) {
  return (
    <>
      <span className="ts-badge" data-status={topic.status}>{STATUSES[topic.status]}</span>
      {topic.distillState !== "none" && (
        <span className="ts-badge" data-status={topic.distillState} data-tone={DISTILL_TONES[topic.distillState]}>
          {DISTILL_LABELS[topic.distillState]}
        </span>
      )}
    </>
  );
}

export function RoomTopicsPanel(props: RoomTopicsPanelProps) {
  return <RoomTopics key={JSON.stringify([props.roomId, props.initialTopicId])} {...props} />;
}

function RoomTopics({ roomId, roomName, initialTopicId, onOpenProposal, onOpenCanvasGraph }: RoomTopicsPanelProps) {
  const [topics, setTopics] = useState<RoomTopicRecord[]>([]);
  const [filter, setFilter] = useState<TopicFilter>(initialTopicId ? "all" : "open");
  const [selectedId, setSelectedId] = useState(initialTopicId ?? "");
  const [title, setTitle] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [createError, setCreateError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError("");
    void threeSystemApi.listTopics(roomId)
      .then(({ topics: rows }) => {
        if (!Array.isArray(rows)) throw new Error("话题列表响应无效");
        if (active) setTopics(rows);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(errorMessage(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [roomId, revision]);

  const visibleTopics = topics.filter((topic) => filter === "all" || topic.status === filter);
  const activeTopic = topics.find((topic) => topic.id === selectedId) ?? visibleTopics[0];
  const activeTopicId = activeTopic?.id;
  useEffect(() => {
    if (activeTopicId) setSelectedId(activeTopicId);
  }, [activeTopicId]);

  const updateTopic = useCallback((next: RoomTopicRecord) => {
    setTopics((current) => {
      const previous = current.find((topic) => topic.id === next.id);
      if (!previous || previous.updatedAt > next.updatedAt) return current;
      return current.map((topic) => topic.id === next.id ? next : topic)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
  }, []);

  async function createTopic(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || creating || loading) return;
    setCreating(true);
    setCreateError("");
    try {
      const { topic } = await threeSystemApi.createTopic(roomId, cleanTitle);
      setTopics((current) => [topic, ...current.filter((row) => row.id !== topic.id)]);
      setSelectedId(topic.id);
      setFilter("open");
      setTitle("");
      setShowCreate(false);
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  }

  return (
    <section className="ts-panel ts-room-topics" aria-label={`${roomName}话题`}>
      <header className="ts-panel-head ts-head">
        <h2>{roomName} · 话题</h2>
        <div className="ts-actions">
          <button type="button" disabled={loading || creating} onClick={() => setRevision((value) => value + 1)}>
            刷新话题
          </button>
          <button type="button" className="ts-primary" aria-expanded={showCreate} onClick={() => setShowCreate(!showCreate)}>
            + 新建话题
          </button>
        </div>
      </header>
      <div className="ts-topic-layout">
        <div className="ts-topic-strip">
          <div className="ts-filters ts-actions" role="group" aria-label="筛选话题">
            {FILTERS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="ts-pill"
                aria-pressed={filter === value}
                onClick={() => {
                  if (filter === value) return;
                  setFilter(value);
                  setSelectedId(topics.find((topic) => value === "all" || topic.status === value)?.id ?? "");
                }}
              >{label}</button>
            ))}
          </div>
          {showCreate && (
            <form className="ts-actions ts-topic-create" onSubmit={createTopic}>
              <input aria-label="话题标题" placeholder="话题标题" value={title} maxLength={120} disabled={creating}
                onChange={(event) => setTitle(event.target.value)} required />
              <button type="submit" className="ts-primary" disabled={!title.trim() || loading || creating}>
                {creating ? "创建中…" : "创建"}
              </button>
            </form>
          )}
          {createError && <p className="ts-error" role="alert">{createError}</p>}
          {loadError && <p className="ts-error" role="alert">读取话题失败 · {loadError}</p>}
          {loading && topics.length === 0 && <p className="ts-muted" role="status">正在读取话题…</p>}
          {!loading && !loadError && visibleTopics.length === 0 && <p className="ts-muted">暂无符合条件的话题</p>}
          <ul className="ts-topic-list">
            {visibleTopics.map((topic) => (
              <li key={topic.id}>
                <button type="button" className="ts-topic-row" aria-current={activeTopicId === topic.id}
                  onClick={() => setSelectedId(topic.id)}>
                  <strong>{topic.title}</strong>
                  <span className="ts-topic-meta"><TopicBadges topic={topic} /></span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        {activeTopic && (
          <SelectedTopic
            key={activeTopic.id}
            topic={activeTopic}
            onUpdateTopic={updateTopic}
            onOpenProposal={onOpenProposal}
            onOpenCanvasGraph={onOpenCanvasGraph}
          />
        )}
      </div>
    </section>
  );
}

function authorLabel(message: TopicMessageRecord) {
  if (message.kind === "kb_pr_submitted") return "知识提案回执";
  const authority = message.provenance?.authority;
  const kind = message.provenance?.authorKind ?? message.authorKind ?? message.authorType;
  if (authority === "external_untrusted") return "外部来源";
  if (authority === "bot_relayed" || kind === "bot") return "ppeng Bot";
  if (authority === "agent_worker" || kind === "agent") return "CLI Agent";
  if (kind === "human" || kind === "user") return "负责人";
  return "系统";
}

function receiptProposalId(message: TopicMessageRecord): string | undefined {
  if (message.kind !== "kb_pr_submitted" || message.authorType !== "system" || message.authorId !== "opc-distill") return;
  return message.body.match(/^已提交知识提案 (.+?)（L2 草稿），等待负责人评审。$/)?.[1];
}

function SelectedTopic({ topic, onUpdateTopic, onOpenProposal, onOpenCanvasGraph }: {
  topic: RoomTopicRecord;
  onUpdateTopic: (topic: RoomTopicRecord) => void;
  onOpenProposal?: RoomTopicsPanelProps["onOpenProposal"];
  onOpenCanvasGraph?: RoomTopicsPanelProps["onOpenCanvasGraph"];
}) {
  const { id: topicId, roomId } = topic;
  const [detail, setDetail] = useState<TopicDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [pending, setPending] = useState<TopicAction | null>(null);
  const [body, setBody] = useState("");
  const [thinkingBots, setThinkingBots] = useState<string[]>([]);
  const [selectedConclusion, setSelectedConclusion] = useState<string | undefined>();
  const [memoryKey, setMemoryKey] = useState("");
  const [memoryValue, setMemoryValue] = useState("");
  const [cgOpen, setCgOpen] = useState(false);
  const [participantKind, setParticipantKind] = useState<ParticipantKindFilter>("all");
  const [participantQuery, setParticipantQuery] = useState("");
  const [participantsExpanded, setParticipantsExpanded] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const actionLock = useRef(false);
  const mounted = useRef(false);
  const readVersion = useRef(0);
  const lastSend = useRef<{ body: string; key: string } | null>(null);

  const refresh = useCallback(async (background = false) => {
    if (!mounted.current) return;
    const version = ++readVersion.current;
    try {
      const next = await threeSystemApi.getTopicDetail(topicId);
      if (version !== readVersion.current) return;
      if (next?.topic?.id !== topicId || !Array.isArray(next.messages)
        || !Array.isArray(next.memories) || !Array.isArray(next.participants)) {
        throw new Error("话题详情响应无效");
      }
      setDetail(next);
      setLoadError("");
      onUpdateTopic(next.topic);
    } catch (error) {
      if (version === readVersion.current && !background) setLoadError(errorMessage(error));
    }
  }, [topicId, onUpdateTopic]);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(background: boolean) {
      if (!background || !document.hidden) await refresh(background);
      if (active) timer = setTimeout(() => void poll(true), POLL_INTERVAL_MS);
    }
    void poll(false);
    return () => {
      active = false;
      mounted.current = false;
      clearTimeout(timer);
      readVersion.current++;
    };
  }, [refresh]);

  async function run(action: TopicAction, perform: () => Promise<void>) {
    if (actionLock.current) return;
    actionLock.current = true;
    setPending(action);
    setActionError("");
    try {
      await perform();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      actionLock.current = false;
      setPending(null);
    }
  }

  const participants = useMemo(() => detail?.participants ?? [], [detail?.participants]);
  const recentHandles = useMemo(() => extractRecentParticipantHandles(detail?.messages ?? []), [detail?.messages]);
  const participantsView = useMemo(() => buildTopicParticipantsView(participants, {
    kind: participantKind,
    query: participantQuery,
    expanded: participantsExpanded,
    expandOnSearch: true,
    recentHandles,
  }), [participants, participantKind, participantQuery, participantsExpanded, recentHandles]);
  const writable = topic.status !== "archived";

  function insertMention(handle: string) {
    const input = composer.current;
    if (!input || pending || !writable) return;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const token = mentionAtCaret(body, start);
    const prefix = body.slice(0, token?.start ?? start);
    const suffix = token && start === end
      ? body.slice(end).replace(/^[a-zA-Z0-9-]*/, "")
      : body.slice(end);
    const mention = `${prefix && !/\s$/.test(prefix) ? " " : ""}@${handle} `;
    const nextBody = prefix + mention + suffix;
    if (nextBody.length > MESSAGE_BODY_LIMIT) {
      setActionError(`一条消息最多 ${MESSAGE_BODY_LIMIT} 字`);
      return;
    }
    setBody(nextBody);
    input.focus();
    requestAnimationFrame(() => input.setSelectionRange(prefix.length + mention.length, prefix.length + mention.length));
  }

  function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = body.trim();
    if (!text || !writable) return;
    void run("send", async () => {
      const mentions = new Set(splitMentions(text).map((part) => part.handle));
      setThinkingBots(participants.filter((agent) => agent.kind === "ppeng_bot" && mentions.has(agent.handle.toLowerCase()))
        .map((agent) => `@${agent.handle}`));
      try {
        const send = lastSend.current?.body === text ? lastSend.current : { body: text, key: newMessageKey() };
        lastSend.current = send;
        const { message, botDispatches } = await threeSystemApi.postTopicMessage(topicId, { body: text, idempotencyKey: send.key });
        lastSend.current = null;
        setBody("");
        setDetail((current) => current && !current.messages.some((row) => row.id === message.id)
          ? { ...current, messages: [...current.messages, message].sort((left, right) => left.seq - right.seq) }
          : current);
        const failures = botDispatches?.filter((dispatch) => !dispatch.ok) ?? [];
        if (failures.length) {
          setActionError(failures.map((dispatch) => `@${dispatch.botHandle} · ${dispatch.error || "未收到回复"}`).join("；"));
        }
      } finally {
        setThinkingBots([]);
      }
      await refresh();
    });
  }

  function changeTopic(action: "resolve" | "reopen" | "retry") {
    void run(action, async () => {
      const selectedMessageId = selectedConclusion ?? topic.acceptedMessageId ?? undefined;
      const result: Awaited<ReturnType<typeof threeSystemApi.resolveTopic>> = await (
        action === "resolve" ? threeSystemApi.resolveTopic(topicId, selectedMessageId)
        : action === "reopen" ? threeSystemApi.reopenTopic(topicId)
        : threeSystemApi.retryTopicDistill(topicId)
      );
      onUpdateTopic(result.topic);
      if (action !== "retry") setSelectedConclusion(undefined);
      if (result.distillError && !result.topic.distillError) {
        setActionError(result.distillError);
      }
      await refresh();
    });
  }

  function saveMemory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = memoryKey.trim();
    if (!key || !memoryValue.trim() || !writable) return;
    void run("memory", async () => {
      await threeSystemApi.upsertTopicMemory(topicId, key, memoryValue);
      setMemoryKey("");
      setMemoryValue("");
      await refresh();
    });
  }

  return (
    <article className="ts-topic-detail" aria-label={topic.title}>
      <header className="ts-panel-head ts-row">
        <div className="ts-topic-meta ts-row">
          <h3>{topic.title}</h3>
          <TopicBadges topic={topic} />
          {topic.graphId && (onOpenCanvasGraph ? (
            <button type="button" className="ts-badge" onClick={() => onOpenCanvasGraph(topic.graphId)}>
              <code>{topic.graphId}</code>
            </button>
          ) : <code className="ts-badge">{topic.graphId}</code>)}
        </div>
        <div className="ts-actions">
          {topic.status === "open" && (
            <button type="button" disabled={Boolean(pending)} onClick={() => changeTopic("resolve")}>标记已解决</button>
          )}
          {topic.status === "resolved" && (
            <button type="button" disabled={Boolean(pending)} onClick={() => changeTopic("reopen")}>重新打开</button>
          )}
        </div>
      </header>
      {topic.distillState === "submitted" && (
        <div className="ts-receipt ts-notice" data-tone="ok" role="status">
          <span>知识提案已提交</span>
          {topic.proposalId && onOpenProposal && (
            <button type="button" onClick={() => onOpenProposal(topic.proposalId)}>去总裁信箱审阅提案</button>
          )}
        </div>
      )}
      {topic.distillState === "failed" && (
        <div className="ts-error">
          <p>自动蒸馏失败{topic.distillError && ` · ${topic.distillError}`}</p>
          <button type="button" disabled={Boolean(pending)} onClick={() => changeTopic("retry")}>重试自动蒸馏</button>
        </div>
      )}
      {loadError && (
        <div className="ts-error" role="alert">
          读取话题详情失败 · {loadError}
          <button type="button" onClick={() => void refresh()}>重新加载</button>
        </div>
      )}
      {!detail && !loadError && <p className="ts-muted" role="status">正在读取话题详情…</p>}
      {actionError && <p className="ts-error" role="alert">{actionError}</p>}
      {detail && (
        <>
          <div className="ts-topic-participants" role="group" aria-label="话题成员">
            <div className="ts-participants-toolbar">
              <div className="ts-participants-filters" role="group" aria-label="成员类型筛选">
                {PARTICIPANT_KIND_FILTERS.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    className="ts-pill"
                    aria-pressed={participantsView.kind === value}
                    onClick={() => setParticipantKind(value)}
                  >
                    {label} <span className="ts-participants-count">{participantsView.queryCounts[value]}</span>
                  </button>
                ))}
              </div>
              <input
                type="search"
                className="ts-participants-search"
                aria-label="搜索成员"
                placeholder="搜索成员 handle / 名称"
                value={participantQuery}
                onChange={(event) => setParticipantQuery(event.target.value)}
              />
              <button type="button" disabled={Boolean(pending)} onClick={() => void run("sync", async () => {
                const { error } = await threeSystemApi.syncPpengBots(roomId);
                await refresh();
                if (error) setActionError(error);
              })}>{pending === "sync" ? "同步中…" : "同步 ppeng Bot"}</button>
            </div>
            <div className="ts-participants-list ts-actions">
              {participantsView.visible.map((agent) => (
                <button
                  key={agent.agentId}
                  type="button"
                  className="ts-participant"
                  data-kind={agent.kind}
                  title={`${agent.displayName} · ${agent.online ? "在线" : "离线"}`}
                  disabled={!writable || Boolean(pending)}
                  onClick={() => insertMention(agent.handle)}
                >
                  <span className="ts-badge" data-kind={agent.kind} data-tone={agent.kind === "ppeng_bot" ? "info" : undefined}>
                    {participantKindLabel(agent.kind)}
                  </span>
                  @{agent.handle}
                </button>
              ))}
              {participantsView.emptyReason && (
                <span className="ts-muted" role="status">
                  {participantsView.emptyReason === "no_participants" ? "暂无成员"
                    : participantsView.emptyReason === "no_search_match" ? "没有匹配的成员" : "该类型下暂无成员"}
                </span>
              )}
            </div>
            <div className="ts-participants-foot ts-muted">
              <span role="status">
                显示 {participantsView.visible.length} / {participantsView.matchedCount}
                {participantsView.hasActiveFilter ? `（共 ${participantsView.totalCount}）` : ""}
                {" · "}在线 {participantsView.counts.online}
              </span>
              {participantsView.canToggleCollapse && (
                <button
                  type="button"
                  className="ts-participants-toggle"
                  aria-expanded={!participantsView.isCollapsed}
                  onClick={() => setParticipantsExpanded(!participantsExpanded)}
                >
                  {participantsView.isCollapsed ? `展开其余 ${participantsView.hiddenCount} 位` : "收起"}
                </button>
              )}
              {participantsView.hasActiveFilter && (
                <button type="button" className="ts-participants-toggle"
                  onClick={() => { setParticipantKind("all"); setParticipantQuery(""); }}>清除筛选</button>
              )}
            </div>
          </div>
          <ol className="ts-topic-messages" aria-label="话题消息">
            {detail.messages.map((message) => {
              const handle = message.authorHandle || message.provenance?.authorHandle;
              const accepted = topic.acceptedMessageId === message.id;
              const selected = selectedConclusion === message.id;
              const proposalId = receiptProposalId(message);
              const date = new Date(message.createdAt);
              return (
                <li className="ts-topic-message" key={message.id} data-accepted={accepted}>
                  <div className="ts-topic-meta ts-row">
                    <span className="ts-badge" data-authority={message.provenance?.authority}>{authorLabel(message)}</span>
                    {handle && <strong>@{handle}</strong>}
                    <time dateTime={message.createdAt}>{Number.isNaN(date.getTime()) ? message.createdAt : MESSAGE_TIME.format(date)}</time>
                    {accepted && <span className="ts-badge" data-status="accepted" data-tone="ok">★ 已采纳结论</span>}
                  </div>
                  <p className="ts-message-body ts-md-raw">{message.body}</p>
                  <div className="ts-actions">
                    {topic.status === "open" && message.authorType !== "system" && message.kind !== "kb_pr_submitted" && (
                      <button type="button" className="ts-btn" data-variant="ghost" disabled={Boolean(pending)} aria-pressed={selected}
                        onClick={() => setSelectedConclusion(selected ? undefined : message.id)}>
                        {selected ? "已选为结论" : "设为结论"}
                      </button>
                    )}
                    {proposalId && onOpenProposal && (
                      <button type="button" onClick={() => onOpenProposal(proposalId)}>查看知识提案</button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {detail.messages.length === 0 && <p className="ts-muted">这个话题还没有消息</p>}
          {writable && (
            <form className="ts-topic-composer" onSubmit={sendMessage}>
              <textarea ref={composer} rows={3} maxLength={MESSAGE_BODY_LIMIT} aria-label="话题消息" placeholder="写消息，使用 @ 提及成员"
                value={body} disabled={Boolean(pending)} onChange={(event) => setBody(event.target.value)} required />
              <div className="ts-actions">
                <select aria-label="@成员" value="" disabled={Boolean(pending) || participants.length === 0}
                  onChange={(event) => { if (event.target.value) insertMention(event.target.value); }}>
                  <option value="">@成员</option>
                  {participants.map((agent) => (
                    <option key={agent.agentId} value={agent.handle}>
                      @{agent.handle} · {agent.kind === "ppeng_bot" ? "Bot" : "CLI"}
                    </option>
                  ))}
                </select>
                <button type="submit" className="ts-primary" disabled={!body.trim() || Boolean(pending)}>
                  {pending === "send" ? "发送中…" : "发送消息"}
                </button>
              </div>
              {pending === "send" && thinkingBots.length > 0 && (
                <p className="ts-muted" role="status">{thinkingBots.join("、")} 正在思考…</p>
              )}
            </form>
          )}
          <details className="ts-topic-memory ts-details">
            <summary>共享记忆（{detail.memories.length}）</summary>
            {detail.memories.length > 0 ? (
              <dl>
                {detail.memories.map((memory) => (
                  <div key={memory.id}>
                    <dt>{memory.key}</dt>
                    <dd className="ts-message-body ts-md-raw">{memory.value}</dd>
                  </div>
                ))}
              </dl>
            ) : <p className="ts-muted">暂无共享记忆</p>}
            {writable && (
              <form className="ts-actions" onSubmit={saveMemory}>
                <input aria-label="键名" placeholder="键名" value={memoryKey} maxLength={80} disabled={Boolean(pending)}
                  onChange={(event) => setMemoryKey(event.target.value)} required />
                <input aria-label="内容" placeholder="内容" value={memoryValue} maxLength={4000} disabled={Boolean(pending)}
                  onChange={(event) => setMemoryValue(event.target.value)} required />
                <button type="submit" className="ts-primary"
                  disabled={!memoryKey.trim() || !memoryValue.trim() || Boolean(pending)}>
                  {pending === "memory" ? "写入中…" : "写入记忆"}
                </button>
              </form>
            )}
          </details>
        </>
      )}
      {topic.graphId && (
        <details className="ts-topic-cg ts-details" onToggle={(event) => setCgOpen(event.currentTarget.open)}>
          <summary>上下文图 v0.3</summary>
          {cgOpen && <TopicCgDrawer graphId={topic.graphId} topicTitle={topic.title} onProjectToCanvas={onOpenCanvasGraph} />}
        </details>
      )}
    </article>
  );
}
