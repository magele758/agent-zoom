"""Formation scheduling for hflow v2. Worker transport is supplied by the caller."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field, replace
import hashlib
import json
from pathlib import Path
import re
from typing import Any, Protocol

try:
    from .contracts import AuditVerdict, EventEmitter, ExecutionSpec, FleetNode
    from .qa_closeout import (
        HETEROGENEOUS_AUDIT_PAIRS, _audit_verdict, _qa_risk, _verify_result,
        run_closeout, run_qa_loop, runner_family, select_audit_runner,
    )
except ImportError:
    from contracts import AuditVerdict, EventEmitter, ExecutionSpec, FleetNode
    from qa_closeout import (
        HETEROGENEOUS_AUDIT_PAIRS, _audit_verdict, _qa_risk, _verify_result,
        run_closeout, run_qa_loop, runner_family, select_audit_runner,
    )


_FANOUT = 16


def _task_paths(source: dict) -> list[str]:
    paths = source.get("paths") or source.get("owned_paths") or source.get("ownedPaths")
    if not paths:
        paths = source.get("path") or []
    return [paths] if isinstance(paths, str) else list(paths)


def resolve_formation(spec: ExecutionSpec) -> str:
    if spec.formation != "auto":
        return spec.formation
    if spec.complexity == "simple":
        return "solo"
    description = spec.description.lower()
    paths = set(_task_paths({"paths": getattr(spec, "paths", [])}))
    for task in spec.subtasks:
        paths.update(_task_paths(task))
    paths.update(re.findall(r"(?<![\w/])(?:\.?[\w-]+/)+[\w.-]+", description))
    if len(spec.subtasks) >= 2 or (spec.complexity == "medium" and len(paths) >= 2):
        return "decompose"
    for mode, pattern in (
        ("race", r"\b(?:benchmark\w*|explor\w*|prototyp\w*|multiple approaches)\b"),
        ("relay", r"\b(?:migration|long[- ]horizon|multi[- ]session)\b"),
        ("pair", r"\b(?:deadlock\w*|flaky|hard bug|bottleneck\w*)\b"),
    ):
        if re.search(pattern, description):
            return mode
    return "decompose"


@dataclass
class WorkerTask:
    name: str
    runner: str
    work_dir: str
    description: str = ""
    branch: str | None = None
    node: FleetNode | None = None
    role: str = "worker"
    paths: list[str] = field(default_factory=list)
    checkpoint: dict | None = None
    round_idx: int = 0
    defects: list[str] = field(default_factory=list)
    feedback_text: str = ""


class WorkerExecutor(Protocol):
    """Transport and workspace operations used by each formation.

    Spawns return a handle immediately. wait_worker waits for the latest
    dispatch on that handle. A worker result can include status/ok/passed and,
    for a relay, done, verified_delta, passing_tests, failed_dead_ends and
    next_instructions.

    create_worktree forks from source_dir with its current changes. merge_branch
    imports the completed source branch and its worker edits into work_dir.
    The executor owns resources it creates and tracks them for cleanup().
    run_audit reads the supplied workspace, including uncommitted changes.
    A strict audit checks edge-case coverage and compliance with task contracts.
    """

    def spawn_worker(self, task: WorkerTask) -> Any: ...
    def wait_worker(self, handle: Any) -> dict: ...
    def send_fix(self, handle: Any, round_idx: int, defects: list[str], feedback_text: str) -> Any: ...
    def run_verify(self, command: str, work_dir: str) -> Any: ...
    def run_audit(self, work_dir: str, runner: str, *, depth: str) -> AuditVerdict | dict: ...
    def cleanup(self) -> Any: ...
    def merge_branch(self, branch: str, work_dir: str) -> Any: ...
    def create_worktree(self, repo_path: str, branch: str, *, source_dir: str) -> str: ...
    def read_checkpoint(self, path: str) -> dict | None: ...
    def write_checkpoint(self, path: str, checkpoint: dict) -> Any: ...


@dataclass
class _WorkerRun:
    task: WorkerTask
    info: dict
    handle: Any = None
    error: str | None = None


def _cli_for_runner(runner: str) -> str:
    cli = runner.split(":", 1)[0]
    if cli.startswith("cursor"):
        return "cursor-agent"
    if cli.startswith("glm"):
        return "omp"
    return {"grok-cli": "grok", "mid": "grok"}.get(cli, cli)


def _operation_ok(result: Any) -> bool:
    if isinstance(result, dict):
        return result.get("ok") is not False and result.get("passed") is not False
    return result is not False and getattr(result, "returncode", 0) == 0


class FormationOrchestrator:
    def __init__(
        self, spec: ExecutionSpec, executor: WorkerExecutor, emitter: EventEmitter | None = None,
        fleet_nodes: list[FleetNode] | None = None,
    ):
        self.spec = spec
        self.executor = executor
        self.emitter = emitter if emitter is not None else EventEmitter()
        self.fleet_nodes = fleet_nodes or []
        self.mode = resolve_formation(spec)
        self.work_dir = spec.repo_path
        self.work_branch: str | None = None
        self.workers: list[dict] = []
        self._sessions: dict[tuple[str, str], _WorkerRun] = {}
        self._worktrees: set[str] = set()
        self._node_jobs: dict[str, int] = {}
        self._branch_root = re.sub(r"[^A-Za-z0-9_-]+", "-", spec.task_id).strip("-") or "task"
        isolation = getattr(spec, "isolation", getattr(executor, "isolation", "worktree"))
        self._isolate = isolation != "shared"
        self._runner_pool = self._available_runners()
        requested = [*spec.runners, "codex"]
        self.primary_runner = next(
            (runner for runner in requested if runner in self._runner_pool),
            self._runner_pool[0] if self._runner_pool else "",
        )
        if spec.fleet.pinned_runner:
            self.primary_runner = (
                spec.fleet.pinned_runner if spec.fleet.pinned_runner in self._runner_pool else ""
            )

    def _emit(self, event: str, **payload: Any):
        self.emitter.emit(event, task_id=self.spec.task_id, **payload)

    def _available_runners(self) -> list[str]:
        configured = getattr(self.executor, "available_runners", None)
        potential = dict.fromkeys(
            runner for runner in [self.spec.fleet.pinned_runner, *self.spec.runners,
                                  *(HETEROGENEOUS_AUDIT_PAIRS if configured is None else configured)]
            if runner and (configured is None or runner in configured)
        )
        return [runner for runner in potential if not self.fleet_nodes or self._best_node(runner)]

    def _best_node(self, runner: str) -> FleetNode | None:
        target = self.spec.fleet.target_host
        preferred = self.spec.fleet.preferred_nodes
        candidates = [
            node for node in self.fleet_nodes if node.online
            and (runner == "mock" or runner in node.available_clis or _cli_for_runner(runner) in node.available_clis)
            and (target == "auto" or (target == "local" and node.is_local)
                 or target in (node.id, node.host_alias))
        ]

        def priority(node):
            preference = preferred.index(node.host_alias) if node.host_alias in preferred else len(preferred)
            active = node.active_jobs + self._node_jobs.get(node.id, 0)
            return (preference, active * 2 + (node.load1 or 0) / (node.ncpu or 1),
                    not (node.is_local and node.executor_kind == "herdr"), node.id)

        return min(candidates, key=priority, default=None)

    def _formation_event(self):
        hosts = [worker["host"] for worker in self.workers if worker["host"]]
        runner = (select_audit_runner(self.primary_runner, self._runner_pool)
                  if self.mode == "audit" else self.primary_runner)
        node = self._best_node(runner) if runner else None
        if node is not None:
            hosts.append(node.host_alias)
        self._emit("formation_resolved", mode=self.mode, formation=self.mode, resolved_mode=self.mode,
                   active_nodes=list(dict.fromkeys(hosts)))

    def _workspace(self, suffix: str, *, source_dir: str | None = None) -> tuple[str, str]:
        branch = f"opc/{self._branch_root}/{suffix}"
        if branch in self._worktrees:
            branch = next(f"{branch}-{idx}" for idx in range(2, len(self._worktrees) + 2)
                          if f"{branch}-{idx}" not in self._worktrees)
        work_dir = self.executor.create_worktree(
            self.spec.repo_path, branch, source_dir=source_dir or self.work_dir,
        )
        if not work_dir:
            raise RuntimeError(f"Unable to create worktree for {branch}")
        self._worktrees.add(branch)
        return str(work_dir), branch

    def _ensure_workspace(self, name: str):
        policy = self.spec.closeout_policy
        if self.work_branch is None and (self._isolate or policy.protected_repo or policy.mode == "open_pr"):
            self.work_dir, self.work_branch = self._workspace(name)

    def _start(self, task: WorkerTask) -> _WorkerRun:
        if task.role != "repair":
            context = [text for text in (
                self.spec.title, self.spec.description,
                f"Design document: {self.spec.design_doc_path}" if self.spec.design_doc_path else "",
                f"Reference repositories: {json.dumps(self.spec.reference_repos)}"
                if self.spec.reference_repos else "",
            ) if text]
            task.description = "\n\n".join([*context, task.description]).strip()
        if task.node is None:
            task.node = self._best_node(task.runner)
        node = task.node
        info = {
            "name": task.name, "worker_id": f"{self.spec.task_id}:{task.name}:{len(self.workers) + 1}",
            "runner": task.runner, "role": task.role, "work_dir": task.work_dir,
            "branch": task.branch, "host": node.host_alias if node else None, "status": "working",
        }
        self.workers.append(info)
        job = _WorkerRun(task, info)
        try:
            job.handle = self.executor.spawn_worker(task)
            if job.handle is None or job.handle is False:
                raise RuntimeError("executor returned no worker handle")
            if node:
                self._node_jobs[node.id] = self._node_jobs.get(node.id, 0) + 1
            self._sessions[(task.work_dir, task.runner)] = job
        except Exception as exc:
            job.error = str(exc)
        self._emit("worker_spawned", worker=info.copy(), **info)
        return job

    def _read_worker(self, job: _WorkerRun) -> dict:
        if job.error is not None:
            return {"ok": False, "error": job.error}
        try:
            result = self.executor.wait_worker(job.handle)
            if isinstance(result, dict):
                return result
            if isinstance(result, str):
                return {"status": result}
            return {"ok": _operation_ok(result)}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def _completed(self, job: _WorkerRun, result: dict) -> dict:
        failed = {"failed", "error", "exited", "blocked", "timeout", "cancelled"}
        ok = _operation_ok(result) and str(result.get("status", "")).lower() not in failed
        if job.task.node is not None and job.error is None and job.info["status"] == "working":
            node_id = job.task.node.id
            self._node_jobs[node_id] = max(0, self._node_jobs.get(node_id, 0) - 1)
        job.info.update(status="completed" if ok else "failed", error=result.get("error"))
        for key in ("changed_files", "terminal"):
            if key in result:
                job.info[key] = result[key]
        self._emit("worker_completed", worker=job.info.copy(), **job.info)
        return {**result, "ok": ok}

    def _wait(self, job: _WorkerRun) -> dict:
        return self._completed(job, self._read_worker(job))

    def _wait_many(self, jobs: list[_WorkerRun]) -> list[dict]:
        results: dict[int, dict] = {}
        with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
            pending = {pool.submit(self._read_worker, job): idx for idx, job in enumerate(jobs)}
            for future in as_completed(pending):
                idx = pending[future]
                results[idx] = self._completed(jobs[idx], future.result())
        return [results[idx] for idx in range(len(jobs))]

    @staticmethod
    def _require_worker(job: _WorkerRun, result: dict):
        if not result["ok"]:
            raise RuntimeError(f"{job.task.name}: {result.get('error') or result.get('status') or 'worker failed'}")

    def _repair(self, round_idx: int, defects: list[str], feedback_text: str, runner: str) -> dict:
        job = self._sessions.get((self.work_dir, runner))
        if job is None or job.info["status"] != "completed":
            job = self._start(WorkerTask(
                f"repair-{round_idx}", runner, self.work_dir,
                description="Repair the reported defects in the current workspace.\n\n" + feedback_text,
                branch=self.work_branch, role="repair", round_idx=round_idx,
                defects=defects, feedback_text=feedback_text,
            ))
        else:
            dispatched = self.executor.send_fix(job.handle, round_idx, defects, feedback_text)
            if not _operation_ok(dispatched):
                job.info["status"] = "failed"
                return {"ok": False, "error": "Repair dispatch rejected"}
            job.info["status"] = "working"
            if job.task.node:
                node_id = job.task.node.id
                self._node_jobs[node_id] = self._node_jobs.get(node_id, 0) + 1
        return self._wait(job)

    def _verify(self, work_dir: str) -> tuple[bool, str]:
        command = self.spec.verify_command
        return _verify_result(self.executor.run_verify(command, work_dir) if command else True)

    def _audit(self, work_dir: str, runner: str, *, depth: str):
        return self.executor.run_audit(work_dir, runner, depth=depth)

    def _depth(self) -> str:
        return "strict" if _qa_risk(self.spec) == "high" else "lightweight"

    def _run_solo(self):
        self._ensure_workspace("solo")
        job = self._start(WorkerTask(
            "solo", self.primary_runner, self.work_dir, branch=self.work_branch,
            paths=_task_paths({"paths": getattr(self.spec, "paths", [])}),
        ))
        self._require_worker(job, self._wait(job))

    def _run_decompose(self):
        self._ensure_workspace("decompose")
        specs = self.spec.subtasks
        if not specs:
            specs = [{"name": "primary", "description": "Implement the requested feature."}]
            if self._isolate and self.spec.verify_command:
                specs[0]["description"] += " A separate worker will add tests."
                specs.append({"name": "tests", "role": "tests",
                              "description": "Add or update tests for the requested behavior. Edit only tests."})
        for offset in range(0, len(specs), _FANOUT):
            jobs = []
            for index, shard in enumerate(specs[offset:offset + _FANOUT], offset + 1):
                work_dir, branch = (
                    self._workspace(f"shard-{index}") if self._isolate and len(specs) > 1
                    else (self.work_dir, self.work_branch)
                )
                runner = shard.get("runner")
                if runner not in self._runner_pool:
                    pool = [self.primary_runner, *(r for r in self._runner_pool if r != self.primary_runner)]
                    runner = pool[(index - 1) % len(pool)]
                jobs.append(self._start(WorkerTask(
                    str(shard.get("name") or shard.get("id") or f"shard-{index}"),
                    runner, work_dir, str(shard.get("description") or shard.get("title") or ""),
                    branch=branch, role=str(shard.get("role") or "shard"), paths=_task_paths(shard),
                )))
            for job, result in zip(jobs, self._wait_many(jobs)):
                self._require_worker(job, result)
                branch = job.task.branch
                if branch and branch != self.work_branch:
                    merged = self.executor.merge_branch(branch, self.work_dir)
                    if not _operation_ok(merged):
                        raise RuntimeError(f"Unable to merge shard {branch}")

    def _run_race(self, *, continuation: bool = True, feedback: str = ""):
        ordered = dict.fromkeys([self.primary_runner, *self.spec.runners, "codex", "claude", "grok",
                                 *self._runner_pool])
        racers = []
        families = set()
        racer_count = min(3, max(2, len(self.spec.runners))) if self.spec.runners else 3
        for runner in ordered:
            family = runner_family(runner)
            if runner in self._runner_pool and family not in families:
                racers.append(runner)
                families.add(family)
            if len(racers) == racer_count:
                break
        if len(racers) < 2:
            raise RuntimeError("Race requires available runners from at least two model families")

        jobs = []
        for index, runner in enumerate(racers, 1):
            work_dir, branch = self._workspace(f"race-{index}")
            jobs.append(self._start(WorkerTask(
                f"race-{index}", runner, work_dir, feedback, branch=branch, role="racer",
            )))

        candidates = []
        for job, result in zip(jobs, self._wait_many(jobs)):
            task = job.task
            if not result["ok"]:
                continue
            verified, output = self._verify(task.work_dir)
            auditor = select_audit_runner(task.runner, self._runner_pool)
            raw = self._audit(task.work_dir, auditor, depth=self._depth())
            audit = _audit_verdict(raw, auditor, True, output)
            score = float(raw.get("score", int(audit.passed))) if isinstance(raw, dict) else float(audit.passed)
            candidates.append(((verified, audit.passed, score), task))
        if not candidates:
            raise RuntimeError("No race worker completed")
        (verified, approved, score), winner = max(candidates, key=lambda item: item[0])
        self.work_dir, self.work_branch, self.primary_runner = winner.work_dir, winner.branch, winner.runner
        self._emit("race_winner_selected", name=winner.name, runner=winner.runner, branch=winner.branch,
                   verified=verified, audit_passed=approved, score=score, rank="Best")
        if continuation and self.spec.subtasks:
            self.mode = "decompose"
            self._formation_event()
            self._run_decompose()

    def _run_relay(self):
        checkpoint = None
        limit = max(1, int(getattr(self.spec, "max_relays", 4)))
        for index in range(1, limit + 1):
            if index > 1:
                self.primary_runner = select_audit_runner(self.primary_runner, self._runner_pool)
                checkpoint = self.executor.read_checkpoint(
                    str(Path(self.work_dir) / ".hflow" / "checkpoint.json")
                ) or checkpoint
            self.work_dir, self.work_branch = self._workspace(f"relay-r{index}")
            job = self._start(WorkerTask(
                f"relay-r{index}", self.primary_runner, self.work_dir,
                "Report progress, test evidence, dead ends, next steps, and whether the feature is done.",
                branch=self.work_branch, role="relay", checkpoint=checkpoint,
            ))
            result = self._wait(job)
            self._require_worker(job, result)
            verified, output = self._verify(self.work_dir)
            tests = result.get("passing_tests")
            if tests is None:
                tests = [self.spec.verify_command] if verified and self.spec.verify_command else []
            checkpoint = {
                "round": index, "branch": self.work_branch, "runner": self.primary_runner,
                "verified_delta": result.get("verified_delta") or (result.get("summary", "") if verified else ""),
                "passing_tests": tests,
                "failed_dead_ends": result.get("failed_dead_ends") or ([] if verified else [output[-4000:]]),
                "next_instructions": result.get("next_instructions") or "",
                "verify_passed": verified, "done": bool(result.get("done")) and verified,
            }
            path = str(Path(self.work_dir) / ".hflow" / "checkpoint.json")
            if not _operation_ok(self.executor.write_checkpoint(path, checkpoint)):
                raise RuntimeError(f"Unable to write relay checkpoint {path}")
            self._emit("relay_checkpoint", checkpoint=checkpoint, path=path, **checkpoint)
            if checkpoint["done"]:
                break

    def _run_pair(self, *, feedback: str = ""):
        self._ensure_workspace("pair")
        driver = self.primary_runner
        navigator = select_audit_runner(driver, self._runner_pool)
        if runner_family(driver) == runner_family(navigator):
            raise RuntimeError("Pair requires available runners from two model families")
        job = self._start(WorkerTask(
            "driver", driver, self.work_dir, feedback, branch=self.work_branch, role="driver",
        ))
        self._require_worker(job, self._wait(job))
        for cycle in range(1, 5):
            self._emit("pair_turn", cycle=cycle, role="driver", runner=driver, branch=self.work_branch)
            raw = self._audit(self.work_dir, navigator, depth=self._depth())
            review = _audit_verdict(raw, navigator, True)
            self._emit("pair_turn", cycle=cycle, role="navigator", runner=navigator,
                       branch=self.work_branch, passed=review.passed, defects=review.defects,
                       summary=review.summary)
            if review.passed:
                break
            repaired = self._repair(cycle, review.defects, review.summary, driver)
            if not repaired["ok"]:
                raise RuntimeError(repaired.get("error") or "Pair driver repair failed")

    def _run_audit_only(self) -> dict:
        runner = select_audit_runner(self.primary_runner, self._runner_pool)
        if runner_family(runner) == runner_family(self.primary_runner):
            raise RuntimeError("Independent audit requires a runner from another model family")
        verified, output = self._verify(self.work_dir)
        depth = self._depth()
        raw = self._audit(self.work_dir, runner, depth=depth)
        verdict = _audit_verdict(raw, runner, verified, output).to_dict()
        path = Path(self.work_dir) / "verdict.json"
        path.write_text(json.dumps(verdict, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        self._emit("audit_result", round=1, depth=depth, **verdict)
        return {"passed": verdict["passed"], "audit": verdict, "verdict_path": str(path)}

    def _escalate(self, action: dict) -> dict:
        if action["action"] == "switch_runner":
            runner = action["next_runner"]
            if runner not in self._runner_pool:
                runner = select_audit_runner(self.primary_runner, self._runner_pool)
            if runner == self.primary_runner:
                return {"applied": False}
            self.primary_runner = runner
        else:
            mode = action["next_mode"]
            if mode == self.mode or len({runner_family(r) for r in self._runner_pool}) < 2:
                return {"applied": False}
            self.mode = mode
            self._formation_event()
            if mode == "pair":
                self._run_pair(feedback=action["feedback_text"])
            else:
                self._run_race(continuation=False, feedback=action["feedback_text"])
        return {"mode": self.mode, "primary_runner": self.primary_runner, "work_dir": self.work_dir}

    def execute(self) -> dict:
        self._formation_event()
        result: dict = {"passed": False, "qa": None, "closeout": None, "workers": self.workers}
        try:
            if self.spec.dry_run:
                result.update(passed=True, dry_run=True)
            elif not self.primary_runner:
                raise RuntimeError("No available runner matches the fleet requirements")
            elif self.mode == "audit":
                result.update(self._run_audit_only())
            else:
                run_formation = {
                    "solo": self._run_solo, "decompose": self._run_decompose,
                    "race": self._run_race, "relay": self._run_relay, "pair": self._run_pair,
                }[self.mode]
                run_formation()

                def audit(work_dir, runner, *, depth):
                    return self._audit(work_dir, runner, depth=depth)

                audit.available_runners = self._runner_pool
                qa = run_qa_loop(
                    replace(self.spec, formation=self.mode), work_dir=self.work_dir,
                    primary_runner=self.primary_runner, run_verify_fn=self.executor.run_verify,
                    run_audit_fn=audit, run_fix_fn=self._repair, escalate_fn=self._escalate,
                    emitter=self.emitter, cost_fn=getattr(self.executor, "cost_usd", None),
                )
                result["qa"] = qa
                if not qa["passed"]:
                    result["error"] = qa["circuit_breaker"] or qa["last_verdict"]["summary"]
                else:
                    closeout_spec = replace(self.spec, formation=self.mode)
                    verify_output = qa["last_verdict"]["verify_output_tail"]
                    closeout_spec.verify_digest = hashlib.sha256(
                        f"{self.spec.verify_command}\n{verify_output}".encode("utf-8")
                    ).hexdigest()
                    closeout = run_closeout(
                        closeout_spec, repo_path=self.spec.repo_path, work_dir=self.work_dir,
                        work_branch=self.work_branch, target_branch=getattr(self.spec, "target_branch", None),
                        temp_dirs=getattr(self.executor, "temp_dirs", None),
                        cleanup_terminals_fn=self.executor.cleanup,
                        cleanup_remote_fn=getattr(self.executor, "cleanup_remote", None),
                        run_cmd=getattr(self.executor, "run_cmd", None), emitter=self.emitter,
                    )
                    result.update(closeout=closeout.to_dict(), passed=closeout.ok)
                    if not closeout.ok:
                        result["error"] = closeout.summary
        except Exception as exc:
            result["error"] = str(exc)
        result.update(ok=result["passed"], formation=self.mode, work_dir=self.work_dir,
                      work_branch=self.work_branch)
        status = (result["closeout"] or {}).get("status") if result["passed"] else "failed"
        self._emit("execution_finished", passed=result["passed"], ok=result["ok"], mode=self.mode,
                   status=status or ("dry_run" if self.spec.dry_run else "audited"),
                   error=result.get("error"), closeout=result["closeout"])
        return result
