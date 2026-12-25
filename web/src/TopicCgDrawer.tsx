import { useEffect, useId, useState, type FormEvent } from "react";
import type { CgBundleView, CgNodeView } from "../../src/three-system-types.ts";
import { threeSystemApi } from "./three-system-api.ts";
import "./three-system.css";

export interface TopicCgDrawerProps {
  graphId: string;
  topicTitle?: string;
  onProjectToCanvas?: (graphId: string, bundle: CgBundleView) => void;
}

const NODE_KINDS = ["decision", "fact", "constraint"] as const;
type WritableNodeKind = (typeof NODE_KINDS)[number];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "请求失败，请重试";
}

export function TopicCgDrawer(props: TopicCgDrawerProps) {
  return props.graphId ? (
    <GraphInspector key={props.graphId} {...props} />
  ) : (
    <p className="ts-muted" role="status">此话题尚未绑定上下文图</p>
  );
}

function GraphInspector({ graphId, topicTitle, onProjectToCanvas }: TopicCgDrawerProps) {
  const headingId = useId();
  const [nodes, setNodes] = useState<CgNodeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [operation, setOperation] = useState<"write" | "export" | null>(null);
  const [bundle, setBundle] = useState<CgBundleView | null>(null);
  const [kind, setKind] = useState<WritableNodeKind>("fact");
  const [content, setContent] = useState("");
  const [resourceKey, setResourceKey] = useState("");

  useEffect(() => {
    let current = true;

    async function loadNodes() {
      try {
        const result = await threeSystemApi.getCgNodes(graphId);
        if (result?.error) throw new Error(result.error);
        if (!Array.isArray(result?.nodes)) throw new Error("节点列表响应无效");
        if (current) setNodes(result.nodes);
      } catch (error) {
        if (current) {
          setNodes([]);
          setLoadError(errorMessage(error));
        }
      } finally {
        if (current) setLoading(false);
      }
    }

    void loadNodes();
    return () => { current = false; };
  }, [graphId, revision]);

  function refreshNodes() {
    setLoading(true);
    setLoadError("");
    setRevision((previous) => previous + 1);
  }

  async function writeNode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = content.trim();
    if (operation || loading || !value) return;

    setOperation("write");
    setActionError("");
    setNotice("");
    try {
      const result = await threeSystemApi.addCgNode(graphId, {
        kind,
        content: value,
        resourceKey: resourceKey.trim() || undefined,
      });
      if (!result?.node?.id) throw new Error("写入节点响应无效");
      setContent("");
      setResourceKey("");
      setBundle(null);
      setNotice("节点已写入");
      refreshNodes();
    } catch (error) {
      setActionError(`写入节点失败：${errorMessage(error)}`);
    } finally {
      setOperation(null);
    }
  }

  async function exportBundle() {
    if (operation || loading) return;

    setOperation("export");
    setActionError("");
    setNotice("");
    try {
      const result = await threeSystemApi.exportCgBundle(graphId);
      if (!Array.isArray(result?.bundle?.nodes)) throw new Error("知识包响应无效");
      setBundle(result.bundle);
    } catch (error) {
      setActionError(`导出知识包失败：${errorMessage(error)}`);
    } finally {
      setOperation(null);
    }
  }

  const busy = loading || operation !== null;
  const preview = bundle?.markdown?.trim()
    || bundle?.nodes.slice(0, 6).map((node) => `[${node.kind}] ${node.content}`).join("\n\n");

  return (
    <section className="ts-cg-drawer" aria-labelledby={headingId}>
      <header className="ts-cg-head">
        <div>
          <h3 id={headingId}>{topicTitle || "上下文图 v0.3"}</h3>
          <code className="ts-muted">{graphId}</code>
        </div>
        <div className="ts-actions">
          <button type="button" disabled={busy} onClick={refreshNodes}>
            {loadError ? "重试读取" : "刷新节点"}
          </button>
          <button type="button" disabled={busy} onClick={() => void exportBundle()}>
            {operation === "export" ? "正在导出…" : "导出活跃知识包"}
          </button>
        </div>
      </header>

      {loading && <p className="ts-muted" role="status">正在读取上下文图…</p>}
      {loadError && <p className="ts-error" role="alert">无法读取上下文图：{loadError}</p>}
      {!loading && !loadError && nodes.length === 0 && <p className="ts-muted">此图暂无节点</p>}
      {nodes.length > 0 && (
        <ul className="ts-cg-node-list" aria-label="上下文图节点" aria-busy={loading}>
          {nodes.map((node) => (
            <li className="ts-cg-node" key={node.id}>
              <div className="ts-actions">
                <span className="ts-badge">{node.kind}</span>
                {node.authority && <span className="ts-badge" data-authority={node.authority}>{node.authority}</span>}
                {node.version !== undefined && <span className="ts-badge">v{node.version}</span>}
                {node.status && <span className="ts-badge">{node.status}</span>}
                {node.resourceKey && <code className="ts-muted">{node.resourceKey}</code>}
              </div>
              <p className="ts-cg-node-content">{node.content}</p>
            </li>
          ))}
        </ul>
      )}

      <form className="ts-cg-form" onSubmit={(event) => void writeNode(event)}>
        <label>
          节点类型
          <select value={kind} disabled={operation === "write"} onChange={(event) => setKind(event.target.value as WritableNodeKind)}>
            {NODE_KINDS.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <label>
          内容
          <textarea rows={3} value={content} required disabled={operation === "write"} onChange={(event) => setContent(event.target.value)} />
        </label>
        <label>
          资源键（选填）
          <input value={resourceKey} disabled={operation === "write"} onChange={(event) => setResourceKey(event.target.value)} />
        </label>
        <div className="ts-actions">
          <button type="submit" className="ts-primary" disabled={busy || !content.trim()}>
            {operation === "write" ? "正在写入…" : "写入节点"}
          </button>
          {notice && <p className="ts-muted" role="status">{notice}</p>}
        </div>
      </form>

      {actionError && <p className="ts-error" role="alert">{actionError}</p>}
      {bundle && (
        <section className="ts-cg-bundle" aria-label="活跃知识包预览">
          <div className="ts-actions">
            <p role="status">已导出 {bundle.nodeCount} 个活跃节点</p>
            {onProjectToCanvas && (
              <button type="button" disabled={busy} onClick={() => onProjectToCanvas(graphId, bundle)}>
                投影到画布
              </button>
            )}
          </div>
          {preview && (
            <pre className="ts-cg-preview">{preview.slice(0, 4000)}{preview.length > 4000 ? "…" : ""}</pre>
          )}
        </section>
      )}
    </section>
  );
}
