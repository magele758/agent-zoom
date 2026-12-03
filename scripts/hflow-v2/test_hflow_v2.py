"""Stdlib tests for hflow v2 contracts, fleet, QA/closeout, and formations."""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import contracts
import fleet
from contracts import CloseoutPolicy, EventEmitter, ExecutionSpec, FleetNode, QaPolicy

try:
    import modes
    import qa_closeout
except ModuleNotFoundError:
    modes = None
    qa_closeout = None


def _cp(argv, code=0, out="", err=""):
    return subprocess.CompletedProcess(list(argv), code, stdout=out, stderr=err)


def _ssh_host(argv):
    if not argv or argv[0] != "ssh":
        return None
    index = 1
    while index < len(argv):
        if argv[index] == "-o":
            index += 2
            continue
        if str(argv[index]).startswith("-"):
            index += 1
            continue
        return argv[index]
    return None


def _spec(**overrides) -> ExecutionSpec:
    raw = {
        "taskId": "task-1",
        "project": "opc",
        "repoPath": "/tmp/repo",
        "title": "Add fleet",
        "description": "implement the feature",
        "verifyCommand": "pytest -q",
        "runners": ["codex", "claude", "grok"],
    }
    raw.update(overrides)
    return ExecutionSpec.from_dict(raw)


LINUX_GPU = """OS=Linux
NCPU=32
LOAD1=1.50
MEM_MB=64000
HC=no
GPU=NVIDIA GeForce RTX 4090, 15, 20000
CLI=codex
CLI=claude
CLI=not-a-cli
TMUX=hf-task-a
TMUX=other
TMUX=hf-task-b
GIT_HUB=yes
PROBE_OK=1
"""

DARWIN_HC = """OS=Darwin
NCPU=10
LOAD1=2.5
MEM_MB=8192
HC=yes
GIT_HUB=no
CLI=codex
PROBE_OK=1
"""

DARWIN_NO_HC = DARWIN_HC.replace("HC=yes", "HC=no")

SSH_CONFIG = """
# jump hosts and wildcards must be ignored
Host jms
    HostName jump.internal
    User jump

Host cqjump
    HostName cq.example.com
    User jump

Host mac-remote
    HostName 10.1.1.8
    User me

Host *.cloud
    User cloud

Host *
    User default
    ForwardAgent yes

Host ?
    HostName bad.example

Include computed

Host ubuntu1
    HostName 10.0.0.11
    User penglei
    Port 22
    ProxyJump jms

Host ubuntu2
    HostName 10.0.0.12
    User penglei
    Port 2222

Host Win4090
    HostName 10.0.0.40
    User penglei

Host mymac
    HostName=10.9.9.9

Host H20-1 H20-2
    HostName 10.0.0.50
    User gpu
    Port 22

Match host jms
    User nope
"""


class TestContracts(unittest.TestCase):
    def test_execution_spec_from_dict(self):
        spec = ExecutionSpec.from_dict(
            {
                "taskId": "t1",
                "project": "opc",
                "repoPath": "/tmp/repo",
                "title": "Add fleet",
                "description": "wire ssh",
                "formation": "not-a-mode",
                "complexity": "complex",
                "verifyCommand": "pytest -q",
                "dryRun": True,
                "runners": ["codex"],
                "subtasks": [{"id": "a"}],
                "referenceRepos": [{"url": "https://example.com/r"}],
                "fleet": {"targetHost": "ubuntu2", "gitHubHost": "ubuntu2", "preferredNodes": ["ubuntu2"]},
            }
        )
        self.assertEqual(spec.task_id, "t1")
        self.assertEqual(spec.repo_path, "/tmp/repo")
        self.assertEqual(spec.formation, "auto")
        self.assertEqual(spec.complexity, "complex")
        self.assertEqual(spec.risk_tier, "high")
        self.assertEqual(spec.qa_policy.risk_tier, "high")
        self.assertEqual(spec.verify_command, "pytest -q")
        self.assertTrue(spec.dry_run)
        self.assertEqual(spec.runners, ["codex"])
        self.assertEqual(spec.subtasks, [{"id": "a"}])
        self.assertEqual(spec.fleet.target_host, "ubuntu2")
        self.assertEqual(spec.fleet.git_hub_host, "ubuntu2")
        self.assertEqual(spec.fleet.preferred_nodes, ["ubuntu2"])
        self.assertEqual(spec.reference_repos[0]["url"], "https://example.com/r")

    def test_qa_policy_dynamic_defaults(self):
        trivial = QaPolicy.from_dict({}, risk_tier="trivial")
        self.assertEqual(trivial.risk_tier, "trivial")
        self.assertTrue(trivial.skip_audit)
        self.assertEqual(trivial.max_fix_rounds, 3)

        medium = QaPolicy.from_dict(None, risk_tier="medium")
        self.assertEqual(medium.risk_tier, "medium")
        self.assertFalse(medium.skip_audit)
        self.assertEqual(medium.max_fix_rounds, contracts.DEFAULT_MAX_FIX_ROUNDS)
        self.assertTrue(medium.enable_auto_escalation)

        explicit = QaPolicy.from_dict({"riskTier": "trivial", "skipAudit": False, "maxFixRounds": 1})
        self.assertFalse(explicit.skip_audit)
        self.assertEqual(explicit.max_fix_rounds, 1)

        clamped = QaPolicy.from_dict({"risk_tier": "high", "max_fix_rounds": 99})
        self.assertEqual(clamped.risk_tier, "high")
        self.assertEqual(clamped.max_fix_rounds, 20)
        self.assertEqual(QaPolicy.from_dict({"riskTier": "nope"}).risk_tier, "medium")

    def test_closeout_protected_repo_override(self):
        protected = CloseoutPolicy.from_dict(
            {"mode": "auto_merge", "protectedRepo": True, "autoPush": True, "cleanupAll": True}
        )
        self.assertEqual(protected.mode, "open_pr")
        self.assertTrue(protected.protected_repo)
        self.assertTrue(protected.auto_push)
        self.assertTrue(protected.cleanup_all)

        default = CloseoutPolicy.from_dict({})
        self.assertEqual(default.mode, "auto_merge")
        self.assertFalse(default.protected_repo)
        self.assertTrue(default.cleanup_all)

        invalid = CloseoutPolicy.from_dict({"mode": "delete-main"})
        self.assertEqual(invalid.mode, "auto_merge")

    def test_event_emitter_ndjson(self):
        buffer = io.StringIO()
        seen = []
        emitter = EventEmitter(json_mode=True, stream=buffer, callback=seen.append)
        event = emitter.emit("qa_passed", task="t1", ok=True)
        payload = json.loads(buffer.getvalue())
        self.assertEqual(payload["event"], "qa_passed")
        self.assertEqual(payload["task"], "t1")
        self.assertTrue(payload["ok"])
        self.assertIn("ts", payload)
        self.assertEqual(emitter.history, [event])
        self.assertEqual(seen, [event])

        silent = io.StringIO()
        EventEmitter(json_mode=False, stream=silent).emit("hidden")
        self.assertEqual(silent.getvalue(), "")


class TestParseSshConfig(unittest.TestCase):
    def test_keeps_compute_hosts_and_skips_jumps_and_wildcards(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "config"
            path.write_text(SSH_CONFIG, encoding="utf-8")
            hosts = fleet.parse_ssh_config(str(path))
        aliases = [item["host"] for item in hosts]
        self.assertEqual(aliases, ["ubuntu1", "ubuntu2", "Win4090", "mymac", "H20-1", "H20-2"])
        by_alias = {item["host"]: item for item in hosts}
        self.assertEqual(by_alias["ubuntu1"]["hostname"], "10.0.0.11")
        self.assertEqual(by_alias["ubuntu1"]["user"], "penglei")
        self.assertEqual(by_alias["ubuntu1"]["port"], "22")
        self.assertEqual(by_alias["ubuntu2"]["port"], "2222")
        self.assertEqual(by_alias["Win4090"]["hostname"], "10.0.0.40")
        self.assertEqual(by_alias["mymac"]["hostname"], "10.9.9.9")
        self.assertEqual(by_alias["H20-1"]["user"], "gpu")
        self.assertEqual(by_alias["H20-2"]["hostname"], "10.0.0.50")
        self.assertTrue(all(isinstance(value, str) for item in hosts for value in item.values()))

    def test_skip_patterns_are_configurable_and_missing_file_is_empty(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "config"
            path.write_text(SSH_CONFIG, encoding="utf-8")
            kept = {item["host"] for item in fleet.parse_ssh_config(str(path), skip_patterns=[])}
            self.assertIn("jms", kept)
            self.assertIn("mac-remote", kept)
            self.assertNotIn("*", kept)
            self.assertNotIn("?", kept)
            skipped = {item["host"] for item in fleet.parse_ssh_config(str(path), skip_patterns=["ubuntu1", "Win4090"])}
            self.assertNotIn("ubuntu1", skipped)
            self.assertNotIn("Win4090", skipped)
            self.assertIn("ubuntu2", skipped)
            self.assertEqual(fleet.parse_ssh_config(str(Path(temp) / "missing")), [])


class TestProbeAndSelect(unittest.TestCase):
    def test_probe_node_parses_gpu_cli_jobs_and_survives_ssh_failure(self):
        calls = []

        def run_cmd(argv, timeout=None):
            calls.append((list(argv), timeout))
            return _cp(argv, 0, LINUX_GPU)

        node = fleet.probe_node("ubuntu1", hostname="10.0.0.11", timeout=6, run_cmd=run_cmd)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0][0], "ssh")
        self.assertEqual(calls[0][1], 6)
        self.assertEqual(_ssh_host(calls[0][0]), "ubuntu1")
        for opt in fleet.SSH_BASE_OPTS:
            self.assertIn(opt, calls[0][0])
        script = calls[0][0][-1]
        for snippet in ("uname -s", "nproc", "nvidia-smi", "tmux ls", "opc-git-hub", "cursor-agent"):
            self.assertIn(snippet, script)
        self.assertTrue(node.online)
        self.assertEqual(node.id, "ubuntu1")
        self.assertEqual(node.hostname, "10.0.0.11")
        self.assertEqual(node.os, "linux")
        self.assertEqual(node.executor_kind, "ssh_tmux")
        self.assertEqual(node.ncpu, 32)
        self.assertEqual(node.load1, 1.5)
        self.assertEqual(node.mem_free_mb, 64000)
        self.assertEqual(node.gpus, [{"name": "NVIDIA GeForce RTX 4090", "utilPct": 15, "memoryMb": 20000}])
        self.assertEqual(node.available_clis, ["codex", "claude"])
        self.assertEqual(node.active_jobs, 2)
        self.assertTrue(node.git_hub_ready)
        self.assertFalse(node.is_local)

        def local_cmd(argv, timeout=None):
            calls.append(list(argv))
            return _cp(argv, 0, DARWIN_HC)

        local = fleet.probe_node("local", is_local=True, run_cmd=local_cmd)
        self.assertEqual(calls[-1][0], "bash")
        self.assertNotIn("ssh", calls[-1])
        self.assertTrue(local.online)
        self.assertEqual(local.os, "darwin")
        self.assertEqual(local.executor_kind, "herdr")
        no_hc = fleet.probe_node("local", is_local=True, run_cmd=lambda argv, timeout=None: _cp(argv, 0, DARWIN_NO_HC))
        self.assertEqual(no_hc.executor_kind, "ssh_tmux")
        remote_mac = fleet.probe_node("mymac", run_cmd=lambda argv, timeout=None: _cp(argv, 0, DARWIN_HC))
        self.assertEqual(remote_mac.executor_kind, "ssh_tmux")

        def timed_out(argv, timeout=None):
            raise subprocess.TimeoutExpired(argv, timeout or 1)

        dead = fleet.probe_node("ubuntu2", hostname="10.0.0.12", run_cmd=timed_out)
        self.assertFalse(dead.online)
        self.assertEqual(dead.hostname, "10.0.0.12")
        self.assertEqual(dead.executor_kind, "ssh_tmux")
        refused = fleet.probe_node("ubuntu2", run_cmd=lambda argv, timeout=None: _cp(argv, 255, "", "Connection refused"))
        self.assertFalse(refused.online)

    def test_probe_fleet_runs_concurrently_and_records_unreachable_hosts(self):
        inflight = {"now": 0, "max": 0}
        lock = threading.Lock()

        def run_cmd(argv, timeout=None):
            with lock:
                inflight["now"] += 1
                inflight["max"] = max(inflight["max"], inflight["now"])
            try:
                time.sleep(0.12)
                host = _ssh_host(argv)
                if host is None:
                    return _cp(argv, 0, DARWIN_HC)
                if host == "deadhost":
                    raise subprocess.TimeoutExpired(argv, timeout or 1)
                if host == "ubuntu1":
                    return _cp(argv, 0, LINUX_GPU)
                return _cp(argv, 255, "", "missing")
            finally:
                with lock:
                    inflight["now"] -= 1

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "config"
            path.write_text(
                "Host ubuntu1\n  HostName 10.0.0.11\n  User penglei\n\nHost deadhost\n  HostName 10.9.9.1\n  User penglei\n",
                encoding="utf-8",
            )
            nodes = fleet.probe_fleet(str(path), include_local=True, max_workers=6, run_cmd=run_cmd)
        self.assertEqual([node.host_alias for node in nodes], ["local", "ubuntu1", "deadhost"])
        self.assertGreaterEqual(inflight["max"], 2)
        self.assertTrue(nodes[0].is_local and nodes[0].online and nodes[0].executor_kind == "herdr")
        self.assertTrue(nodes[1].online and nodes[1].gpus and "codex" in nodes[1].available_clis)
        self.assertFalse(nodes[2].online)
        self.assertEqual(nodes[1].hostname, "10.0.0.11")

    def test_select_node_pins_host_prefers_gpu_and_lowest_load(self):
        local = FleetNode(
            id="local", host_alias="local", is_local=True, online=True, executor_kind="herdr",
            load1=2.0, ncpu=8, active_jobs=0, available_clis=["codex"], os="darwin",
        )
        idle_gpu = FleetNode(
            id="node-gpu", host_alias="ubuntu1", online=True, load1=0.5, ncpu=32, active_jobs=0,
            available_clis=["codex", "agy"], gpus=[{"name": "A100", "utilPct": 3}],
        )
        busy = FleetNode(
            id="ubuntu2", host_alias="ubuntu2", online=True, load1=8.0, ncpu=8, active_jobs=3,
            available_clis=["claude"],
        )
        offline_gpu = FleetNode(
            id="Win4090", host_alias="Win4090", online=False, load1=0.0, ncpu=16,
            gpus=[{"name": "4090", "utilPct": 0}], available_clis=["codex"],
        )
        nodes = [local, idle_gpu, busy, offline_gpu]

        self.assertEqual(fleet.select_node(nodes, preferred_host="ubuntu2").host_alias, "ubuntu2")
        self.assertEqual(fleet.select_node(nodes, preferred_host="node-gpu").host_alias, "ubuntu1")
        self.assertIsNone(fleet.select_node(nodes, preferred_host="Win4090"))
        self.assertIsNone(fleet.select_node(nodes, preferred_host="ubuntu2", need_gpu=True))
        self.assertEqual(fleet.select_node(nodes, need_gpu=True).host_alias, "ubuntu1")
        self.assertEqual(fleet.select_node(nodes).host_alias, "ubuntu1")
        self.assertEqual(fleet.select_node(nodes, required_cli="claude").host_alias, "ubuntu2")
        self.assertIsNone(fleet.select_node(nodes, required_cli="agy", exclude_hosts={"ubuntu1"}))
        self.assertEqual(fleet.select_node(nodes, preferred_host="local").host_alias, "local")

        tied_remote = FleetNode(
            id="remote", host_alias="remote", online=True, load1=1.0, ncpu=1, active_jobs=0,
            available_clis=["codex"], executor_kind="ssh_tmux",
        )
        tied_local = FleetNode(
            id="local", host_alias="local", is_local=True, online=True, load1=1.0, ncpu=1, active_jobs=0,
            available_clis=["codex"], executor_kind="herdr",
        )
        self.assertEqual(fleet.select_node([tied_remote, tied_local]).host_alias, "local")

        loaded_local = FleetNode(
            id="local", host_alias="local", is_local=True, online=True, load1=3.0, ncpu=1,
            active_jobs=0, available_clis=["codex"], executor_kind="herdr",
        )
        idle_remote = FleetNode(
            id="remote", host_alias="remote", online=True, load1=0.2, ncpu=1, active_jobs=0,
            available_clis=["codex"], executor_kind="ssh_tmux",
        )
        self.assertEqual(fleet.select_node([loaded_local, idle_remote]).host_alias, "remote")

        bare = FleetNode(id="bare", host_alias="bare", online=True, load1=1, ncpu=1, active_jobs=0, available_clis=[])
        with_cli = FleetNode(
            id="with-cli", host_alias="with-cli", online=True, load1=1, ncpu=1, active_jobs=0,
            available_clis=["grok"],
        )
        self.assertEqual(fleet.select_node([bare, with_cli]).host_alias, "with-cli")
        self.assertIsNone(fleet.select_node([bare], need_gpu=True))


class TestGitBranchHub(unittest.TestCase):
    def test_slug_and_bare_url(self):
        hub = fleet.GitBranchHub()
        self.assertEqual(hub.hub_host, "ubuntu2")
        self.assertEqual(hub.repo_slug("/Users/me/My Repo.git"), "My-Repo")
        self.assertEqual(hub.repo_slug("https://example.com/Org/agent-chatroom.git"), "agent-chatroom")
        self.assertEqual(hub.repo_slug(".."), "repo")
        self.assertTrue(__import__("re").fullmatch(r"[A-Za-z0-9._-]+", hub.repo_slug("a b!@#")))
        self.assertEqual(hub.bare_remote_url("agent-chatroom"), "ssh://ubuntu2/~/opc-git-hub/agent-chatroom.git")
        custom = fleet.GitBranchHub("box", "/srv/git")
        self.assertEqual(custom.bare_remote_url("slug"), "ssh://box//srv/git/slug.git")

    def test_bare_init_push_prepare_fetch_and_cleanup(self):
        calls = []

        def run_cmd(argv, timeout=None):
            calls.append(list(argv))
            if argv[0] == "ssh":
                remote = argv[-1]
                if "echo hub-ok" in remote:
                    return _cp(argv, 0, "hub-ok\n")
                return _cp(argv, 0, "/home/u/.opc-worktrees/agent-chatroom/task-1-w1\n")
            if argv[0] == "git":
                return _cp(argv, 0, "")
            return _cp(argv, 1, "", "unexpected")

        hub = fleet.GitBranchHub(run_cmd=run_cmd)
        self.assertTrue(hub.check_hub_reachable())
        ok, url = hub.ensure_bare_repo("agent-chatroom")
        self.assertTrue(ok)
        self.assertEqual(url, "ssh://ubuntu2/~/opc-git-hub/agent-chatroom.git")
        init_cmd = next(cmd[-1] for cmd in calls if cmd[0] == "ssh" and "git init --bare" in cmd[-1])
        self.assertIn("mkdir -p ~/opc-git-hub", init_cmd)
        self.assertIn("test -d ~/opc-git-hub/agent-chatroom.git", init_cmd)
        self.assertIn("git init --bare ~/opc-git-hub/agent-chatroom.git", init_cmd)

        pushed = hub.push_base_branch("/src/repo", "agent-chatroom", "task-1", "HEAD")
        self.assertFalse(pushed["fallback_origin"])
        self.assertTrue(pushed["ok"])
        self.assertEqual(pushed["remote"], url)
        self.assertEqual(pushed["branch"], "opc/task-1/base")
        push_argv = next(cmd for cmd in calls if cmd[0] == "git" and "push" in cmd)
        self.assertIn(url, push_argv)
        self.assertIn("HEAD:refs/heads/opc/task-1/base", push_argv)
        self.assertIn("/src/repo", push_argv)

        prepared = hub.prepare_remote_worktree(
            "ubuntu1", url, "agent-chatroom", "task-1", "w1", "opc/task-1/base"
        )
        self.assertTrue(prepared["ok"])
        self.assertEqual(prepared["branch"], "opc/task-1/w1")
        self.assertEqual(prepared["worktree"], "~/.opc-worktrees/agent-chatroom/task-1-w1")
        prep = next(cmd[-1] for cmd in calls if cmd[0] == "ssh" and _ssh_host(cmd) == "ubuntu1")
        self.assertIn("git clone", prep)
        self.assertIn("fetch --prune", prep)
        self.assertIn("checkout -B", prep)
        self.assertIn("opc/task-1/base", prep)
        self.assertIn("opc/task-1/w1", prep)
        self.assertIn(".opc-worktrees/agent-chatroom/task-1-w1", prep)

        self.assertTrue(hub.fetch_worker_branch("/src/repo", url, "opc/task-1/w1"))
        fetch_argv = calls[-1]
        self.assertEqual(fetch_argv[:3], ["git", "-C", "/src/repo"])
        self.assertIn("fetch", fetch_argv)
        self.assertIn(url, fetch_argv)
        self.assertIn("opc/task-1/w1", fetch_argv)

        calls.clear()
        cleaned = hub.cleanup_task_branches("agent-chatroom", "task-1", [("ubuntu1", "w1")])
        self.assertTrue(cleaned["ok"], cleaned)
        self.assertEqual(cleaned["deleted_branch_prefix"], "opc/task-1/")
        hub_script = next(cmd[-1] for cmd in calls if _ssh_host(cmd) == "ubuntu2")
        self.assertIn("for-each-ref", hub_script)
        self.assertIn("branch -D", hub_script)
        self.assertIn("opc/task-1", hub_script)
        self.assertIn("rm -rf", hub_script)
        self.assertIn(".opc-worktrees/agent-chatroom/task-1-", hub_script)
        worker_script = next(cmd[-1] for cmd in calls if _ssh_host(cmd) == "ubuntu1")
        self.assertIn('rm -rf "$HOME/.opc-worktrees/agent-chatroom/task-1-w1"', worker_script)

    def test_origin_fallback_when_ubuntu2_unreachable(self):
        calls = []

        def run_cmd(argv, timeout=None):
            calls.append(list(argv))
            if argv[0] == "ssh":
                raise subprocess.TimeoutExpired(argv, timeout or 1)
            return _cp(argv, 0, "")

        hub = fleet.GitBranchHub(run_cmd=run_cmd)
        self.assertFalse(hub.check_hub_reachable())
        ok, detail = hub.ensure_bare_repo("agent-chatroom")
        self.assertFalse(ok)
        self.assertIn("unreachable", detail)
        pushed = hub.push_base_branch("/src/repo", "agent-chatroom", "task-9")
        self.assertTrue(pushed["fallback_origin"])
        self.assertEqual(pushed["remote"], "origin")
        self.assertEqual(pushed["branch"], "opc/task-9/base")
        self.assertTrue(pushed["ok"])
        self.assertTrue(any(cmd[0] == "git" and "origin" in cmd and "HEAD:refs/heads/opc/task-9/base" in cmd for cmd in calls))
        self.assertFalse(any(cmd[0] == "ssh" and "git init --bare" in cmd[-1] for cmd in calls))

        def reject_fetch(argv, timeout=None):
            return _cp(argv, 1, "", "fetch failed")

        self.assertFalse(fleet.GitBranchHub(run_cmd=reject_fetch).fetch_worker_branch("/src/repo", "ssh://x/y.git", "opc/t/w"))


class TestRemoteTmuxAndSync(unittest.TestCase):
    def test_tmux_lifecycle(self):
        calls = []
        scripts = {
            "spawn": 0,
            "status": "READY\n",
            "tail": "line-1\nfixing null\n",
        }

        def run_cmd(argv, timeout=None):
            calls.append(list(argv))
            remote = argv[-1]
            if "new-session" in remote:
                return _cp(argv, 0, "")
            if "has-session" in remote or "echo READY" in remote:
                return _cp(argv, 0, scripts["status"])
            if "capture-pane" in remote:
                return _cp(argv, 0, scripts["tail"])
            if "send-keys" in remote:
                return _cp(argv, 0, "")
            if "kill-session" in remote:
                return _cp(argv, 0 if scripts.get("kill", 0) == 0 else 1, "")
            return _cp(argv, 1, "", "unexpected")

        executor = fleet.RemoteTmuxExecutor(run_cmd=run_cmd)
        spawned = executor.spawn("ubuntu1", "hf-task-1", "/work/tree", "pytest -q", "/tmp/hf-task-1.ready")
        self.assertTrue(spawned["ok"])
        spawn_cmd = calls[-1]
        self.assertEqual(spawn_cmd[0], "ssh")
        self.assertEqual(_ssh_host(spawn_cmd), "ubuntu1")
        remote = spawn_cmd[-1]
        self.assertIn("tmux new-session -d -s", remote)
        self.assertIn("hf-task-1", remote)
        self.assertIn("/work/tree", remote)
        self.assertIn("pytest -q", remote)
        self.assertIn("READY", remote)
        self.assertIn("/tmp/hf-task-1.ready", remote)

        self.assertEqual(executor.status("ubuntu1", "hf-task-1", "/tmp/hf-task-1.ready"), "READY")
        scripts["status"] = "WORKING\n"
        self.assertEqual(executor.status("ubuntu1", "hf-task-1", "/tmp/hf-task-1.ready"), "WORKING")
        scripts["status"] = "EXITED\n"
        self.assertEqual(executor.status("ubuntu1", "hf-task-1", "/tmp/hf-task-1.ready"), "EXITED")
        self.assertEqual(
            executor.status("ubuntu1", "hf-task-1", "/tmp/hf-task-1.ready"),
            "EXITED",
        )

        tail = executor.tail("ubuntu1", "hf-task-1", lines=10)
        self.assertIn("fixing null", tail)
        self.assertIn("tmux capture-pane -pt", calls[-1][-1])
        self.assertIn("hf-task-1", calls[-1][-1])
        self.assertIn("-S -10", calls[-1][-1])
        executor.tail("ubuntu1", "hf-task-1")
        self.assertIn("-S -40", calls[-1][-1])

        self.assertTrue(executor.send("ubuntu1", "hf-task-1", 'fix "null" now'))
        self.assertIn("tmux send-keys", calls[-1][-1])
        self.assertIn("fix", calls[-1][-1])
        self.assertIn("null", calls[-1][-1])
        self.assertTrue(executor.kill("ubuntu1", "hf-task-1"))
        self.assertIn("tmux kill-session -t", calls[-1][-1])
        scripts["kill"] = 1
        self.assertFalse(executor.kill("ubuntu1", "hf-task-1"))

        def boom(argv, timeout=None):
            raise subprocess.TimeoutExpired(argv, 1)

        dead = fleet.RemoteTmuxExecutor(run_cmd=boom)
        self.assertEqual(dead.status("ubuntu1", "hf-task-1", "/tmp/ready"), "EXITED")
        self.assertFalse(dead.send("ubuntu1", "hf-task-1", "again"))
        self.assertFalse(dead.kill("ubuntu1", "hf-task-1"))
        self.assertEqual(dead.tail("ubuntu1", "hf-task-1"), "")
        self.assertFalse(dead.spawn("ubuntu1", "s", "/w", "true", "/tmp/r")["ok"])

    def test_sync_hflow_to_online_remote_nodes(self):
        calls = []

        def run_cmd(argv, timeout=None):
            calls.append(list(argv))
            if argv[0] == "scp" and "bad:" in argv[-1]:
                return _cp(argv, 1, "", "scp failed")
            return _cp(argv, 0, "")

        nodes = [
            FleetNode(id="local", host_alias="local", is_local=True, online=True),
            FleetNode(id="ubuntu1", host_alias="ubuntu1", online=True),
            FleetNode(id="down", host_alias="down", online=False),
            FleetNode(id="bad", host_alias="bad", online=True),
        ]
        summary = fleet.sync_hflow_to_nodes("/tmp/hflow", nodes, run_cmd=run_cmd)
        self.assertNotIn("local", summary)
        self.assertTrue(summary["ubuntu1"]["ok"])
        self.assertFalse(summary["down"]["ok"])
        self.assertIn("offline", summary["down"]["error"])
        self.assertFalse(summary["bad"]["ok"])
        self.assertIn("scp", summary["bad"]["error"])

        ubuntu_calls = [cmd for cmd in calls if any("ubuntu1" in part for part in cmd)]
        self.assertTrue(any(cmd[0] == "ssh" and cmd[-1] == "mkdir -p ~/.local/bin" for cmd in ubuntu_calls))
        self.assertTrue(any(cmd[0] == "scp" and cmd[-2] == "/tmp/hflow" and cmd[-1] == "ubuntu1:~/.local/bin/hflow" for cmd in ubuntu_calls))
        self.assertTrue(any(cmd[0] == "ssh" and cmd[-1] == "chmod +x ~/.local/bin/hflow" for cmd in ubuntu_calls))
        self.assertTrue(all(opt in ubuntu_calls[0] for opt in ("BatchMode=yes", "ConnectTimeout=5", "StrictHostKeyChecking=accept-new")))
        self.assertFalse(any("down" in cmd for cmd in calls))


@unittest.skipUnless(qa_closeout is not None and modes is not None, "qa_closeout/modes not written yet")
class TestQaCloseout(unittest.TestCase):
    def test_audit_runner_fingerprint_and_escalation_thresholds(self):
        qa = qa_closeout
        self.assertEqual(qa.select_audit_runner("codex", ["codex", "claude", "grok"]), "claude")
        self.assertEqual(qa.select_audit_runner("claude", ["claude", "codex"]), "codex")
        self.assertEqual(qa.select_audit_runner("grok", ["grok", "agy", "codex"]), "agy")
        self.assertNotEqual(qa.select_audit_runner("codex", ["codex", "grok"]), "codex")

        first = qa.compute_error_fingerprint(
            "Error at /tmp/proj/foo.py:12: 2024-01-01T00:00:00 AssertionError boom"
        )
        second = qa.compute_error_fingerprint(
            "Error at /var/other/foo.py:99: 2026-12-02T15:04:54Z AssertionError boom"
        )
        other = qa.compute_error_fingerprint(
            "Error at /tmp/proj/foo.py:12: 2024-01-01T00:00:00 TypeError other"
        )
        self.assertEqual(first, second)
        self.assertNotEqual(first, other)
        self.assertEqual(len(first), 64)

        switched = qa.next_escalation_action("solo", "codex", 2, 2)
        self.assertEqual(switched["action"], "switch_runner")
        self.assertEqual(switched["next_runner"], "claude")
        self.assertEqual(qa.next_escalation_action("solo", "grok", 2, 2)["next_runner"], "cursor-mid")
        self.assertEqual(qa.next_escalation_action("solo", "cursor-mid", 2, 2)["next_runner"], "grok")
        self.assertIsNone(qa.next_escalation_action("solo", "codex", 1, 1))

        formed = qa.next_escalation_action("solo", "codex", 4, 4)
        self.assertEqual(formed["action"], "escalate_formation")
        self.assertEqual(formed["next_mode"], "pair")
        self.assertEqual(qa.next_escalation_action("decompose", "claude", 5, 5)["next_mode"], "pair")
        self.assertEqual(qa.next_escalation_action("relay", "codex", 4, 6)["next_mode"], "pair")
        self.assertEqual(qa.next_escalation_action("race", "codex", 4, 4)["next_mode"], "race")
        self.assertEqual(qa.next_escalation_action("pair", "grok", 4, 4)["next_mode"], "race")
        self.assertEqual(qa.next_escalation_action("solo", "codex", 0, 7)["action"], "escalate_formation")

    def test_risk_tiers_fix_loop_and_circuit_breakers(self):
        qa = qa_closeout

        def loop(spec, verify, audit=None, fix=None, **kwargs):
            audits = []
            fixes = []

            def run_audit(work_dir, runner, *, depth):
                audits.append((runner, depth))
                if audit:
                    return audit(work_dir, runner, depth=depth)
                return {"passed": True, "summary": "ok"}

            def run_fix(round_idx, defects, feedback, runner):
                fixes.append({"round": round_idx, "runner": runner, "defects": defects, "feedback": feedback})
                return {"ok": True}

            emitter = EventEmitter(json_mode=False)
            result = qa.run_qa_loop(
                spec,
                work_dir="/tmp/work",
                primary_runner="codex",
                run_verify_fn=verify,
                run_audit_fn=run_audit,
                run_fix_fn=fix or run_fix,
                escalate_fn=lambda action: None,
                emitter=emitter,
                **kwargs,
            )
            return result, audits, fixes, [item["event"] for item in emitter.history]

        trivial = _spec(riskTier="trivial", title="Tiny")
        passed, audits, _fixes, events = loop(trivial, lambda command, work_dir: {"passed": True, "output": "ok"})
        self.assertTrue(passed["passed"])
        self.assertEqual(audits, [])
        self.assertIn("qa_passed", events)
        self.assertNotIn("qa_exhausted", events)
        self.assertLessEqual(passed["max_rounds"], 3)

        failed_trivial, audits, fixes, _events = loop(
            trivial, lambda command, work_dir: {"passed": False, "output": "AssertionError: boom"}
        )
        self.assertFalse(failed_trivial["passed"])
        self.assertEqual(audits, [])
        self.assertEqual(failed_trivial["max_rounds"], 3)
        self.assertEqual(failed_trivial["round"], 3)
        self.assertEqual(len(fixes), 2)

        medium = _spec(riskTier="medium", formation="solo", title="Medium")
        passed, audits, _fixes, events = loop(medium, lambda command, work_dir: {"passed": True, "output": "ok"})
        self.assertTrue(passed["passed"])
        self.assertEqual(audits, [("claude", "lightweight")])
        self.assertIn("audit_result", events)

        high = _spec(riskTier="high", title="High")
        passed, audits, _fixes, _events = loop(
            high,
            lambda command, work_dir: {"passed": True, "output": "ok"},
            now_fn=self._clock(),
            cost_fn=lambda: 0.0,
        )
        self.assertTrue(passed["passed"])
        self.assertEqual(audits, [("claude", "strict")])

        costly, _audits, _fixes, _events = loop(
            high,
            lambda command, work_dir: {"passed": True, "output": "ok"},
            now_fn=lambda: 0.0,
            cost_fn=lambda: 40.0,
        )
        self.assertFalse(costly["passed"])
        self.assertEqual(costly["circuit_breaker"], "max_cost_usd")
        self.assertEqual(costly["round"], 0)

        slow, _audits, _fixes, _events = loop(
            high,
            lambda command, work_dir: {"passed": True, "output": "ok"},
            now_fn=self._jump_clock(),
            cost_fn=lambda: 0.0,
        )
        self.assertFalse(slow["passed"])
        self.assertEqual(slow["circuit_breaker"], "max_duration_secs")

        fixes = []

        def verify(_command, _work_dir):
            return {"passed": False, "output": "AssertionError: boom"}

        def remember_fix(round_idx, defects, feedback, runner):
            fixes.append(runner)
            return {"ok": True}

        emitter = EventEmitter(json_mode=False)
        exhausted = qa.run_qa_loop(
            _spec(riskTier="medium", formation="solo", qaPolicy={"maxFixRounds": 10, "enableAutoEscalation": True}),
            work_dir="/tmp/work",
            primary_runner="codex",
            run_verify_fn=verify,
            run_audit_fn=lambda work_dir, runner, depth: {"passed": False, "defects": ["boom"], "summary": "no"},
            run_fix_fn=remember_fix,
            escalate_fn=lambda action: None,
            emitter=emitter,
            now_fn=self._clock(),
        )
        names = [item["event"] for item in emitter.history]
        self.assertFalse(exhausted["passed"])
        self.assertEqual(exhausted["round"], 10)
        self.assertEqual(exhausted["max_rounds"], 10)
        self.assertIsNone(exhausted["circuit_breaker"])
        self.assertEqual(len(fixes), 9)
        self.assertEqual(fixes[0], "codex")
        self.assertEqual(fixes[1], "claude")
        notes = " ".join(exhausted["escalations"])
        self.assertIn("two consecutive", notes)
        escalations = [item for item in emitter.history if item["event"] == "qa_escalation"]
        self.assertTrue(any(item["action"] == "switch_runner" and item["next_runner"] == "claude" for item in escalations))
        self.assertTrue(any(item["action"] == "escalate_formation" and item["next_mode"] == "pair" for item in escalations))
        for event_name in ("qa_round_start", "verify_result", "audit_result", "qa_escalation", "qa_fix_dispatched", "qa_exhausted"):
            self.assertIn(event_name, names)

    def test_closeout_auto_merge_and_protected_pr(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo = root / "repo"
            work = root / "work"
            repo.mkdir()
            work.mkdir()
            safe = repo / ".hflow" / "cache"
            safe.mkdir(parents=True)
            (safe / "junk.txt").write_text("x", encoding="utf-8")

            def scenario(spec, branch):
                calls = []

                def run_cmd(argv, cwd=None, timeout=None):
                    calls.append((list(argv), cwd))
                    if argv[:3] == ["git", "branch", "--show-current"]:
                        text = branch + "\n" if cwd and Path(cwd).resolve() == work.resolve() else "main\n"
                        return _cp(argv, 0, text)
                    if argv[:2] == ["git", "symbolic-ref"]:
                        return _cp(argv, 0, "origin/main\n")
                    if argv[:2] == ["git", "status"]:
                        return _cp(argv, 0, " M src/a.py\n")
                    if argv[:3] == ["git", "diff", "--cached"] and "--quiet" in argv:
                        return _cp(argv, 1, "")
                    if argv[:2] == ["git", "rev-parse"] and "MERGE_HEAD" in argv:
                        return _cp(argv, 1, "")
                    if argv[:2] == ["git", "rev-parse"]:
                        return _cp(argv, 0, "abc123def\n")
                    if argv[0] == "gh":
                        return _cp(argv, 0, "https://github.com/org/repo/pull/12\n")
                    return _cp(argv, 0, "")

                terminals = []
                remotes = []
                emitter = EventEmitter(json_mode=False)
                result = qa_closeout.run_closeout(
                    spec,
                    repo_path=str(repo),
                    work_dir=str(work),
                    work_branch=branch,
                    target_branch="main",
                    temp_dirs=[str(safe)],
                    cleanup_terminals_fn=lambda: terminals.append("done") or {"ok": True},
                    cleanup_remote_fn=lambda: remotes.append("done") or {"ok": True},
                    run_cmd=run_cmd,
                    emitter=emitter,
                )
                return result, calls, terminals, remotes, emitter

            merged, calls, terminals, remotes, emitter = scenario(
                _spec(title="Add fleet", formation="solo"), "opc/task-1/solo"
            )
            joined = "\n".join(" ".join(argv) for argv, _cwd in calls)
            self.assertTrue(merged.ok, merged.summary)
            self.assertEqual(merged.policy, "auto_merge")
            self.assertEqual(merged.status, "merged")
            self.assertEqual(merged.commit_sha, "abc123def")
            self.assertIn("feat(opc): Add fleet", joined)
            self.assertIn("Task-ID: task-1", joined)
            self.assertIn("Formation: solo", joined)
            self.assertIn("Verify-Digest:", joined)
            self.assertIn("git merge --ff --no-edit opc/task-1/solo", joined)
            self.assertNotIn("gh pr create", joined)
            self.assertIn("git worktree remove --force", joined)
            self.assertIn("git worktree prune", joined)
            self.assertIn("git branch -D opc/task-1/solo", joined)
            self.assertTrue(merged.cleaned_worktrees)
            self.assertTrue(merged.cleaned_branches)
            self.assertTrue(merged.cleaned_temp_dirs)
            self.assertTrue(merged.cleaned_terminals)
            self.assertEqual(terminals, ["done"])
            self.assertEqual(remotes, ["done"])
            self.assertFalse(safe.exists())
            events = [item["event"] for item in emitter.history]
            self.assertEqual(events[0], "closeout_started")
            self.assertIn("closeout_completed", events)

            refused = qa_closeout.run_closeout(
                _spec(closeoutPolicy={"cleanupAll": True}),
                repo_path=str(repo),
                work_dir=str(work),
                work_branch="opc/task-1/solo",
                target_branch="main",
                temp_dirs=[str(repo)],
                cleanup_terminals_fn=lambda: True,
                run_cmd=lambda argv, cwd=None, timeout=None: _cp(
                    argv,
                    1 if argv[:3] == ["git", "diff", "--cached"] and "--quiet" in argv else 0,
                    "opc/task-1/solo\n"
                    if argv[:3] == ["git", "branch", "--show-current"] and cwd and Path(cwd).resolve() == work.resolve()
                    else "main\n"
                    if argv[:3] == ["git", "branch", "--show-current"]
                    else "abc123def\n"
                    if argv[:2] == ["git", "rev-parse"] and "HEAD" in argv and "MERGE_HEAD" not in argv
                    else " M src/a.py\n"
                    if argv[:2] == ["git", "status"]
                    else "",
                ),
            )
            self.assertFalse(refused.cleaned_temp_dirs)
            self.assertTrue(repo.exists())

            protected_spec = _spec(
                title="Add fleet",
                formation="pair",
                closeoutPolicy={"mode": "auto_merge", "protectedRepo": True, "cleanupAll": True},
            )
            self.assertEqual(protected_spec.closeout_policy.mode, "open_pr")
            opened, calls, terminals, _remotes, _emitter = scenario(protected_spec, "opc/task-1/pair")
            joined = "\n".join(" ".join(argv) for argv, _cwd in calls)
            self.assertTrue(opened.ok, opened.summary)
            self.assertEqual(opened.policy, "open_pr")
            self.assertEqual(opened.status, "pr_open")
            self.assertEqual(opened.pr_url, "https://github.com/org/repo/pull/12")
            self.assertIn("git push -u origin opc/task-1/pair", joined)
            self.assertIn("gh pr create --fill", joined)
            self.assertNotIn("git merge --ff", joined)
            self.assertTrue(opened.cleaned_worktrees)
            self.assertTrue(opened.cleaned_temp_dirs)
            self.assertTrue(opened.cleaned_terminals)
            self.assertFalse(opened.cleaned_branches)
            self.assertEqual(terminals, ["done"])

    @staticmethod
    def _clock():
        state = {"value": 0.0}

        def now():
            state["value"] += 0.01
            return state["value"]

        return now

    @staticmethod
    def _jump_clock():
        state = {"n": 0}

        def now():
            state["n"] += 1
            return 0.0 if state["n"] < 3 else 99999.0

        return now


@unittest.skipUnless(qa_closeout is not None and modes is not None, "qa_closeout/modes not written yet")
class TestFormations(unittest.TestCase):
    def test_resolve_formation_heuristics(self):
        resolve = modes.resolve_formation
        self.assertEqual(resolve(_spec(formation="race")), "race")
        self.assertEqual(resolve(_spec(formation="audit")), "audit")
        self.assertEqual(
            resolve(_spec(formation="auto", complexity="simple", description="explore multiple prototype approaches")),
            "solo",
        )
        self.assertEqual(
            resolve(_spec(formation="auto", complexity="medium", subtasks=[{"id": "a"}, {"id": "b"}])),
            "decompose",
        )
        self.assertEqual(
            resolve(_spec(formation="auto", complexity="medium", description="edit src/app.py and tests/app_test.py")),
            "decompose",
        )
        self.assertEqual(
            resolve(_spec(formation="auto", complexity="complex", description="explore multiple approaches and prototype")),
            "race",
        )
        self.assertEqual(
            resolve(_spec(formation="auto", complexity="complex", description="long-horizon migration across multi-session work")),
            "relay",
        )
        self.assertEqual(
            resolve(_spec(formation="auto", complexity="complex", description="fix this flaky deadlock hard bug bottleneck")),
            "pair",
        )
        self.assertEqual(resolve(_spec(formation="auto", complexity="medium", description="implement the parser")), "decompose")

    def test_all_six_formations(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp) / "repo"
            repo.mkdir()
            self._run_mode(repo, "solo", self._assert_solo)
            self._run_mode(repo, "decompose", self._assert_decompose, subtasks=[{"name": "api"}, {"name": "tests", "role": "tests"}])
            self._run_mode(repo, "race", self._assert_race)
            self._run_mode(repo, "relay", self._assert_relay, done_on_wait=2)
            self._run_mode(repo, "pair", self._assert_pair, fail_audits=1)
            self._run_mode(repo, "audit", self._assert_audit)

    def _run_mode(self, repo: Path, formation: str, check, **executor_kwargs):
        executor = _FormationExecutor(**executor_kwargs)
        nodes = [
            FleetNode(
                id="local", host_alias="local", is_local=True, online=True, executor_kind="herdr",
                os="darwin", load1=0.4, ncpu=8, active_jobs=0,
                available_clis=["codex", "claude", "grok", "agy", "cursor-agent"],
            ),
            FleetNode(
                id="ubuntu1", host_alias="ubuntu1", online=True, load1=1.2, ncpu=16, active_jobs=1,
                available_clis=["codex", "claude", "grok", "agy"],
                gpus=[{"name": "A100", "utilPct": 5}],
            ),
        ]
        spec = _spec(
            formation=formation,
            repoPath=str(repo),
            title="Add fleet",
            runners=["codex", "claude", "grok"],
            subtasks=executor_kwargs.get("subtasks", []),
        )
        emitter = EventEmitter(json_mode=False)
        result = modes.FormationOrchestrator(spec, executor, emitter=emitter, fleet_nodes=nodes).execute()
        self.assertNotIn("error", result, result.get("error"))
        check(result, executor, emitter, repo)

    def _assert_solo(self, result, executor, emitter, _repo):
        self.assertEqual(result["formation"], "solo")
        self.assertTrue(result["passed"], result)
        self.assertEqual(result["closeout"]["status"], "merged")
        self.assertEqual([task.name for task in executor.spawns], ["solo"])
        self.assertEqual(executor.spawns[0].node.host_alias, "local")
        self.assertTrue(executor.cleaned)
        events = [item["event"] for item in emitter.history]
        self.assertIn("formation_resolved", events)
        self.assertIn("worker_spawned", events)
        self.assertIn("worker_completed", events)
        self.assertIn("execution_finished", events)
        self.assertTrue(emitter.history[-1]["passed"])

    def _assert_decompose(self, result, executor, emitter, _repo):
        self.assertEqual(result["formation"], "decompose")
        self.assertTrue(result["passed"], result)
        names = [task.name for task in executor.spawns]
        self.assertIn("api", names)
        self.assertIn("tests", names)
        self.assertGreaterEqual(len(executor.merges), 1)
        self.assertIn("worker_spawned", [item["event"] for item in emitter.history])

    def _assert_race(self, result, executor, emitter, _repo):
        self.assertEqual(result["formation"], "race")
        self.assertTrue(result["passed"], result)
        racers = [task for task in executor.spawns if task.role == "racer"]
        self.assertGreaterEqual(len(racers), 2)
        self.assertGreaterEqual(len({task.runner for task in racers}), 2)
        winners = [item for item in emitter.history if item["event"] == "race_winner_selected"]
        self.assertEqual(len(winners), 1)
        self.assertEqual(winners[0]["rank"], "Best")
        self.assertIn(winners[0]["runner"], {task.runner for task in racers})
        self.assertIn("race-", result["work_branch"])

    def _assert_relay(self, result, executor, emitter, _repo):
        self.assertEqual(result["formation"], "relay")
        self.assertTrue(result["passed"], result)
        self.assertGreaterEqual(len(executor.checkpoints), 2)
        self.assertFalse(executor.checkpoints[0][1]["done"])
        self.assertTrue(executor.checkpoints[1][1]["done"])
        self.assertNotEqual(executor.checkpoints[0][1]["runner"], executor.checkpoints[1][1]["runner"])
        self.assertIn("verified_delta", executor.checkpoints[0][1])
        self.assertIn("passing_tests", executor.checkpoints[0][1])
        self.assertIn("next_instructions", executor.checkpoints[1][1])
        relays = [item for item in emitter.history if item["event"] == "relay_checkpoint"]
        self.assertGreaterEqual(len(relays), 2)
        self.assertTrue(any("relay-r" in task.name for task in executor.spawns))

    def _assert_pair(self, result, executor, emitter, _repo):
        self.assertEqual(result["formation"], "pair")
        self.assertTrue(result["passed"], result)
        turns = [item for item in emitter.history if item["event"] == "pair_turn"]
        roles = [item["role"] for item in turns]
        self.assertIn("driver", roles)
        self.assertIn("navigator", roles)
        navigator = [item for item in turns if item["role"] == "navigator"]
        self.assertIn(False, [item["passed"] for item in navigator])
        self.assertIn(True, [item["passed"] for item in navigator])
        self.assertTrue(executor.fixes)
        self.assertEqual(executor.spawns[0].role, "driver")

    def _assert_audit(self, result, executor, emitter, repo):
        self.assertEqual(result["formation"], "audit")
        self.assertTrue(result["passed"], result)
        self.assertIsNone(result["closeout"])
        self.assertEqual(executor.spawns, [])
        self.assertFalse(executor.cleaned)
        verdict = json.loads((repo / "verdict.json").read_text(encoding="utf-8"))
        self.assertTrue(verdict["passed"])
        self.assertNotEqual(verdict["auditor_runner"], "codex")
        events = [item["event"] for item in emitter.history]
        self.assertIn("audit_result", events)
        self.assertNotIn("closeout_started", events)
        self.assertEqual(emitter.history[-1]["event"], "execution_finished")


class _FormationExecutor:
    def __init__(self, fail_audits=0, done_on_wait=None, subtasks=None):
        self.fail_audits = fail_audits
        self.done_on_wait = done_on_wait
        self.subtasks = subtasks or []
        self.available_runners = ["codex", "claude", "grok", "agy", "cursor-mid"]
        self.spawns = []
        self.fixes = []
        self.merges = []
        self.checkpoints = []
        self.audits = []
        self.cleaned = False
        self._waits = 0
        self._audit_n = 0
        self._lock = threading.Lock()
        self.dir_branch = {}

    def spawn_worker(self, task):
        with self._lock:
            self.spawns.append(task)
        return {"id": task.name}

    def wait_worker(self, handle):
        with self._lock:
            self._waits += 1
            done = self.done_on_wait is not None and self._waits >= self.done_on_wait
        return {
            "ok": True,
            "passed": True,
            "status": "completed",
            "done": done,
            "summary": "implemented",
            "verified_delta": "added the fleet probe",
            "passing_tests": ["pytest -q"],
            "failed_dead_ends": [],
            "next_instructions": "hand off to the next runner",
        }

    def send_fix(self, handle, round_idx, defects, feedback_text):
        self.fixes.append((round_idx, list(defects), feedback_text))
        return {"ok": True}

    def run_verify(self, command, work_dir):
        return {"passed": True, "ok": True, "output": "1 passed"}

    def run_audit(self, work_dir, runner, *, depth):
        with self._lock:
            self._audit_n += 1
            failed = self._audit_n <= self.fail_audits
            self.audits.append({"runner": runner, "depth": depth, "failed": failed})
        if failed:
            return {"passed": False, "summary": "missing edge case", "defects": ["null input rejected"]}
        return {"passed": True, "summary": "Audit passed", "defects": [], "score": 1}

    def cleanup(self):
        self.cleaned = True
        return {"ok": True}

    def cleanup_remote(self):
        return {"ok": True}

    def merge_branch(self, branch, work_dir):
        self.merges.append((branch, work_dir))
        return {"ok": True}

    def create_worktree(self, repo_path, branch, *, source_dir):
        path = Path(repo_path) / "wt" / branch.replace("/", "_")
        path.mkdir(parents=True, exist_ok=True)
        resolved = str(path.resolve())
        self.dir_branch[resolved] = branch
        return str(path)

    def read_checkpoint(self, path):
        return {"round": 1, "next_instructions": "continue", "done": False}

    def write_checkpoint(self, path, checkpoint):
        self.checkpoints.append((path, dict(checkpoint)))
        return {"ok": True}

    def run_cmd(self, argv, cwd=None, timeout=None):
        resolved = str(Path(cwd).resolve()) if cwd else ""
        branch = self.dir_branch.get(resolved)
        if argv[:3] == ["git", "branch", "--show-current"]:
            return _cp(argv, 0, (branch or "main") + "\n")
        if argv[:2] == ["git", "symbolic-ref"]:
            return _cp(argv, 0, "origin/main\n")
        if argv[:2] == ["git", "status"]:
            return _cp(argv, 0, " M src/fleet.py\n")
        if argv[:3] == ["git", "diff", "--cached"] and "--quiet" in argv:
            return _cp(argv, 1, "")
        if argv[:2] == ["git", "rev-parse"] and "MERGE_HEAD" in argv:
            return _cp(argv, 1, "")
        if argv[:2] == ["git", "rev-parse"]:
            return _cp(argv, 0, "abc123def\n")
        if argv[0] == "gh":
            return _cp(argv, 0, "https://github.com/org/repo/pull/3\n")
        return _cp(argv, 0, "")


if __name__ == "__main__":
    unittest.main()
