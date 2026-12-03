"""Shared contracts for hflow v2 modes, dynamic QA/Audit loop, closeout & multi-node fleet.

Stdlib-only Python 3.10+ so it can be cleanly embedded into single-file ~/.local/bin/hflow.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
import json
import sys
import time
from typing import Any, Callable

FORMATION_MODES: tuple[str, ...] = (
    "auto",
    "solo",
    "decompose",
    "race",
    "relay",
    "pair",
    "audit",
)

RISK_TIERS: tuple[str, ...] = ("trivial", "low", "medium", "high")

CLOSEOUT_MODES: tuple[str, ...] = ("auto_merge", "open_pr")

DEFAULT_MAX_FIX_ROUNDS = 10
DEFAULT_GIT_HUB_HOST = "ubuntu2"
DEFAULT_GIT_HUB_BASE = "~/opc-git-hub"


@dataclass
class QaPolicy:
    risk_tier: str = "medium"
    skip_audit: bool = False
    max_fix_rounds: int = DEFAULT_MAX_FIX_ROUNDS
    enable_auto_escalation: bool = True
    max_duration_secs: int = 3600
    max_cost_usd: float = 25.0

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None, risk_tier: str = "medium") -> "QaPolicy":
        data = raw or {}
        tier = str(data.get("riskTier") or data.get("risk_tier") or risk_tier or "medium").lower()
        if tier not in RISK_TIERS:
            tier = "medium"
        skip_audit = bool(data.get("skipAudit", data.get("skip_audit", tier == "trivial")))
        max_rounds = int(
            data.get(
                "maxFixRounds",
                data.get("max_fix_rounds", 3 if tier == "trivial" else DEFAULT_MAX_FIX_ROUNDS),
            )
        )
        max_rounds = max(1, min(20, max_rounds))
        return cls(
            risk_tier=tier,
            skip_audit=skip_audit,
            max_fix_rounds=max_rounds,
            enable_auto_escalation=bool(data.get("enableAutoEscalation", data.get("enable_auto_escalation", True))),
            max_duration_secs=int(data.get("maxDurationSecs", data.get("max_duration_secs", 3600))),
            max_cost_usd=float(data.get("maxCostUsd", data.get("max_cost_usd", 25.0))),
        )


@dataclass
class CloseoutPolicy:
    mode: str = "auto_merge"  # auto_merge | open_pr
    auto_push: bool = False
    protected_repo: bool = False
    cleanup_all: bool = True

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> "CloseoutPolicy":
        data = raw or {}
        protected = bool(data.get("protectedRepo", data.get("protected_repo", False)))
        mode = str(data.get("mode") or ("open_pr" if protected else "auto_merge")).lower()
        if protected:
            mode = "open_pr"
        if mode not in CLOSEOUT_MODES:
            mode = "auto_merge"
        return cls(
            mode=mode,
            auto_push=bool(data.get("autoPush", data.get("auto_push", False))),
            protected_repo=protected,
            cleanup_all=bool(data.get("cleanupAll", data.get("cleanup_all", True))),
        )


@dataclass
class FleetConfig:
    target_host: str = "auto"
    preferred_nodes: list[str] = field(default_factory=list)
    git_hub_host: str = DEFAULT_GIT_HUB_HOST
    git_hub_base: str = DEFAULT_GIT_HUB_BASE
    load_balance_strategy: str = "balanced"
    pinned_runner: str | None = None

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> "FleetConfig":
        data = raw or {}
        nodes = data.get("preferredNodes", data.get("preferred_nodes", []))
        return cls(
            target_host=str(data.get("targetHost", data.get("target_host", "auto")) or "auto"),
            preferred_nodes=[str(n) for n in nodes] if isinstance(nodes, list) else [],
            git_hub_host=str(data.get("gitHubHost", data.get("git_hub_host", DEFAULT_GIT_HUB_HOST)) or DEFAULT_GIT_HUB_HOST),
            git_hub_base=str(data.get("gitHubBase", data.get("git_hub_base", DEFAULT_GIT_HUB_BASE)) or DEFAULT_GIT_HUB_BASE),
            load_balance_strategy=str(data.get("loadBalanceStrategy", data.get("load_balance_strategy", "balanced"))),
            pinned_runner=data.get("pinnedRunner", data.get("pinned_runner")),
        )


@dataclass
class ExecutionSpec:
    task_id: str
    project: str
    repo_path: str
    title: str
    description: str
    formation: str = "auto"
    complexity: str = "medium"
    risk_tier: str = "medium"
    verify_command: str = ""
    design_doc_path: str | None = None
    reference_repos: list[dict[str, Any]] = field(default_factory=list)
    qa_policy: QaPolicy = field(default_factory=QaPolicy)
    closeout_policy: CloseoutPolicy = field(default_factory=CloseoutPolicy)
    fleet: FleetConfig = field(default_factory=FleetConfig)
    runners: list[str] = field(default_factory=list)
    subtasks: list[dict[str, Any]] = field(default_factory=list)
    dry_run: bool = False

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "ExecutionSpec":
        formation = str(raw.get("formation") or "auto").lower()
        if formation not in FORMATION_MODES:
            formation = "auto"
        complexity = str(raw.get("complexity") or "medium").lower()
        risk_tier = str(raw.get("riskTier", raw.get("risk_tier")) or ("high" if complexity == "complex" else "medium")).lower()
        qa = QaPolicy.from_dict(raw.get("qaPolicy") or raw.get("qa_policy"), risk_tier=risk_tier)
        closeout = CloseoutPolicy.from_dict(raw.get("closeoutPolicy") or raw.get("closeout_policy"))
        fleet = FleetConfig.from_dict(raw.get("fleet"))
        return cls(
            task_id=str(raw.get("taskId", raw.get("task_id", f"task-{int(time.time())}"))),
            project=str(raw.get("project", "default")),
            repo_path=str(raw.get("repoPath", raw.get("repo_path", "."))),
            title=str(raw.get("title", "Untitled Task")),
            description=str(raw.get("description", "")),
            formation=formation,
            complexity=complexity,
            risk_tier=qa.risk_tier,
            verify_command=str(raw.get("verifyCommand", raw.get("verify_command", ""))),
            design_doc_path=raw.get("designDocPath", raw.get("design_doc_path")),
            reference_repos=list(raw.get("referenceRepos", raw.get("reference_repos", [])) or []),
            qa_policy=qa,
            closeout_policy=closeout,
            fleet=fleet,
            runners=list(raw.get("runners") or []),
            subtasks=list(raw.get("subtasks") or []),
            dry_run=bool(raw.get("dryRun", raw.get("dry_run", False))),
        )


@dataclass
class AuditVerdict:
    passed: bool
    verify_passed: bool
    auditor_runner: str
    summary: str
    defects: list[str] = field(default_factory=list)
    error_fingerprint: str = ""
    verify_output_tail: str = ""
    skipped_audit: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class CloseoutResult:
    ok: bool
    policy: str
    status: str  # committed | merged | pr_open | cleaned | failed
    commit_sha: str | None = None
    target_branch: str | None = None
    work_branch: str | None = None
    pr_url: str | None = None
    cleaned_worktrees: bool = False
    cleaned_branches: bool = False
    cleaned_temp_dirs: bool = False
    cleaned_terminals: bool = False
    summary: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class FleetNode:
    id: str
    host_alias: str
    hostname: str | None = None
    os: str = "linux"
    is_local: bool = False
    online: bool = False
    executor_kind: str = "ssh_tmux"  # herdr | ssh_tmux
    load1: float | None = None
    ncpu: int | None = None
    mem_free_mb: int | None = None
    gpus: list[dict[str, Any]] = field(default_factory=list)
    available_clis: list[str] = field(default_factory=list)
    active_jobs: int = 0
    git_hub_ready: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class EventEmitter:
    """Emits NDJSON events (`--json-events`) for OPC OS live observability."""

    def __init__(self, json_mode: bool = False, stream: Any = None, callback: Callable[[dict[str, Any]], None] | None = None):
        self.json_mode = json_mode
        self.stream = stream or sys.stdout
        self.callback = callback
        self.history: list[dict[str, Any]] = []

    def emit(self, event_type: str, **payload: Any) -> dict[str, Any]:
        evt = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "event": event_type,
            **payload,
        }
        self.history.append(evt)
        if self.callback:
            self.callback(evt)
        if self.json_mode:
            self.stream.write(json.dumps(evt, ensure_ascii=False) + "\n")
            self.stream.flush()
        return evt
