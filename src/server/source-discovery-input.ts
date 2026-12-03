import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { listJournalDays, readJournalDay } from "./company-journal.ts";

export type DiscoveryEvidence = { id: string; reference: string; text: string };
export type DiscoveryRepo = { repo: string; path: string; files: readonly string[] };

const exec = promisify(execFile);
const gitMaxBytes = 256 * 1024;
const repoName = /^[\w-]+\/[\w.-]+$/;
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const privateSegment = /^(?:\.|secrets?(?:[._-]|$)|credentials?(?:[._-]|$)|private(?:[._-]|$)|id_(?:rsa|ecdsa|ed25519|dsa)(?:[._-]|$))/i;
const privateExtension = /\.(?:key|pem|pfx|p12|jks|keystore)$/i;

async function git(directory: string, ...args: string[]) {
  const result = await exec("git", ["--literal-pathspecs", "-C", directory, ...args], {
    encoding: "buffer",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    timeout: 10_000,
    maxBuffer: gitMaxBytes,
  });
  return result.stdout;
}

function originName(raw: string): string | null {
  if (raw.startsWith("git@github.com:")) {
    return raw.slice("git@github.com:".length).replace(/\/$/, "").replace(/\.git$/, "").toLowerCase();
  }
  try {
    const url = new URL(raw);
    if (url.hostname !== "github.com" || !["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;
    return url.pathname.replace(/^\/|\/$/g, "").replace(/\.git$/, "").toLowerCase();
  } catch {
    return null;
  }
}

function limitText(text: string, max: number): string {
  return text.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

function safeEvidenceFile(file: string): boolean {
  return file.length <= 180 && file.split("/").every(segment =>
    /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]*$/u.test(segment) &&
    !privateSegment.test(segment) && !privateExtension.test(segment));
}

export async function readDiscoveryRepo(repo: DiscoveryRepo): Promise<DiscoveryEvidence[]> {
  const name = repo.repo.toLowerCase();
  if (!repoName.test(name) || /\/\.{1,2}$/.test(name)) throw new Error("资料仓库必须使用 GitHub owner/repo 格式");
  const files = [...new Set(repo.files)];
  if (!files.every(safeEvidenceFile)) throw new Error(`资料仓库 ${name} 包含不允许的文件路径`);

  let directory: string;
  let head: string;
  try {
    directory = await realpath(repo.path);
    const topLevel = (await git(directory, "rev-parse", "--show-toplevel")).toString().trimEnd();
    const origin = (await git(directory, "config", "--local", "--get", "remote.origin.url")).toString().trim();
    if (await realpath(topLevel) !== directory || originName(origin) !== name) throw new Error();
    head = (await git(directory, "rev-parse", "--verify", "HEAD^{commit}")).toString().trim();
    if (!sha.test(head)) throw new Error();
  } catch {
    throw new Error(`无法确认资料仓库 ${name} 的本地工作树、GitHub 来源或 HEAD`);
  }

  const evidence: DiscoveryEvidence[] = [];
  for (const file of files) {
    try {
      const entry = (await git(directory, "ls-tree", "-l", "-z", head, "--", file)).toString();
      const match = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\t([^\0]+)\0$/.exec(entry);
      if (!match || !sha.test(match[1]) || Number(match[2]) > gitMaxBytes || match[3] !== file) throw new Error();
      const blob = await git(directory, "cat-file", "blob", match[1]);
      if (blob.includes(0)) throw new Error();
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(blob);
      const text = limitText(contents, 3500);
      if (!text) continue;
      const reference = `https://github.com/${name}/blob/${head}/${file.split("/").map(encodeURIComponent).join("/")}`;
      if (reference.length > 360) throw new Error();
      evidence.push({
        id: `repo:${createHash("sha256").update(`${name}:${file}`).digest("hex")}`,
        reference,
        text,
      });
    } catch {
      throw new Error(`无法读取资料仓库 ${name} 的已提交文本文件 ${file}`);
    }
  }
  return evidence;
}

export async function readDiscoveryJournal(root: string, days: number, terms: readonly string[]): Promise<DiscoveryEvidence[]> {
  const { available, days: dates } = await listJournalDays(root);
  if (!available) throw new Error("无法读取本机 daily-review-learning 目录");
  const matches = terms.map(term => term.trim().toLowerCase()).filter(Boolean);
  const evidence: DiscoveryEvidence[] = [];
  if (!matches.length) return evidence;
  const dayLimit = Math.min(30, Math.max(0, Math.floor(days)));
  for (const day of dates.slice(0, dayLimit)) {
    const { excerpts } = await readJournalDay(root, day);
    for (const excerpt of excerpts) {
      const searchable = excerpt.body.toLowerCase();
      const matchPositions = matches.map(term => searchable.indexOf(term)).filter(index => index >= 0);
      if (!matchPositions.length) continue;
      const matchPosition = Math.min(...matchPositions);
      const start = matchPosition >= 1400 ? matchPosition - 300 : 0;
      const text = excerpt.body.slice(start).replace(/^[\uDC00-\uDFFF]/, "");
      evidence.push({
        id: `journal:${excerpt.id}`,
        reference: `daily-review-learning/${day}.md#L${excerpt.line}`,
        text: limitText(text, 1600),
      });
      if (evidence.length >= 12) return evidence;
    }
  }
  return evidence;
}
