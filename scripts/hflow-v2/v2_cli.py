"""hflow v2 CLI glue: bridges FormationOrchestrator + Fleet + local Herdr (`hc`) / remote tmux."""

from __future__ import annotations

import argparse
from dataclasses import asdict
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from typing import Any

try:
    from .contracts import (
        AuditVerdict,
        CloseoutPolicy,
        EventEmitter,
        ExecutionSpec,
        FORMATION_MODES,
        FleetConfig,
        FleetNode,
        QaPolicy,
        RISK_TIERS,
    )
    from .fleet import (
        GitBranchHub,
        RemoteTmuxExecutor,
        probe_fleet,
        select_node,
        sync_hflow_to_nodes,
    )
    from .modes import FormationOrchestrator, WorkerTask, resolve_formation
    from .qa_closeout import run_closeout, select_audit_runner
except ImportError:
    from contracts import (
        AuditVerdict,
        CloseoutPolicy,
        EventEmitter,
        ExecutionSpec,
        FORMATION_MODES,
        FleetConfig,
        FleetNode,
        QaPolicy,
        RISK_TIERS,
    )
    from fleet import (
        GitBranchHub,
        RemoteTmuxExecutor,
        probe_fleet,
        select_node,
        sync_hflow_to_nodes,
    )
    from modes import FormationOrchestrator, WorkerTask, resolve_formation
    from qa_closeout import run_closeout, select_audit_runner


class HerdrFleetWorkerExecutor:
    """Real WorkerExecutor bridging local Herdr (`hc`) + remote SSH/tmux + GitBranchHub."""

    def __init__(
        self,
        spec: ExecutionSpec,
        fleet_nodes: list[FleetNode] | None = None,
        emitter: EventEmitter | None = None,
        dry_run: bool = False,
    ):
        self.spec = spec
        self.fleet_nodes = fleet_nodes or []
        self.emitter = emitter or EventEmitter()
        self.dry_run = dry_run or spec.dry_run
        self.isolation = "worktree" if spec.formation in ("race", "audit") else "shared"
        self.remote_tmux = RemoteTmuxExecutor()
        self.git_hub = GitBranchHub(
            hub_host=spec.fleet.git_hub_host,
            hub_base=spec.fleet.git_hub_base,
        )
        self._created_worktrees: list[tuple[str, str]] = []
        self._remote_sessions: list[tuple[str, str]] = []
        self._temp_dirs: list[str] = []
        self._local_batch_ids: list[str] = []
        self.available_runners = self._detect_available_runners()

    def _detect_available_runners(self) -> list[str]:
        candidates = ["codex", "grok", "cursor-mid", "claude", "omp", "cursor-low", "agy"]
        found: list[str] = []
        for r in candidates:
            if r.startswith("cursor-"):
                if shutil.which("cursor-agent"):
                    found.append(r)
            elif shutil.which(r):
                found.append(r)
        return found or ["codex", "grok"]

    def _runner_cli_cmd(self, runner: str, prompt_file: str) -> str:
        quoted = f'"{prompt_file}"'
        if runner == "codex":
            return f"HFLOW_WORKER=1 codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check \"$(cat {quoted})\""
        if runner == "claude":
            return f"HFLOW_WORKER=1 claude --dangerously-skip-permissions -p \"$(cat {quoted})\""
        if runner == "grok":
            return f"HFLOW_WORKER=1 grok --always-approve --permission-mode bypassPermissions --sandbox off --no-plan -p \"$(cat {quoted})\""
        if runner == "cursor-mid":
            return f"HFLOW_WORKER=1 cursor-agent -f --sandbox disabled --trust --approve-mcps --model grok-4.7-xhigh-fast -p \"$(cat {quoted})\""
        if runner == "cursor-low":
            return f"HFLOW_WORKER=1 cursor-agent -f --sandbox disabled --trust --approve-mcps --model grok-4.7-medium-fast -p \"$(cat {quoted})\""
        if runner == "omp":
            return f"HFLOW_WORKER=1 omp --auto-approve --approval-mode=yolo -p \"$(cat {quoted})\""
        return f"HFLOW_WORKER=1 grok --always-approve --permission-mode bypassPermissions --sandbox off --no-plan -p \"$(cat {quoted})\""

    def _make_prompt_file(self, name: str, content: str) -> Path:
        tdir = Path(tempfile.mkdtemp(prefix=f"hflow-v2-{self.spec.task_id[:16]}-"))
        self._temp_dirs.append(str(tdir))
        pfile = tdir / f"{name}.md"
        pfile.write_text(content, encoding="utf-8")
        return pfile

    def _compose_worker_prompt(self, task: WorkerTask) -> str:
        parts = [
            f"# Task [{self.spec.task_id}] {self.spec.title}",
            f"- Project: {self.spec.project}",
            f"- Formation role: {task.role} ({task.name})",
            "",
            task.description or self.spec.description,
        ]
        if self.spec.design_doc_path:
            parts.extend(["", f"## Design Spec (MUST follow): {self.spec.design_doc_path}"])
        if self.spec.reference_repos:
            parts.extend(["", "## Read-only Reference Repos (DO NOT EDIT):"])
            for ref in self.spec.reference_repos:
                parts.append(f"- {ref.get('name', '')}: {ref.get('repoPath', '')} ({ref.get('role', 'reference')})")
        if task.paths:
            parts.extend(["", f"## Scoped Paths: {', '.join(task.paths)}"])
        if task.checkpoint:
            parts.extend(["", "## Relay Checkpoint:", json.dumps(task.checkpoint, ensure_ascii=False, indent=2)])
        if self.spec.verify_command:
            parts.extend(["", f"## Verification Command: `{self.spec.verify_command}`"])
        return "\n".join(parts) + "\n"

    def spawn_worker(self, task: WorkerTask) -> dict[str, Any]:
        node = task.node
        host = node.host_alias if node else "local"
        is_remote = bool(node and not node.is_local)
        if self.dry_run:
            return {
                "task": task,
                "host": host,
                "remote": is_remote,
                "dry_run": True,
                "ok": True,
                "branch": task.branch,
                "work_dir": task.work_dir,
            }

        prompt_text = self._compose_worker_prompt(task)
        prompt_file = self._make_prompt_file(task.name, prompt_text)

        if is_remote and node is not None:
            slug = self.git_hub.repo_slug(self.spec.project or self.spec.repo_path)
            base_info = self.git_hub.push_base_branch(self.spec.repo_path, slug, self.spec.task_id)
            branch = task.branch or f"opc/{self.spec.task_id}/{task.name}"
            remote_wt = self.git_hub.prepare_remote_worktree(
                node.host_alias,
                base_info["remote"],
                slug,
                self.spec.task_id,
                task.name,
                base_info["branch"],
            )
            remote_prompt = f"/tmp/hflow-v2-{self.spec.task_id[:16]}-{task.name}.md"
            subprocess.run(
                ["scp", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", str(prompt_file), f"{node.host_alias}:{remote_prompt}"],
                capture_output=True,
                text=True,
                timeout=20,
            )
            session_name = f"hf-{self.spec.task_id[:8]}-{task.name}"[:32]
            ready_file = f"/tmp/hflow-ready-{session_name}"
            cli_cmd = self._runner_cli_cmd(task.runner, remote_prompt)
            push_suffix = f" && git add -A && (git diff --cached --quiet || git commit -m 'wip: {task.name}') && git push -f origin HEAD:{branch}"
            self.remote_tmux.spawn(node.host_alias, session_name, remote_wt["work_dir"], cli_cmd + push_suffix, ready_file)
            self._remote_sessions.append((node.host_alias, session_name))
            return {
                "task": task,
                "host": node.host_alias,
                "remote": True,
                "session_name": session_name,
                "ready_file": ready_file,
                "remote_url": base_info["remote"],
                "branch": branch,
                "work_dir": remote_wt["work_dir"],
            }

        # Local execution via hflow's native Herdr spawn or headless CLI fallback
        hflow_self = os.path.abspath(os.sys.argv[0]) if os.sys.argv else str(Path.home() / ".local/bin/hflow")
        use_herdr = bool(os.environ.get("HC_TERMINAL_ID")) and Path(hflow_self).exists()
        if use_herdr:
            batch_id = f"v2-{int(time.time())}-{task.name[:10]}"
            cmd = [
                hflow_self,
                "-C",
                task.work_dir,
                "spawn",
                "--batch",
                batch_id,
                "--isolation",
                "shared",
                "--view",
                "auto",
                "-j",
                task.name,
                task.runner,
                str(prompt_file),
            ]
            for p in task.paths:
                cmd.extend(["-p", task.name, p])
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            self._local_batch_ids.append(batch_id)
            return {
                "task": task,
                "host": host,
                "remote": False,
                "herdr_batch": batch_id,
                "hflow_bin": hflow_self,
                "work_dir": task.work_dir,
                "spawn_ok": proc.returncode == 0,
                "spawn_err": proc.stderr.strip(),
            }

        # Headless non-Herdr fallback on local machine
        cli_cmd = self._runner_cli_cmd(task.runner, str(prompt_file))
        proc = subprocess.Popen(
            ["/bin/sh", "-lc", cli_cmd],
            cwd=task.work_dir,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        return {
            "task": task,
            "host": host,
            "remote": False,
            "proc": proc,
            "work_dir": task.work_dir,
        }

    def wait_worker(self, handle: dict[str, Any]) -> dict[str, Any]:
        if handle.get("dry_run"):
            return {"ok": True, "status": "READY", "done": True, "verified_delta": "dry-run"}

        if handle.get("remote"):
            host = handle["host"]
            session = handle["session_name"]
            ready = handle["ready_file"]
            deadline = time.monotonic() + max(120, self.spec.qa_policy.max_duration_secs)
            while time.monotonic() < deadline:
                st = self.remote_tmux.status(host, session, ready)
                if st in ("READY", "EXITED"):
                    self.git_hub.fetch_worker_branch(self.spec.repo_path, handle["remote_url"], handle["branch"])
                    return {"ok": st == "READY", "status": st, "done": st == "READY", "branch": handle["branch"]}
                time.sleep(5)
            return {"ok": False, "status": "TIMEOUT", "done": False}

        if handle.get("herdr_batch"):
            if not handle.get("spawn_ok"):
                return {"ok": False, "status": "FAILED_STARTUP", "error": handle.get("spawn_err", "")}
            proc = subprocess.run(
                [handle["hflow_bin"], "-C", handle["work_dir"], "wait", "--batch", handle["herdr_batch"], "--timeout", str(max(120, self.spec.qa_policy.max_duration_secs))],
                capture_output=True,
                text=True,
            )
            return {"ok": proc.returncode == 0, "status": "READY" if proc.returncode == 0 else "FAILED", "done": proc.returncode == 0}

        proc = handle.get("proc")
        if proc is not None:
            stdout, stderr = proc.communicate(timeout=max(120, self.spec.qa_policy.max_duration_secs))
            return {
                "ok": proc.returncode == 0,
                "status": "READY" if proc.returncode == 0 else f"EXITED({proc.returncode})",
                "done": proc.returncode == 0,
                "output_tail": (stdout or stderr)[-1200:],
            }
        return {"ok": False, "status": "UNKNOWN", "done": False}

    def send_fix(self, handle: dict[str, Any], round_idx: int, defects: list[str], feedback_text: str) -> dict[str, Any]:
        if handle.get("dry_run"):
            return {"ok": True, "round": round_idx}
        task: WorkerTask = handle["task"]
        fix_body = f"# QA/Audit Round {round_idx} Fix Request\n\n{feedback_text}\n\nDefects:\n" + "\n".join(f"- {d}" for d in defects)
        fix_file = self._make_prompt_file(f"fix-{task.name}-r{round_idx}", fix_body)
        if handle.get("herdr_batch"):
            proc = subprocess.run(
                [handle["hflow_bin"], "-C", handle["work_dir"], "fix", "--batch", handle["herdr_batch"], "--wait", "-j", task.name, str(fix_file)],
                capture_output=True,
                text=True,
            )
            return {"ok": proc.returncode == 0}
        if handle.get("remote"):
            self.remote_tmux.send(handle["host"], handle["session_name"], f"Please fix round {round_idx} issues: {feedback_text[:500]}")
            return self.wait_worker(handle)
        new_task = WorkerTask(
            name=f"{task.name}-fix-r{round_idx}",
            runner=task.runner,
            work_dir=task.work_dir,
            description=fix_body,
            branch=task.branch,
            node=task.node,
            role=task.role,
            paths=task.paths,
            round_idx=round_idx,
            defects=defects,
            feedback_text=feedback_text,
        )
        new_handle = self.spawn_worker(new_task)
        return self.wait_worker(new_handle)

    def run_verify(self, command: str, work_dir: str) -> dict[str, Any]:
        if self.dry_run or not command.strip():
            return {"passed": True, "exit_code": 0, "output": "verify skipped (dry-run or empty)"}
        proc = subprocess.run(["/bin/sh", "-lc", command], cwd=work_dir, capture_output=True, text=True, timeout=600)
        combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        return {
            "passed": proc.returncode == 0,
            "exit_code": proc.returncode,
            "output": combined[-2000:],
        }

    def run_audit(self, work_dir: str, runner: str, *, depth: str) -> AuditVerdict:
        if self.dry_run:
            return AuditVerdict(
                passed=True,
                verify_passed=True,
                auditor_runner=runner,
                summary=f"dry-run heterogeneous audit ({depth}) passed",
            )
        diff_proc = subprocess.run(["git", "diff", "--stat"], cwd=work_dir, capture_output=True, text=True)
        status_proc = subprocess.run(["git", "status", "--short"], cwd=work_dir, capture_output=True, text=True)
        audit_prompt = (
            f"You are an independent heterogeneous code auditor ({depth} mode). "
            f"Inspect git status and git diff in {work_dir} against task [{self.spec.task_id}] {self.spec.title}.\n"
            f"Return STRICT JSON ONLY: {{\"passed\": true|false, \"summary\": \"...\", \"defects\": [\"...\"]}}\n\n"
            f"git status:\n{status_proc.stdout[:2000]}\n\ngit diff --stat:\n{diff_proc.stdout[:2000]}\n"
        )
        pfile = self._make_prompt_file(f"audit-{depth}", audit_prompt)
        cli_cmd = self._runner_cli_cmd(runner, str(pfile))
        try:
            proc = subprocess.run(["/bin/sh", "-lc", cli_cmd], cwd=work_dir, capture_output=True, text=True, timeout=300)
            out = (proc.stdout or "").strip()
            parsed = None
            start = out.find("{")
            end = out.rfind("}")
            if start != -1 and end > start:
                try:
                    parsed = json.loads(out[start : end + 1])
                except Exception:
                    parsed = None
            if isinstance(parsed, dict) and "passed" in parsed:
                return AuditVerdict(
                    passed=bool(parsed.get("passed")),
                    verify_passed=True,
                    auditor_runner=runner,
                    summary=str(parsed.get("summary") or f"audit ({depth}) finished"),
                    defects=[str(d) for d in (parsed.get("defects") or [])],
                )
            ok = proc.returncode == 0
            return AuditVerdict(
                passed=ok,
                verify_passed=True,
                auditor_runner=runner,
                summary=out[-300:] or (f"audit ({depth}) exited {proc.returncode}"),
                defects=[] if ok else [f"auditor exited {proc.returncode}"],
            )
        except Exception as exc:
            return AuditVerdict(
                passed=False,
                verify_passed=True,
                auditor_runner=runner,
                summary=f"audit runner failed: {exc}",
                defects=[str(exc)],
            )

    def create_worktree(self, repo_path: str, branch: str, *, source_dir: str) -> str:
        if self.dry_run:
            return source_dir
        wt_root = Path(tempfile.mkdtemp(prefix=f"hflow-wt-{self.spec.task_id[:12]}-"))
        self._temp_dirs.append(str(wt_root))
        wt_dir = str(wt_root / branch.replace("/", "-"))
        proc = subprocess.run(
            ["git", "worktree", "add", "-B", branch, wt_dir, "HEAD"],
            cwd=repo_path,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            return source_dir
        self._created_worktrees.append((repo_path, wt_dir))
        return wt_dir

    def merge_branch(self, branch: str, work_dir: str) -> dict[str, Any]:
        if self.dry_run:
            return {"ok": True}
        proc = subprocess.run(["git", "merge", "--no-ff", "--no-edit", branch], cwd=work_dir, capture_output=True, text=True)
        return {"ok": proc.returncode == 0, "stderr": proc.stderr.strip()}

    def read_checkpoint(self, path: str) -> dict[str, Any] | None:
        p = Path(path)
        if not p.is_file():
            return None
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return None

    def write_checkpoint(self, path: str, checkpoint: dict[str, Any]) -> None:
        if self.dry_run:
            return
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(checkpoint, ensure_ascii=False, indent=2), encoding="utf-8")

    def cleanup(self) -> None:
        if self.dry_run:
            return
        for host, session in self._remote_sessions:
            try:
                self.remote_tmux.kill(host, session)
            except Exception:
                pass
        hflow_self = os.path.abspath(os.sys.argv[0]) if os.sys.argv else str(Path.home() / ".local/bin/hflow")
        for bid in self._local_batch_ids:
            try:
                subprocess.run([hflow_self, "-C", self.spec.repo_path, "close", "--batch", bid], capture_output=True, timeout=15)
            except Exception:
                pass
        for repo, wt in self._created_worktrees:
            try:
                subprocess.run(["git", "worktree", "remove", "--force", wt], cwd=repo, capture_output=True, timeout=15)
            except Exception:
                pass
        for td in self._temp_dirs:
            try:
                if td.startswith("/tmp") or "/T/" in td:
                    shutil.rmtree(td, ignore_errors=True)
            except Exception:
                pass


def cmd_nodes(args) -> int:
    nodes = probe_fleet(include_local=True)
    if getattr(args, "json", False):
        print(json.dumps({"nodes": [n.to_dict() for n in nodes]}, ensure_ascii=False, indent=2))
        return 0
    print(f"=== hflow v2 Fleet Nodes ({len(nodes)}) ===")
    for n in nodes:
        status = "ONLINE" if n.online else "OFFLINE"
        clis = ",".join(n.available_clis) if n.available_clis else "-"
        gpus = f" GPU={len(n.gpus)}" if n.gpus else ""
        hub = " [git-hub]" if n.git_hub_ready else ""
        print(f"  - {n.host_alias:12s} [{status:7s}] {n.executor_kind:8s} os={n.os} load={n.load1} clis={clis}{gpus}{hub}")
    return 0


def cmd_sync_nodes(args) -> int:
    hflow_self = os.path.abspath(os.sys.argv[0])
    nodes = probe_fleet(include_local=False)
    if getattr(args, "hosts", None):
        wanted = {h.strip() for h in args.hosts.split(",") if h.strip()}
        nodes = [n for n in nodes if n.host_alias in wanted or n.id in wanted]
    result = sync_hflow_to_nodes(hflow_self, nodes)
    if getattr(args, "json", False):
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        for host, info in result.items():
            mark = "OK" if info.get("ok") else "FAIL"
            print(f"[{mark}] {host}: {info.get('detail') or info.get('error') or ''}")
    return 0 if all(v.get("ok") for v in result.values()) else 1


def cmd_closeout(args) -> int:
    spec = ExecutionSpec(
        task_id=args.task_id or f"closeout-{int(time.time())}",
        project=args.project or Path(args.repo).resolve().name,
        repo_path=str(Path(args.repo).resolve()),
        title=args.title or "Automated closeout",
        description="",
        closeout_policy=CloseoutPolicy(
            mode="open_pr" if args.protected else "auto_merge",
            auto_push=bool(args.auto_push),
            protected_repo=bool(args.protected),
            cleanup_all=not bool(args.no_cleanup),
        ),
    )
    emitter = EventEmitter(json_mode=bool(getattr(args, "json_events", False)))
    res = run_closeout(
        spec,
        repo_path=spec.repo_path,
        work_dir=args.work_dir or spec.repo_path,
        work_branch=args.branch,
        target_branch=args.target,
        emitter=emitter,
    )
    if getattr(args, "json", False):
        print(json.dumps(res.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(f"CLOSEOUT [{res.status}] policy={res.policy} commit={res.commit_sha} pr={res.pr_url} summary={res.summary}")
    return 0 if res.ok else 1


def cmd_run(args) -> int:
    if args.spec_file:
        raw = json.loads(Path(args.spec_file).read_text(encoding="utf-8"))
        spec = ExecutionSpec.from_dict(raw)
    else:
        spec = ExecutionSpec(
            task_id=args.task_id or f"cli-{int(time.time())}",
            project=args.project or Path.cwd().name,
            repo_path=str(Path(args.repo or os.getcwd()).resolve()),
            title=args.title or "CLI Execution Task",
            description=args.prompt or "",
            formation=args.mode or "auto",
            complexity=args.complexity or "medium",
            risk_tier=args.risk_tier or "medium",
            verify_command=args.verify or "",
            qa_policy=QaPolicy(
                risk_tier=args.risk_tier or "medium",
                skip_audit=bool(args.skip_audit),
                max_fix_rounds=int(args.max_fix_rounds or 10),
            ),
            closeout_policy=CloseoutPolicy(
                mode="open_pr" if args.protected else "auto_merge",
                auto_push=bool(args.auto_push),
                protected_repo=bool(args.protected),
                cleanup_all=True,
            ),
            fleet=FleetConfig(
                target_host=args.host or "auto",
                git_hub_host=args.git_hub_host or "ubuntu2",
                pinned_runner=args.runner,
            ),
            dry_run=bool(args.dry_run),
        )
    if args.mode:
        spec.formation = args.mode
    if args.dry_run:
        spec.dry_run = True
    if args.host:
        spec.fleet.target_host = args.host

    emitter = EventEmitter(json_mode=bool(args.json_events))
    fleet_nodes: list[FleetNode] = []
    if not spec.dry_run and spec.fleet.target_host != "local":
        try:
            fleet_nodes = probe_fleet(include_local=True)
        except Exception:
            fleet_nodes = []

    executor = HerdrFleetWorkerExecutor(spec, fleet_nodes=fleet_nodes, emitter=emitter, dry_run=spec.dry_run)
    orch = FormationOrchestrator(spec, executor, emitter=emitter, fleet_nodes=fleet_nodes)
    summary = orch.execute()
    if not args.json_events:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if summary.get("ok") else 1


def register_v2_subcommands(sub: argparse._SubParsersAction) -> None:
    sp_run = sub.add_parser("run", help="v2 统一多队形执行（solo/decompose/race/relay/pair/audit + 动态10轮QA + 自动收尾）")
    sp_run.add_argument("--spec-file", help="OPC OS 生成的 ExecutionSpec JSON 文件路径")
    sp_run.add_argument("--mode", choices=list(FORMATION_MODES), help="执行队形：auto|solo|decompose|race|relay|pair|audit")
    sp_run.add_argument("--repo", help="目标仓库路径（默认当前目录）")
    sp_run.add_argument("--project", help="项目名")
    sp_run.add_argument("--task-id", help="任务 ID")
    sp_run.add_argument("--title", help="任务标题")
    sp_run.add_argument("--prompt", help="任务需求描述")
    sp_run.add_argument("--complexity", choices=["simple", "medium", "complex"], default="medium")
    sp_run.add_argument("--risk-tier", choices=list(RISK_TIERS), default="medium")
    sp_run.add_argument("--verify", help="确定性验收命令")
    sp_run.add_argument("--skip-audit", action="store_true", help="跳过独立异构审计")
    sp_run.add_argument("--max-fix-rounds", type=int, default=10, help="最大自动打回轮次（默认 10）")
    sp_run.add_argument("--host", help="目标执行主机（auto / local / ubuntu2 / Win4090 等）")
    sp_run.add_argument("--git-hub-host", default="ubuntu2", help="共享 Git 裸仓中转主机（默认 ubuntu2）")
    sp_run.add_argument("--runner", help="可选指定主 Runner")
    sp_run.add_argument("--protected", action="store_true", help="核心受保护仓：收尾提 PR 而不直合主分支")
    sp_run.add_argument("--auto-push", action="store_true", help="直合主分支后自动 push origin")
    sp_run.add_argument("--dry-run", action="store_true", help="零副作用演练整个队形与 QA/收尾流水线")
    sp_run.add_argument("--json-events", action="store_true", help="以 NDJSON 实时输出结构化执行事件流")
    sp_run.set_defaults(func=cmd_run)

    sp_nodes = sub.add_parser("nodes", help="探测本机与 ~/.ssh/config 全部纳管机器的 CLI、GPU 与负载")
    sp_nodes.add_argument("--probe", action="store_true", default=True, help="实时探测各节点")
    sp_nodes.add_argument("--json", action="store_true", help="以 JSON 输出节点列表")
    sp_nodes.set_defaults(func=cmd_nodes)

    sp_sync = sub.add_parser("sync-nodes", help="将单文件 hflow v2 同步分发到所有在线纳管机器")
    sp_sync.add_argument("--hosts", help="仅同步指定主机（逗号分隔）")
    sp_sync.add_argument("--json", action="store_true", help="JSON 输出")
    sp_sync.set_defaults(func=cmd_sync_nodes)

    sp_closeout = sub.add_parser("closeout", help="执行标准收尾（规范 commit、按仓分级 merge/PR、全量清场）")
    sp_closeout.add_argument("--repo", default=".", help="目标仓库路径")
    sp_closeout.add_argument("--work-dir", help="工作区/worktree 路径")
    sp_closeout.add_argument("--branch", help="当前开发分支名")
    sp_closeout.add_argument("--target", help="目标主分支名（默认自动检测）")
    sp_closeout.add_argument("--task-id", help="任务 ID")
    sp_closeout.add_argument("--project", help="项目名")
    sp_closeout.add_argument("--title", help="提交标题")
    sp_closeout.add_argument("--protected", action="store_true", help="受保护仓（提 PR 而不直合）")
    sp_closeout.add_argument("--auto-push", action="store_true", help="直合后自动 push")
    sp_closeout.add_argument("--no-cleanup", action="store_true", help="跳过临时 worktree/分支清理")
    sp_closeout.add_argument("--json", action="store_true", help="JSON 输出")
    sp_closeout.add_argument("--json-events", action="store_true", help="NDJSON 事件流")
    sp_closeout.set_defaults(func=cmd_closeout)
