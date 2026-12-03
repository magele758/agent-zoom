import { useState } from "react";
import type { AvailableRepoOption, IntakeSessionView } from "../../src/execution-pipeline-types";
import { request } from "./api";
import { readRepoRecommendation, repoRecognitionMessage } from "./repo-recognition";

interface Props {
  task: { id: string; title: string; description?: string | null; project: string };
  repos: AvailableRepoOption[];
  cwd: string;
  busy: boolean;
  dispatched: boolean;
  onApply: (repo: AvailableRepoOption) => Promise<boolean>;
}

export function RepoRecognition({ task, repos, cwd, busy, dispatched, onApply }: Props) {
  const [pending, setPending] = useState(false);
  const [hint, setHint] = useState("");
  const [result, setResult] = useState<ReturnType<typeof readRepoRecommendation> | null>(null);
  const [error, setError] = useState("");
  const suggested = result?.repo;
  const current = suggested && repos.find((repo) => repo.repoPath === suggested.repoPath && repo.name === suggested.name);
  const matchesCurrent = current?.repoPath === cwd.trim() && current.name === task.project;

  async function recognize() {
    setPending(true);
    setResult(null);
    setError("");
    try {
      const id = crypto.randomUUID();
      const response = await request<IntakeSessionView>("/api/opc/intake/messages", {
        method: "POST",
        body: JSON.stringify(repoRecognitionMessage(task, repos, hint, id)),
      });
      setResult(readRepoRecommendation(response, id, repos));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Bot 识别失败，请重试。");
    } finally {
      setPending(false);
    }
  }

  return <div className="ewb-repo-lookup">
    <div className="ewb-repo-lookup-actions">
      <button type="button" disabled={busy || pending || !repos.length} onClick={() => void recognize()}>
        {pending ? "Bot 识别中…" : "让 Bot 重新识别"}
      </button>
    </div>
    <div className="ewb-repo-lookup-result" aria-live="polite">
      {pending && <p>Agent Home 正在根据任务标题和摘要比对仓库…</p>}
      {!repos.length && <p>暂无已登记仓库可供比对。</p>}
      {error && <p role="alert">{error}</p>}
      {result && <div className="ewb-repo-suggestion">
        <strong>{current ? `${result.botName} 建议使用 ${current.name}` : "需要补充仓库线索"}</strong>
        {current && <code>{current.repoPath}</code>}
        {result.reason && <p>{result.reason}</p>}
        {current && (matchesCurrent ? <span>与当前目标一致</span> : <div className="ewb-repo-lookup-actions">
          <button type="button" className="ewb-btn-forest" disabled={busy} onClick={async () => {
            if (!await onApply(current)) setError("保存目录失败，请重试。");
          }}>采用此目录</button>
          {dispatched && <span>下次派发时生效</span>}
        </div>)}
      </div>}
    </div>
    {(result || error || hint) && <input className="ewb-repo-hint" aria-label="补充项目线索" placeholder="补充项目或模块线索后可重新识别"
      maxLength={240} value={hint} disabled={pending || busy} onChange={(event) => setHint(event.target.value)} />}
  </div>;
}
