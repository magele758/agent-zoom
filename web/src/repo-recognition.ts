import type { AvailableRepoOption, IntakeSessionView, IntakeSendInput, TaskPipelineMetadata } from "../../src/execution-pipeline-types.ts";

export function repoRecognitionMessage(
  task: { id: string; title: string; description?: string | null },
  repos: AvailableRepoOption[],
  hint: string,
  id: string,
): IntakeSendInput {
  const lines = [
    "请根据任务内容重新判断应在哪个自有仓库实现。区分要修改的项目与任务里引用的工具。",
    '请返回 {"reply":"仓库：已登记的完整仓库名\\n判断依据","proposal":null}。无法唯一确定时，在 reply 里问一个具体问题。',
    `任务标题：${task.title.trim().slice(0, 220)}`,
    `任务摘要：${(task.description ?? "").trim().slice(0, 520)}`,
    hint.trim() ? `用户补充：${hint.trim().slice(0, 240)}` : "",
    "可选仓库：",
  ].filter(Boolean);
  let text = lines.join("\n");
  for (const repo of repos) {
    const entry = ` ${repo.name}`;
    if (text.length + entry.length <= 2000) text += entry;
  }
  return { id, sessionKey: `repo-lookup/${task.id}`.slice(0, 120), preferredProvider: "agent_home", text };
}

export function readRepoRecommendation(session: IntakeSessionView, id: string, repos: AvailableRepoOption[]) {
  const turn = session.turns.find((item) => item.id === id);
  if (!turn || turn.status !== "answered") throw new Error(turn?.error || "Bot 尚未返回识别结果，请重试。");
  if (turn.providerUsed !== "agent_home" || turn.fallbackReason) {
    throw new Error("Agent Home 本次未能答复。可重试，或从已登记仓库中手动选择。");
  }
  const reply = turn.reply.trim();
  const [header, ...rest] = reply.split(/\r?\n/);
  const name = /^仓库\s*[：:]\s*(.+)$/.exec(header)?.[1]?.trim().toLowerCase();
  if (!name) return { repo: null, reason: reply || "请补充这项任务要修改的模块。", botName: turn.botName };
  const matches = repos.filter((r) => r.name.toLowerCase() === name || r.remoteSlug?.toLowerCase() === name);
  if (matches.length !== 1 || rest.some((line) => /^仓库\s*[：:]/.test(line.trim()))) {
    return { repo: null, reason: "Bot 给出的仓库无法唯一对应到已登记目录。请补充项目线索后重试。", botName: turn.botName };
  }
  return { repo: matches[0], reason: rest.join("\n").trim(), botName: turn.botName };
}

export function repoRecommendationPatch(repo: AvailableRepoOption, pipeline: TaskPipelineMetadata) {
  return {
    project: repo.name,
    herdrFlow: { ...pipeline.herdrFlow, cwd: repo.repoPath },
    formation: pipeline.formation,
    targetHost: pipeline.targetHost,
  };
}
