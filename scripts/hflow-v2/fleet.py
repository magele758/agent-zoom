"""Zero-daemon multi-machine fleet: SSH probe, tmux exec, ubuntu2 bare-git hub.

Stdlib-only Python 3.10+. Imports ``contracts`` both as a package module and as a
flat module so the same source can be embedded into ``~/.local/bin/hflow``.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import fnmatch
import os
import re
import shlex
import socket
import subprocess
from typing import Any, Callable, Sequence

try:
    from .contracts import FleetNode
except ImportError:  # flat import / single-file embed
    from contracts import FleetNode

SSH_BASE_OPTS: tuple[str, ...] = (
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "StrictHostKeyChecking=accept-new",
)

DEFAULT_SKIP_PATTERNS: tuple[str, ...] = (
    "jms",
    "cqjump",
    "cq21",
    "*-remote",
    "*-jump",
    "github.com",
    "gitlab.com",
    "git.*",
)

KNOWN_CLIS: tuple[str, ...] = ("codex", "claude", "agy", "grok", "omp", "cursor-agent")

_SLUG_UNSAFE = re.compile(r"[^A-Za-z0-9._-]+")
_SAFE_PIECE = re.compile(r"^[A-Za-z0-9._-]+$")
_SAFE_HUB_BASE = re.compile(r"^~(?:/[A-Za-z0-9._-]+)+$|^/(?:[A-Za-z0-9._-]+/?)+$")

RunCmd = Callable[..., Any]

_PROBE_TEMPLATE = r"""set +e
os=$(uname -s 2>/dev/null || echo unknown)
printf '%s\n' "OS=$os"
if [ "$os" = "Darwin" ]; then
  printf '%s\n' "NCPU=$(sysctl -n hw.ncpu 2>/dev/null)"
  printf '%s\n' "LOAD1=$(sysctl -n vm.loadavg 2>/dev/null | awk '{gsub(/[{}]/, "", $0); print $1}')"
  pages=$(vm_stat 2>/dev/null | awk '/Pages free/ {gsub(/\./, "", $3); print $3}')
  psize=$(sysctl -n hw.pagesize 2>/dev/null || echo 4096)
  if [ -n "$pages" ] && [ -n "$psize" ]; then
    printf '%s\n' "MEM_MB=$((pages * psize / 1024 / 1024))"
  fi
else
  printf '%s\n' "NCPU=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"
  printf '%s\n' "LOAD1=$(awk '{print $1}' /proc/loadavg 2>/dev/null)"
  printf '%s\n' "MEM_MB=$(awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null)"
fi
if command -v hc >/dev/null 2>&1; then printf '%s\n' "HC=yes"; else printf '%s\n' "HC=no"; fi
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,utilization.gpu,memory.free --format=csv,noheader,nounits 2>/dev/null \
    | while IFS= read -r line; do
        [ -n "$line" ] && printf '%s\n' "GPU=$line"
      done
fi
for c in __CLIS__; do
  if command -v "$c" >/dev/null 2>&1; then printf '%s\n' "CLI=$c"; fi
done
if command -v tmux >/dev/null 2>&1; then
  tmux ls -F '#{session_name}' 2>/dev/null | while IFS= read -r s; do
    case "$s" in
      hf-*) printf '%s\n' "TMUX=$s" ;;
    esac
  done
fi
if [ -d "$HOME/opc-git-hub" ] && [ -w "$HOME/opc-git-hub" ]; then
  printf '%s\n' "GIT_HUB=yes"
else
  printf '%s\n' "GIT_HUB=no"
fi
printf '%s\n' "PROBE_OK=1"
exit 0
"""

PROBE_SCRIPT = _PROBE_TEMPLATE.replace("__CLIS__", " ".join(KNOWN_CLIS))


def _default_run_cmd(argv: Sequence[str], timeout: int | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(argv),
        capture_output=True,
        text=True,
        timeout=timeout,
        stdin=subprocess.DEVNULL,
    )


def _call(run_cmd: RunCmd | None, argv: Sequence[str], timeout: int | None) -> Any:
    fn = run_cmd or _default_run_cmd
    try:
        return fn(list(argv), timeout=timeout)
    except TypeError as exc:
        if "timeout" not in str(exc):
            raise
        return fn(list(argv))


def _proc_fields(proc: Any) -> tuple[int, str, str]:
    code = int(getattr(proc, "returncode", 1) if proc is not None else 1)
    stdout = getattr(proc, "stdout", "") if proc is not None else ""
    stderr = getattr(proc, "stderr", "") if proc is not None else ""
    return code, stdout or "", stderr or ""


def _ssh_argv(host: str, remote_cmd: str) -> list[str]:
    return ["ssh", *SSH_BASE_OPTS, host, remote_cmd]


def _scp_argv(source: str, target: str) -> list[str]:
    return ["scp", *SSH_BASE_OPTS, source, target]


def _safe_piece(value: str, fallback: str = "x") -> str:
    text = (value or "").strip()
    if _SAFE_PIECE.fullmatch(text):
        return text
    cleaned = _SLUG_UNSAFE.sub("-", text).strip("-._")
    return cleaned or fallback


def _is_wildcard_alias(alias: str) -> bool:
    return "*" in alias or "?" in alias


def _skip_alias(alias: str, patterns: Sequence[str]) -> bool:
    if _is_wildcard_alias(alias):
        return True
    lowered = alias.lower()
    for pattern in patterns:
        pat = pattern.lower()
        if fnmatch_alias(alias, pattern) or fnmatch_alias(lowered, pat):
            return True
    return False


def fnmatch_alias(name: str, pattern: str) -> bool:
    return fnmatch.fnmatchcase(name, pattern)


def _tokenize_config_line(line: str) -> list[str]:
    try:
        return shlex.split(line, comments=True, posix=True)
    except ValueError:
        stripped = line.split("#", 1)[0].strip()
        return stripped.split() if stripped else []


def _split_key(tokens: list[str]) -> tuple[str, list[str]]:
    head = tokens[0]
    if "=" in head:
        key, value = head.split("=", 1)
        rest = [value] if value else []
        return key.lower(), [*rest, *tokens[1:]]
    return head.lower(), tokens[1:]


def parse_ssh_config(
    config_path: str | None = None,
    skip_patterns: Sequence[str] | None = None,
) -> list[dict[str, str]]:
    """Parse compute-host blocks from an OpenSSH config.

    Wildcard aliases (``*`` / ``?``), company jump hosts (``jms``, ``cqjump``),
    and tmux jump aliases (``*-remote``) are skipped. ``skip_patterns`` replaces
    the default alias filters; wildcard aliases are always skipped.
    """
    path = os.path.expanduser(config_path or "~/.ssh/config")
    patterns = tuple(DEFAULT_SKIP_PATTERNS if skip_patterns is None else skip_patterns)
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        return []

    hosts: list[dict[str, str]] = []
    aliases: list[str] = []
    props: dict[str, str] = {}
    skipping = False

    def flush() -> None:
        nonlocal aliases, props, skipping
        if not skipping:
            for alias in aliases:
                if _skip_alias(alias, patterns):
                    continue
                hosts.append(
                    {
                        "host": alias,
                        "hostname": props.get("hostname", alias),
                        "user": props.get("user", ""),
                        "port": props.get("port", "22"),
                    }
                )
        aliases = []
        props = {}
        skipping = False

    for raw in text.splitlines():
        tokens = _tokenize_config_line(raw.strip())
        if not tokens:
            continue
        key, values = _split_key(tokens)
        if key == "host":
            flush()
            aliases = [item for item in values if item]
            skipping = bool(aliases) and all(_is_wildcard_alias(item) for item in aliases)
            continue
        if key == "match":
            flush()
            skipping = True
            aliases = []
            continue
        if skipping or not aliases:
            continue
        if key == "hostname" and values:
            props["hostname"] = values[0]
        elif key == "user" and values:
            props["user"] = values[0]
        elif key == "port" and values:
            props["port"] = values[0]
    flush()
    return hosts


def _parse_gpu_line(line: str) -> dict[str, Any]:
    parts = [part.strip() for part in line.split(",")]
    gpu: dict[str, Any] = {"name": parts[0] if parts and parts[0] else line.strip(), "utilPct": None}
    if len(parts) >= 2 and parts[1]:
        try:
            gpu["utilPct"] = int(float(parts[1]))
        except ValueError:
            gpu["utilPct"] = None
    if len(parts) >= 3 and parts[2]:
        try:
            gpu["memoryMb"] = int(float(parts[2]))
        except ValueError:
            pass
    return gpu


def _parse_probe_output(stdout: str) -> dict[str, Any]:
    parsed: dict[str, Any] = {
        "os": "linux",
        "ncpu": None,
        "load1": None,
        "mem": None,
        "hc": False,
        "gpus": [],
        "clis": [],
        "tmux": [],
        "git_hub": False,
        "ok": False,
    }
    known = set(KNOWN_CLIS)
    for raw in stdout.splitlines():
        if "=" not in raw:
            continue
        key, value = raw.split("=", 1)
        key = key.strip()
        value = value.strip()
        if key == "OS" and value:
            parsed["os"] = value.lower()
        elif key == "NCPU" and value:
            try:
                parsed["ncpu"] = int(float(value))
            except ValueError:
                pass
        elif key == "LOAD1" and value:
            try:
                parsed["load1"] = float(value.split()[0])
            except ValueError:
                pass
        elif key == "MEM_MB" and value:
            try:
                parsed["mem"] = int(float(value))
            except ValueError:
                pass
        elif key == "HC":
            parsed["hc"] = value.lower() in {"yes", "1", "true"}
        elif key == "GPU" and value:
            parsed["gpus"].append(_parse_gpu_line(value))
        elif key == "CLI" and value in known and value not in parsed["clis"]:
            parsed["clis"].append(value)
        elif key == "TMUX" and value.startswith("hf-") and value not in parsed["tmux"]:
            parsed["tmux"].append(value)
        elif key == "GIT_HUB":
            parsed["git_hub"] = value.lower() in {"yes", "1", "true"}
        elif key == "PROBE_OK" and value == "1":
            parsed["ok"] = True
    return parsed


def _executor_kind(is_local: bool, os_name: str, hc_available: bool) -> str:
    if is_local and os_name.lower() in {"darwin", "macos"} and hc_available:
        return "herdr"
    return "ssh_tmux"


def _offline_node(host_alias: str, hostname: str | None, is_local: bool) -> FleetNode:
    alias = host_alias or ("local" if is_local else "unknown")
    return FleetNode(
        id=alias,
        host_alias=alias,
        hostname=hostname,
        is_local=is_local,
        online=False,
        executor_kind="ssh_tmux",
    )


def probe_node(
    host_alias: str,
    *,
    hostname: str | None = None,
    is_local: bool = False,
    timeout: int = 6,
    run_cmd: RunCmd | None = None,
) -> FleetNode:
    """Probe one node with a single shell command (direct locally, SSH remotely)."""
    fallback = _offline_node(host_alias, hostname, is_local)
    local_script = 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\n' + PROBE_SCRIPT
    argv = ["bash", "-c", local_script] if is_local else _ssh_argv(host_alias, PROBE_SCRIPT)
    try:
        proc = _call(run_cmd, argv, timeout)
    except (OSError, subprocess.SubprocessError, TimeoutError):
        return fallback
    except Exception:
        return fallback
    if proc is None:
        return fallback
    code, stdout, _stderr = _proc_fields(proc)
    parsed = _parse_probe_output(stdout)
    if not parsed["ok"] and code != 0:
        return fallback
    if not parsed["ok"] and "OS=" not in stdout:
        return fallback
    os_name = str(parsed["os"] or "linux")
    return FleetNode(
        id=fallback.id,
        host_alias=fallback.host_alias,
        hostname=hostname,
        os=os_name,
        is_local=is_local,
        online=True,
        executor_kind=_executor_kind(is_local, os_name, bool(parsed["hc"])),
        load1=parsed["load1"],
        ncpu=parsed["ncpu"],
        mem_free_mb=parsed["mem"],
        gpus=list(parsed["gpus"]),
        available_clis=list(parsed["clis"]),
        active_jobs=len(parsed["tmux"]),
        git_hub_ready=bool(parsed["git_hub"]),
    )


def probe_fleet(
    ssh_config_path: str | None = None,
    include_local: bool = True,
    max_workers: int = 6,
    run_cmd: RunCmd | None = None,
) -> list[FleetNode]:
    """Probe the local machine and every configured SSH host concurrently."""
    jobs: list[tuple[str, str | None, bool]] = []
    if include_local:
        try:
            local_name = socket.gethostname() or None
        except OSError:
            local_name = None
        jobs.append(("local", local_name, True))
    for entry in parse_ssh_config(ssh_config_path):
        jobs.append((entry["host"], entry.get("hostname") or None, False))
    if not jobs:
        return []

    def _one(item: tuple[str, str | None, bool]) -> FleetNode:
        alias, host_name, is_local = item
        return probe_node(alias, hostname=host_name, is_local=is_local, run_cmd=run_cmd)

    workers = max(1, int(max_workers))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(_one, jobs))


def _normalized_load(node: FleetNode) -> float:
    load = float(node.load1 or 0.0)
    cpus = int(node.ncpu or 0)
    if cpus > 0:
        return load / cpus
    return load


def _rank_key(node: FleetNode, required_cli: str | None) -> tuple[float, int, int, str]:
    primary = round(node.active_jobs * 2 + _normalized_load(node), 6)
    clis = set(node.available_clis or [])
    if required_cli:
        cli_rank = 0 if required_cli in clis else 1
    else:
        cli_rank = 0 if clis else 1
    herdr_rank = 0 if node.is_local and node.executor_kind == "herdr" else 1
    return (primary, cli_rank, herdr_rank, node.host_alias)


def _eligible(node: FleetNode, required_cli: str | None, need_gpu: bool, exclude: set[str]) -> bool:
    if not node.online:
        return False
    if node.host_alias in exclude or node.id in exclude:
        return False
    if required_cli and required_cli not in (node.available_clis or []):
        return False
    if need_gpu and not node.gpus:
        return False
    return True


def select_node(
    nodes: list[FleetNode],
    *,
    preferred_host: str = "auto",
    required_cli: str | None = None,
    need_gpu: bool = False,
    exclude_hosts: set[str] | None = None,
) -> FleetNode | None:
    """Pick an online node. Explicit aliases pin; ``auto``/``local`` score the pool."""
    exclude = set(exclude_hosts or ())
    pref = (preferred_host or "auto").strip()
    pref_key = pref.lower()
    if pref_key == "local":
        pool = [node for node in nodes if node.is_local and _eligible(node, required_cli, need_gpu, exclude)]
    elif pref_key != "auto":
        matched = [node for node in nodes if node.host_alias == pref or node.id == pref]
        pool = [node for node in matched if _eligible(node, required_cli, need_gpu, exclude)]
        if not pool:
            return None
    else:
        pool = [node for node in nodes if _eligible(node, required_cli, need_gpu, exclude)]
    if not pool:
        return None
    return min(pool, key=lambda node: _rank_key(node, required_cli))


class GitBranchHub:
    """Bare-repo branch hub on ``ubuntu2:~/opc-git-hub``, with origin fallback."""

    def __init__(self, hub_host: str = "ubuntu2", hub_base: str = "~/opc-git-hub", run_cmd: RunCmd | None = None):
        self.hub_host = hub_host
        self.hub_base = hub_base.rstrip("/") or "~/opc-git-hub"
        self._run_cmd = run_cmd

    def _run(self, argv: Sequence[str], timeout: int) -> Any:
        return _call(self._run_cmd, argv, timeout)

    def repo_slug(self, repo_path_or_name: str) -> str:
        raw = (repo_path_or_name or "").strip().replace("\\", "/").rstrip("/")
        base = raw.split("/")[-1] if raw else ""
        if base.endswith(".git"):
            base = base[: -len(".git")]
        slug = _SLUG_UNSAFE.sub("-", base).strip("-._")
        slug = re.sub(r"-{2,}", "-", slug)
        if not slug or slug in {".", ".."}:
            return "repo"
        return slug

    def bare_remote_url(self, slug: str) -> str:
        safe = self.repo_slug(slug)
        return f"ssh://{self.hub_host}/{self.hub_base}/{safe}.git"

    def check_hub_reachable(self) -> bool:
        try:
            proc = self._run(_ssh_argv(self.hub_host, "echo hub-ok"), timeout=8)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception):
            return False
        if proc is None:
            return False
        code, stdout, _stderr = _proc_fields(proc)
        return code == 0 and "hub-ok" in stdout

    def _validated_base(self) -> str | None:
        base = self.hub_base.rstrip("/")
        if not _SAFE_HUB_BASE.fullmatch(base):
            return None
        return base

    def ensure_bare_repo(self, slug: str) -> tuple[bool, str]:
        safe = self.repo_slug(slug)
        url = self.bare_remote_url(safe)
        base = self._validated_base()
        if base is None:
            return False, "unsafe hub_base"
        if not self.check_hub_reachable():
            return False, f"hub {self.hub_host} unreachable"
        bare = f"{base}/{safe}.git"
        script = f"mkdir -p {base} && (test -d {bare} || git init --bare {bare})"
        try:
            proc = self._run(_ssh_argv(self.hub_host, script), timeout=30)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
            return False, str(exc)
        if proc is None:
            return False, f"hub {self.hub_host} unreachable"
        code, stdout, stderr = _proc_fields(proc)
        if code != 0:
            return False, (stderr or stdout or "git init --bare failed").strip()
        return True, url

    def _push_origin(self, local_repo: str, branch: str, base_ref: str, error: str = "") -> dict[str, Any]:
        refspec = f"{base_ref}:refs/heads/{branch}"
        try:
            proc = self._run(["git", "-C", local_repo, "push", "origin", refspec], timeout=120)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
            return {
                "ok": False,
                "remote": "origin",
                "branch": branch,
                "fallback_origin": True,
                "error": str(exc) or error,
            }
        if proc is None:
            return {"ok": False, "remote": "origin", "branch": branch, "fallback_origin": True, "error": error or "origin push failed"}
        code, stdout, stderr = _proc_fields(proc)
        return {
            "ok": code == 0,
            "remote": "origin",
            "branch": branch,
            "fallback_origin": True,
            "error": "" if code == 0 else (stderr or stdout or error).strip(),
        }

    def push_base_branch(
        self,
        local_repo: str,
        slug: str,
        task_id: str,
        base_ref: str = "HEAD",
    ) -> dict[str, Any]:
        task = _safe_piece(task_id, "task")
        branch = f"opc/{task}/base"
        ok, info = self.ensure_bare_repo(slug)
        if not ok:
            return self._push_origin(local_repo, branch, base_ref, error=info)
        refspec = f"{base_ref}:refs/heads/{branch}"
        try:
            proc = self._run(["git", "-C", local_repo, "push", info, refspec], timeout=120)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
            return {"ok": False, "remote": info, "branch": branch, "fallback_origin": False, "error": str(exc)}
        if proc is None:
            return self._push_origin(local_repo, branch, base_ref, error="hub push failed")
        code, stdout, stderr = _proc_fields(proc)
        if code != 0:
            return {
                "ok": False,
                "remote": info,
                "branch": branch,
                "fallback_origin": False,
                "error": (stderr or stdout or "git push failed").strip(),
            }
        return {"ok": True, "remote": info, "branch": branch, "fallback_origin": False, "error": ""}

    def prepare_remote_worktree(
        self,
        host: str,
        remote_url: str,
        slug: str,
        task_id: str,
        worker_name: str,
        base_branch: str,
    ) -> dict[str, Any]:
        safe_slug = self.repo_slug(slug)
        task = _safe_piece(task_id, "task")
        worker = _safe_piece(worker_name, "worker")
        branch = f"opc/{task}/{worker}"
        rel = f".opc-worktrees/{safe_slug}/{task}-{worker}"
        worktree = f"~/{rel}"
        script = "\n".join(
            [
                "set -eu",
                f"dest=\"$HOME/{rel}\"",
                'mkdir -p "$(dirname "$dest")"',
                'if [ ! -d "$dest/.git" ]; then',
                f"  git clone {shlex.quote(remote_url)} \"$dest\"",
                "fi",
                f"git -C \"$dest\" fetch --prune {shlex.quote(remote_url)} {shlex.quote(base_branch)}",
                f"git -C \"$dest\" checkout -B {shlex.quote(branch)} FETCH_HEAD",
                'printf \'%s\\n\' "$dest"',
            ]
        )
        try:
            proc = self._run(_ssh_argv(host, script), timeout=180)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
            return {"ok": False, "host": host, "worktree": worktree, "branch": branch, "error": str(exc)}
        if proc is None:
            return {"ok": False, "host": host, "worktree": worktree, "branch": branch, "error": "ssh failed"}
        code, stdout, stderr = _proc_fields(proc)
        return {
            "ok": code == 0,
            "host": host,
            "worktree": worktree,
            "branch": branch,
            "remote_url": remote_url,
            "base_branch": base_branch,
            "path": stdout.strip().splitlines()[-1] if stdout.strip() else worktree,
            "error": "" if code == 0 else (stderr or stdout).strip(),
        }

    def fetch_worker_branch(self, local_repo: str, remote_url: str, branch: str) -> bool:
        try:
            proc = self._run(["git", "-C", local_repo, "fetch", remote_url, branch], timeout=120)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception):
            return False
        if proc is None:
            return False
        code, _stdout, _stderr = _proc_fields(proc)
        return code == 0

    def cleanup_task_branches(
        self,
        slug: str,
        task_id: str,
        remote_hosts: list[tuple[str, str]] | None = None,
    ) -> dict[str, Any]:
        safe_slug = self.repo_slug(slug)
        task = _safe_piece(task_id, "task")
        errors: list[str] = []
        removed: list[str] = []
        base = self._validated_base()
        if base is None:
            errors.append("unsafe hub_base")
        else:
            bare = f"{base}/{safe_slug}.git"
            prefix = f"opc/{task}"
            script = "\n".join(
                [
                    "set +e",
                    (
                        "git --git-dir="
                        + bare
                        + " for-each-ref --format='%(refname:short)' refs/heads | while IFS= read -r b; do"
                    ),
                    '  case "$b" in',
                    f"    {prefix}|{prefix}/*)",
                    f"      git --git-dir={bare} branch -D \"$b\" || true",
                    "      ;;",
                    "  esac",
                    "done",
                    f'for d in "$HOME"/.opc-worktrees/{safe_slug}/{task}-*; do',
                    '  [ -e "$d" ] || continue',
                    '  rm -rf "$d"',
                    "done",
                ]
            )
            try:
                proc = self._run(_ssh_argv(self.hub_host, script), timeout=60)
            except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
                proc = None
                errors.append(str(exc))
            if proc is None and not errors:
                errors.append(f"hub {self.hub_host} cleanup failed")
            elif proc is not None:
                code, _stdout, stderr = _proc_fields(proc)
                if code != 0:
                    errors.append((stderr or "hub cleanup failed").strip())
            removed.append(f"~/.opc-worktrees/{safe_slug}/{task}-*")

        for host, worker_name in remote_hosts or []:
            worker = _safe_piece(worker_name, "worker")
            rel = f".opc-worktrees/{safe_slug}/{task}-{worker}"
            script = f'rm -rf "$HOME/{rel}"'
            try:
                proc = self._run(_ssh_argv(host, script), timeout=30)
            except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
                errors.append(f"{host}: {exc}")
                continue
            if proc is None:
                errors.append(f"{host}: ssh failed")
                continue
            code, _stdout, stderr = _proc_fields(proc)
            if code != 0:
                errors.append(f"{host}: {(stderr or 'rm failed').strip()}")
                continue
            removed.append(f"{host}:~/{rel}")

        return {
            "ok": not errors,
            "slug": safe_slug,
            "task_id": task,
            "hub_host": self.hub_host,
            "deleted_branch_prefix": f"opc/{task}/",
            "removed_worktrees": removed,
            "errors": errors,
        }


class RemoteTmuxExecutor:
    """SSH + detached tmux sessions. A ready-file marker distinguishes completion."""

    def __init__(self, run_cmd: RunCmd | None = None):
        self._run_cmd = run_cmd

    def _run(self, argv: Sequence[str], timeout: int) -> Any:
        return _call(self._run_cmd, argv, timeout)

    def spawn(self, host: str, session_name: str, work_dir: str, command: str, ready_file: str) -> dict[str, Any]:
        inner = "\n".join(
            [
                command,
                "rc=$?",
                f"echo READY > {shlex.quote(ready_file)}",
                "exit $rc",
            ]
        )
        remote = (
            "tmux new-session -d -s "
            f"{shlex.quote(session_name)} -c {shlex.quote(work_dir)} "
            f"bash -lc {shlex.quote(inner)}"
        )
        try:
            proc = self._run(_ssh_argv(host, remote), timeout=20)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
            return {"ok": False, "host": host, "session": session_name, "error": str(exc)}
        if proc is None:
            return {"ok": False, "host": host, "session": session_name, "error": "ssh failed"}
        code, _stdout, stderr = _proc_fields(proc)
        if code != 0:
            return {"ok": False, "host": host, "session": session_name, "error": stderr.strip() or "tmux spawn failed"}
        return {"ok": True, "host": host, "session": session_name, "ready_file": ready_file, "error": ""}

    def status(self, host: str, session_name: str, ready_file: str) -> str:
        ready_q = shlex.quote(ready_file)
        session_q = shlex.quote(session_name)
        script = "\n".join(
            [
                f"if [ -f {ready_q} ] && grep -q READY {ready_q}; then",
                "  echo READY",
                f"elif tmux has-session -t {session_q} 2>/dev/null; then",
                "  echo WORKING",
                "else",
                "  echo EXITED",
                "fi",
            ]
        )
        try:
            proc = self._run(_ssh_argv(host, script), timeout=12)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception):
            return "EXITED"
        if proc is None:
            return "EXITED"
        _code, stdout, _stderr = _proc_fields(proc)
        for line in reversed(stdout.splitlines()):
            token = line.strip()
            if token in {"READY", "WORKING", "EXITED"}:
                return token
        return "EXITED"

    def tail(self, host: str, session_name: str, lines: int = 40) -> str:
        count = max(1, int(lines))
        remote = f"tmux capture-pane -pt {shlex.quote(session_name)} -S -{count}"
        try:
            proc = self._run(_ssh_argv(host, remote), timeout=12)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception):
            return ""
        if proc is None:
            return ""
        _code, stdout, _stderr = _proc_fields(proc)
        return stdout

    def send(self, host: str, session_name: str, text: str) -> bool:
        session_q = shlex.quote(session_name)
        remote = (
            f"tmux send-keys -t {session_q} -l -- {shlex.quote(text)} && "
            f"tmux send-keys -t {session_q} Enter"
        )
        try:
            proc = self._run(_ssh_argv(host, remote), timeout=12)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception):
            return False
        if proc is None:
            return False
        code, _stdout, _stderr = _proc_fields(proc)
        return code == 0

    def kill(self, host: str, session_name: str) -> bool:
        remote = f"tmux kill-session -t {shlex.quote(session_name)}"
        try:
            proc = self._run(_ssh_argv(host, remote), timeout=12)
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception):
            return False
        if proc is None:
            return False
        code, _stdout, _stderr = _proc_fields(proc)
        return code == 0


def sync_hflow_to_nodes(
    hflow_bin: str,
    nodes: list[FleetNode],
    run_cmd: RunCmd | None = None,
) -> dict[str, dict[str, Any]]:
    """Copy a single-file ``hflow`` binary onto each online remote node."""
    summary: dict[str, dict[str, Any]] = {}
    for node in nodes:
        if node.is_local:
            continue
        host = node.host_alias
        if not node.online:
            summary[host] = {"ok": False, "error": "offline"}
            continue
        try:
            mkdir = _call(run_cmd, _ssh_argv(host, "mkdir -p ~/.local/bin"), 20)
            if mkdir is None or _proc_fields(mkdir)[0] != 0:
                err = "" if mkdir is None else _proc_fields(mkdir)[2]
                summary[host] = {"ok": False, "error": (err or "mkdir failed").strip()}
                continue
            copied = _call(run_cmd, _scp_argv(hflow_bin, f"{host}:~/.local/bin/hflow"), 60)
            if copied is None or _proc_fields(copied)[0] != 0:
                err = "" if copied is None else _proc_fields(copied)[2]
                summary[host] = {"ok": False, "error": (err or "scp failed").strip()}
                continue
            chmod = _call(run_cmd, _ssh_argv(host, "chmod +x ~/.local/bin/hflow"), 20)
            if chmod is None or _proc_fields(chmod)[0] != 0:
                err = "" if chmod is None else _proc_fields(chmod)[2]
                summary[host] = {"ok": False, "error": (err or "chmod failed").strip()}
                continue
            summary[host] = {"ok": True, "error": ""}
        except (OSError, subprocess.SubprocessError, TimeoutError, Exception) as exc:
            summary[host] = {"ok": False, "error": str(exc)}
    return summary
