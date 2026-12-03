"""Risk-based QA and Git closeout for hflow v2."""

from __future__ import annotations

import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import time
from typing import Any

try:
    from .contracts import AuditVerdict, CloseoutResult, EventEmitter, ExecutionSpec
except ImportError:
    from contracts import AuditVerdict, CloseoutResult, EventEmitter, ExecutionSpec


HETEROGENEOUS_AUDIT_PAIRS = {
    "codex": "claude",
    "claude": "codex",
    "grok": "agy",
    "cursor-mid": "claude",
    "cursor-low": "claude",
    "cursor-high": "codex",
    "cursor-sonnet": "codex",
    "cursor-glm": "grok",
    "agy": "codex",
    "omp": "grok",
    "glm-5.3": "grok",
}

_FIX_ALTERNATIVES = {"grok": "cursor-mid", "cursor-mid": "grok",
                     "codex": "claude", "claude": "codex"}


def runner_family(runner: str) -> str:
    name, _, model = runner.lower().partition(":")
    if model:
        for prefix, family in (
            ("claude", "claude"), ("sonnet", "claude"), ("opus", "claude"),
            ("grok", "grok"), ("gemini", "gemini"), ("glm", "glm"),
            ("gpt", "openai"), ("codex", "openai"),
        ):
            if re.search(rf"(?:^|[/._-]){prefix}", model):
                return family
        return model.split("/")[-1]
    if name in {"cursor-mid", "cursor-low", "cursor", "cursor-agent", "grok-cli",
                "mid", "mid-auto", "grok-auto", "grok-balance", "grok-mid"}:
        return "grok"
    if name in {"cursor-high", "cursor-sonnet", "cursor-opus", "opus", "sonnet"}:
        return "claude"
    if name == "cursor-glm" or name.startswith("glm"):
        return "glm"
    return {"codex": "openai", "agy": "gemini"}.get(name, name)


def select_audit_runner(primary_runner: str, available: list[str] | None = None) -> str:
    primary = primary_runner.lower()
    family = runner_family(primary)
    preferred = HETEROGENEOUS_AUDIT_PAIRS.get(primary)
    if preferred is None:
        preferred = {"openai": "claude", "claude": "codex", "gemini": "codex",
                     "glm": "grok", "grok": "agy"}.get(family, "codex")
    pool = available if available is not None else [preferred, *HETEROGENEOUS_AUDIT_PAIRS]
    if preferred in pool and runner_family(preferred) != family:
        return preferred
    return next(
        (runner for runner in pool if runner_family(runner) != family),
        next((runner for runner in pool if runner.lower() != primary), primary_runner),
    )


_ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_TIMESTAMP = re.compile(
    r"\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?"
    r"|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b"
)
_PATH = re.compile(r"""(?<![\w:])(?:[A-Za-z]:[\\/]|[~.]?[\\/]|\.\.[\\/]|[\w.-]+[\\/])(?:[^\s"'<>|,;:()]+)""")
_LOCATION = re.compile(r"(?i)\b(line|column)\s+\d+|:\d+(?::\d+)?\b|\(\d+,\s*\d+\)")
_DURATION = re.compile(r"\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)\b")
_ERROR_LINE = re.compile(r"(?i)\b(?:\w*error|\w*exception|fail\w*|fatal|panic|defect)\b")


def compute_error_fingerprint(text: str) -> str:
    cleaned = _ANSI.sub("", text)
    cleaned = _TIMESTAMP.sub("<time>", cleaned)
    cleaned = _PATH.sub("<path>", cleaned)
    cleaned = _LOCATION.sub(lambda match: (match[1] or "") + " <line>", cleaned)
    cleaned = _DURATION.sub("<duration>", cleaned)
    lines = [line.strip() for line in cleaned.splitlines() if line.strip()]
    signature = " ".join(" ".join(line.lower().split())
                         for line in (list(filter(_ERROR_LINE.search, lines)) or lines))
    return hashlib.sha256(signature.encode("utf-8")).hexdigest()


def next_escalation_action(
    current_mode: str, primary_runner: str, consecutive_same_error: int, total_round: int,
) -> dict | None:
    if consecutive_same_error >= 4 or total_round in (4, 7):
        next_mode = "pair" if current_mode in ("solo", "decompose", "relay") else "race"
        reason = (f"Same error in {consecutive_same_error} consecutive rounds"
                  if consecutive_same_error >= 4 else f"QA reached round {total_round}")
        return {"action": "escalate_formation", "next_mode": next_mode, "reason": reason}
    if consecutive_same_error == 2:
        return {
            "action": "switch_runner",
            "next_runner": _FIX_ALTERNATIVES.get(primary_runner) or select_audit_runner(primary_runner),
            "reason": "Same error in two consecutive rounds",
        }
    return None


def _qa_risk(spec: ExecutionSpec) -> str:
    # ExecutionSpec.from_dict synchronizes these fields. Direct construction can set either.
    return spec.risk_tier if spec.qa_policy.risk_tier == "medium" else spec.qa_policy.risk_tier


def _verify_result(result: Any) -> tuple[bool, str]:
    if isinstance(result, dict):
        passed = result.get("passed", result.get("ok", result.get("returncode") == 0))
        output = result.get("output") or "\n".join(
            str(result.get(key) or "") for key in ("stdout", "stderr")
        ).strip()
        return bool(passed), str(output)
    if isinstance(result, tuple):
        passed, output = result
        return (passed if isinstance(passed, bool) else passed == 0), str(output)
    if hasattr(result, "returncode"):
        return result.returncode == 0, "\n".join(
            part for part in (result.stdout, result.stderr) if part
        )
    if isinstance(result, bool):
        return result, ""
    return result == 0, ""


def _audit_verdict(result: Any, runner: str, verify_passed: bool, verify_output: str = "") -> AuditVerdict:
    if isinstance(result, AuditVerdict):
        result = result.to_dict()
    if isinstance(result, bool):
        result = {"passed": result}
    if not isinstance(result, dict):
        raise TypeError("Audit callback must return an AuditVerdict, dict or bool")
    defects = result.get("defects") or []
    if isinstance(defects, str):
        defects = [defects]
    passed = bool(result.get("passed", result.get("ok", False)))
    return AuditVerdict(
        passed=passed and verify_passed,
        verify_passed=verify_passed,
        auditor_runner=runner,
        summary=str(result.get("summary") or ("Audit passed" if passed else "Audit failed")),
        defects=[str(defect) for defect in defects],
        error_fingerprint=str(result.get("error_fingerprint") or ""),
        verify_output_tail=verify_output[-4000:],
    )


def run_qa_loop(
    spec: ExecutionSpec, *, work_dir: str, primary_runner: str,
    run_verify_fn, run_audit_fn, run_fix_fn, escalate_fn=None,
    emitter: EventEmitter | None = None, now_fn=time.monotonic, cost_fn=None,
) -> dict:
    """Gate and repair a workspace.

    Callbacks receive verify(command, work_dir), audit(work_dir, runner, *, depth),
    fix(round, defects, feedback, runner), and escalate(action_dict).
    Escalation may return new work_dir, mode and primary_runner. cost_fn may
    supply cumulative cost for this QA run. Otherwise callback cost_usd fields
    are counted as incremental charges. Budgets are checked around callbacks.
    """
    emitter = emitter if emitter is not None else EventEmitter()
    policy = spec.qa_policy
    tier = _qa_risk(spec)
    skip_audit = tier == "trivial" or policy.skip_audit
    max_rounds = min(policy.max_fix_rounds, 3) if tier == "trivial" else policy.max_fix_rounds
    current_mode = spec.formation
    escalation_notes = []
    round_idx = 0
    consecutive = 0
    previous_error = ""
    start = now_fn()
    reported_cost = 0.0
    breaker = None
    verdict = AuditVerdict(False, False, "", "QA did not run", skipped_audit=skip_audit)

    def check_budget(result=None):
        nonlocal reported_cost
        if tier != "high":
            return None
        if isinstance(result, dict) and result.get("cost_usd") is not None:
            reported_cost += float(result["cost_usd"])
        if now_fn() - start >= policy.max_duration_secs:
            return "max_duration_secs"
        if (cost_fn() if cost_fn is not None else reported_cost) >= policy.max_cost_usd:
            return "max_cost_usd"
        return None

    def finish(passed):
        emitter.emit("qa_passed" if passed else "qa_exhausted", round=round_idx,
                     max_rounds=max_rounds, circuit_breaker=breaker, **verdict.to_dict())
        return {"passed": passed, "round": round_idx, "max_rounds": max_rounds,
                "escalations": escalation_notes, "last_verdict": verdict.to_dict(),
                "circuit_breaker": breaker}

    while round_idx < max_rounds:
        breaker = check_budget()
        if breaker:
            break
        round_idx += 1
        emitter.emit("qa_round_start", round=round_idx, max_rounds=max_rounds,
                     runner=primary_runner, mode=current_mode, risk_tier=tier)
        verify_raw = run_verify_fn(spec.verify_command, work_dir) if spec.verify_command else True
        verify_passed, output = _verify_result(verify_raw)
        emitter.emit("verify_result", round=round_idx, passed=verify_passed,
                     verify_passed=verify_passed, skipped=not spec.verify_command,
                     output_tail=output[-4000:])
        defects = [] if verify_passed else ["Verification command failed"]
        verdict = AuditVerdict(verify_passed, verify_passed, "",
                               "Verification passed" if verify_passed else defects[0],
                               defects, verify_output_tail=output[-4000:], skipped_audit=skip_audit)
        breaker = check_budget(verify_raw)
        if breaker:
            break

        if not skip_audit:
            available = getattr(run_audit_fn, "available_runners", None)
            auditor = select_audit_runner(primary_runner, available)
            depth = "strict" if tier == "high" else "lightweight"
            audited = run_audit_fn(work_dir, auditor, depth=depth)
            verdict = _audit_verdict(audited, auditor, True, output)
            audit_passed = verdict.passed
            if not audit_passed:
                defects += verdict.defects or [verdict.summary]
            verdict.verify_passed = verify_passed
            verdict.passed = verify_passed and audit_passed
            verdict.defects = defects
            if not verify_passed and audit_passed:
                verdict.summary = defects[0]
            emitter.emit("audit_result", round=round_idx, depth=depth, **verdict.to_dict())
            breaker = check_budget(audited)
            if breaker:
                break

        if verdict.passed:
            return finish(True)

        feedback_parts = [verdict.summary, *defects]
        if not verify_passed and output:
            feedback_parts.append(output[-4000:])
        feedback = "\n".join(dict.fromkeys(feedback_parts))
        signature = output or "Verification command failed"
        if verify_passed:
            signature = verdict.error_fingerprint or "\n".join(defects)
        fingerprint = compute_error_fingerprint(signature)
        verdict.error_fingerprint = fingerprint
        consecutive = consecutive + 1 if fingerprint == previous_error else 1
        previous_error = fingerprint
        if round_idx == max_rounds:
            break

        action = (next_escalation_action(current_mode, primary_runner, consecutive, round_idx)
                  if policy.enable_auto_escalation else None)
        if action is not None:
            action.update(round=round_idx, work_dir=work_dir, primary_runner=primary_runner,
                          current_mode=current_mode, defects=defects, feedback_text=feedback,
                          error_fingerprint=fingerprint)
            emitter.emit("qa_escalation", **action)
            destination = action.get("next_runner") or action["next_mode"]
            escalation_notes.append(f"Round {round_idx}: {action['reason']} → {destination}")
            update = (escalate_fn(action) if escalate_fn is not None else None) or {}
            if not update.get("applied", True):
                update = {"primary_runner": primary_runner, "mode": current_mode}
            current_mode = update.get("mode", action.get("next_mode", current_mode))
            primary_runner = update.get("primary_runner", action.get("next_runner", primary_runner))
            work_dir = update.get("work_dir", work_dir)
            breaker = check_budget(update)
            if breaker:
                break

        emitter.emit("qa_fix_dispatched", round=round_idx, runner=primary_runner,
                     defects=defects, error_fingerprint=fingerprint)
        repaired = run_fix_fn(round_idx, defects, feedback, primary_runner)
        breaker = check_budget(repaired)
        if breaker:
            break

    verdict.passed = False
    if breaker:
        verdict.summary = f"QA circuit breaker reached {breaker}"
    return finish(False)


def _default_closeout_cmd(argv, *, cwd):
    return subprocess.run(argv, cwd=cwd, capture_output=True, text=True)


def _safe_temp_dir(path: Path, repo: Path, work: Path) -> bool:
    if path == repo or path == work or path in repo.parents or path in work.parents:
        return False
    if Path("/tmp").resolve() in path.parents:
        return True
    return any(
        (base / name) in path.parents
        for base in (repo, work)
        for name in (".hflow", "factory-worktrees")
    )


def run_closeout(
    spec: ExecutionSpec, *, repo_path: str, work_dir: str | None = None,
    work_branch: str | None = None, target_branch: str | None = None,
    temp_dirs: list[str] | None = None, cleanup_terminals_fn=None, cleanup_remote_fn=None,
    run_cmd=None, emitter: EventEmitter | None = None,
) -> CloseoutResult:
    """Commit verified work, land it, and clean up disposable resources."""
    emitter = emitter if emitter is not None else EventEmitter()
    run_cmd = run_cmd or _default_closeout_cmd
    repo = Path(repo_path).expanduser().resolve()
    work = Path(work_dir).expanduser().resolve() if work_dir else repo
    policy = spec.closeout_policy
    open_pr = policy.protected_repo or policy.mode == "open_pr"
    result = CloseoutResult(False, "open_pr" if open_pr else "auto_merge", "failed",
                            target_branch=target_branch, work_branch=work_branch)
    notes = []
    emitter.emit("closeout_started", task_id=spec.task_id, policy=result.policy)

    def command(*args, cwd=repo):
        return run_cmd(list(args), cwd=str(cwd))

    def require(*args, cwd=repo):
        response = command(*args, cwd=cwd)
        if response.returncode:
            raise RuntimeError(f"{' '.join(args)}: {(response.stderr or response.stdout).strip()}")
        return response.stdout.strip()

    def cleanup_callback(label, callback):
        if callback is None:
            return False
        try:
            outcome = callback()
            if outcome is False or (isinstance(outcome, dict) and outcome.get("ok") is False):
                raise RuntimeError("callback reported failure")
            return True
        except Exception as exc:
            notes.append(f"{label}: {exc}")
            return False

    def cleanup_git():
        if work != repo:
            if not work.exists():
                result.cleaned_worktrees = True
            else:
                require("git", "worktree", "remove", "--force", str(work))
                result.cleaned_worktrees = True
            require("git", "worktree", "prune")
        branch = result.work_branch
        if (branch and branch != result.target_branch and branch.startswith(("hf-", "opc/"))
                and result.status == "merged"):
            exists = command("git", "show-ref", "--verify", "--quiet", f"refs/heads/{branch}")
            if exists.returncode == 1:
                result.cleaned_branches = True
            elif exists.returncode == 0:
                ancestor = command("git", "merge-base", "--is-ancestor", branch, result.target_branch)
                if ancestor.returncode == 0:
                    require("git", "branch", "-D", branch)
                    result.cleaned_branches = True
                else:
                    notes.append(f"Temporary branch {branch} is no longer known to be merged")
            else:
                raise RuntimeError(f"Cannot check temporary branch {branch}: {exists.stderr.strip()}")

    try:
        if spec.dry_run:
            result.ok = True
            result.status = "cleaned"
            notes.append("Dry run")
            return result

        current = require("git", "branch", "--show-current", cwd=work)
        if work_branch and work_branch != current:
            raise RuntimeError(f"Expected work branch {work_branch}, found {current or 'detached HEAD'}")
        result.work_branch = work_branch or current or None
        if not result.target_branch:
            origin_head = command("git", "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD")
            candidates = []
            if origin_head.returncode == 0:
                candidates.append(origin_head.stdout.strip().removeprefix("origin/"))
            candidates.extend(("main", "master"))
            for candidate in dict.fromkeys(candidates):
                if command("git", "show-ref", "--verify", "--quiet", f"refs/heads/{candidate}").returncode == 0:
                    result.target_branch = candidate
                    break
            if not result.target_branch:
                result.target_branch = require("git", "branch", "--show-current") or None
        if not result.target_branch or not result.work_branch:
            raise RuntimeError("A named work branch and target branch are required")
        if result.target_branch.startswith("-"):
            raise RuntimeError("Invalid target branch")
        if open_pr and result.work_branch == result.target_branch:
            raise RuntimeError("PR closeout requires a separate work branch")

        changes = ("--", ".", ":(exclude,top).hflow/checkpoint.json")
        dirty = require("git", "status", "--porcelain", "--untracked-files=all", *changes, cwd=work)
        if dirty:
            require("git", "add", "-A", *changes, cwd=work)
            staged = command("git", "diff", "--cached", "--quiet", *changes, cwd=work)
            if staged.returncode == 1:
                title = " ".join(spec.title.split())
                conventional = re.match(r"^(fix|feat)(?:\([^)]+\))?!?:\s*(.*)$", title, re.I)
                kind = conventional[1].lower() if conventional else (
                    "fix" if re.match(r"^(fix|repair|bugfix)\b", title, re.I) else "feat"
                )
                subject = conventional[2] if conventional else title
                scope = re.sub(r"[^\w./-]+", "-", spec.project).strip("-") or "project"
                digest = getattr(spec, "verify_digest", None) or hashlib.sha256(
                    spec.verify_command.encode("utf-8")
                ).hexdigest()
                trailers = (f"Task-ID: {' '.join(spec.task_id.split())}\n"
                            f"Formation: {spec.formation}\nVerify-Digest: {digest}")
                require("git", "commit", "--only", "-m", f"{kind}({scope}): {subject}",
                        "-m", trailers, *changes, cwd=work)
            elif staged.returncode != 0:
                raise RuntimeError(staged.stderr.strip() or "Unable to inspect staged changes")
        result.commit_sha = require("git", "rev-parse", "HEAD", cwd=work)
        result.status = "committed"

        if open_pr:
            require("git", "push", "-u", "origin", result.work_branch, cwd=work)
            try:
                pr = require("gh", "pr", "create", "--fill", "--base", result.target_branch,
                             "--head", result.work_branch, cwd=work)
                match = re.search(r"https?://[^\s<>]+/pull/\d+", pr)
                if match:
                    result.pr_url = match[0]
                    result.status = "pr_open"
                else:
                    notes.append("gh pr create returned no PR URL")
            except (OSError, RuntimeError) as exc:
                notes.append(f"PR creation: {exc}")
        else:
            original = require("git", "branch", "--show-current")
            if original != result.target_branch:
                require("git", "checkout", result.target_branch)
            if result.work_branch != result.target_branch:
                merge = command("git", "merge", "--ff", "--no-edit", result.work_branch)
                if merge.returncode:
                    if command("git", "rev-parse", "--verify", "--quiet", "MERGE_HEAD").returncode == 0:
                        require("git", "merge", "--abort")
                    if original and original != result.target_branch:
                        require("git", "checkout", original)
                    raise RuntimeError(f"Merge {result.work_branch}: {merge.stderr.strip() or merge.stdout.strip()}")
            result.status = "merged"
            if policy.auto_push:
                try:
                    require("git", "push", "origin", result.target_branch)
                except (OSError, RuntimeError) as exc:
                    result.status = "failed"
                    raise RuntimeError(f"Merged locally into {result.target_branch}. Push failed: {exc}") from exc
        result.ok = True

        if policy.cleanup_all:
            result.cleaned_terminals = cleanup_callback("Terminal cleanup", cleanup_terminals_fn)
            try:
                cleanup_git()
            except (OSError, RuntimeError) as exc:
                notes.append(f"Git cleanup: {exc}")
            result.cleaned_temp_dirs = True
            for path_str in temp_dirs or []:
                try:
                    path = Path(path_str).expanduser()
                    path = path if path.is_absolute() else repo / path
                    resolved = path.resolve()
                    if not _safe_temp_dir(resolved, repo, work):
                        raise ValueError(f"Refused to remove {path}")
                    if path.is_symlink():
                        path.unlink()
                    elif path.exists():
                        shutil.rmtree(path)
                except (OSError, RuntimeError, ValueError) as exc:
                    result.cleaned_temp_dirs = False
                    notes.append(f"Temporary directory cleanup: {exc}")
            cleanup_callback("Remote cleanup", cleanup_remote_fn)
    except (OSError, RuntimeError) as exc:
        notes.append(str(exc))
    finally:
        result.summary = " | ".join(notes) or result.status
        emitter.emit("closeout_completed", task_id=spec.task_id, **result.to_dict())

    return result
