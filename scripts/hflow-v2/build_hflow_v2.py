#!/usr/bin/env python3
"""Bundle scripts/hflow-v2 modules into single-file zero-dependency ~/.local/bin/hflow-v2-legacy (v2)."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import stat

ROOT = Path(__file__).resolve().parent
BASE_V1 = Path.home() / ".local/bin/hflow.v1.bak"
TARGET = Path.home() / ".local/bin/hflow-v2-legacy"
V3_BIN_TARGET = Path.home() / ".local/bin/hflow"

MODULES = [
    ("contracts", ROOT / "contracts.py"),
    ("qa_closeout", ROOT / "qa_closeout.py"),
    ("modes", ROOT / "modes.py"),
    ("fleet", ROOT / "fleet.py"),
    ("v2_cli", ROOT / "v2_cli.py"),
]

MITM_OLD = """def inherited_proxy_env_args() -> list[str]:
    args: list[str] = []
    for key in PROXY_ENV_KEYS:
        val = os.environ.get(key)
        if val:
            args.append(f"{key}={val}")
    return args"""

MITM_NEW = """def _is_ephemeral_mitm_proxy_env() -> bool:
    for ca_key in ("NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE"):
        val = os.environ.get(ca_key, "")
        if "proxy_cert_" in val:
            return True
    return False


def inherited_proxy_env_args() -> list[str]:
    if _is_ephemeral_mitm_proxy_env():
        return []
    args: list[str] = []
    for key in PROXY_ENV_KEYS:
        val = os.environ.get(key)
        if val:
            args.append(f"{key}={val}")
    return args"""

V2_LOADER_TEMPLATE = '''

# ============================================================================
# hflow v2 Embedded Modules (6 Formations · 10-Round QA · Closeout · Multi-Node)
# ============================================================================

_HFLOW_V2_EMBEDDED_SOURCES: dict[str, str] = {embedded_repr}


def _load_hflow_v2_cli():
    import types
    pkg_name = "_hflow_v2_pkg"
    if pkg_name not in sys.modules:
        pkg = types.ModuleType(pkg_name)
        pkg.__path__ = []
        sys.modules[pkg_name] = pkg
        for mod_name, src in _HFLOW_V2_EMBEDDED_SOURCES.items():
            full_name = f"{pkg_name}.{mod_name}"
            mod = types.ModuleType(full_name)
            mod.__package__ = pkg_name
            sys.modules[full_name] = mod
            # Also register flat alias only if unused
            if mod_name not in sys.modules:
                sys.modules[mod_name] = mod
            exec(compile(src, f"<hflow-v2/{mod_name}.py>", "exec"), mod.__dict__)
    return sys.modules[f"{pkg_name}.v2_cli"]
'''


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Bundle legacy hflow v2 modules into ~/.local/bin/hflow-v2-legacy by default "
            "(preserving ~/.local/bin/hflow v3)."
        ),
    )
    parser.add_argument(
        "--overwrite-v3-bin",
        action="store_true",
        help="Explicitly overwrite ~/.local/bin/hflow (WARNING: replaces hflow v3 binary).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    target = V3_BIN_TARGET if args.overwrite_v3_bin else TARGET
    if not BASE_V1.is_file():
        raise SystemExit(f"Missing base backup {BASE_V1}")
    base_src = BASE_V1.read_text(encoding="utf-8")

    # 1. Apply ephemeral MITM proxy fix cleanly
    if "_is_ephemeral_mitm_proxy_env" not in base_src:
        if MITM_OLD not in base_src:
            raise SystemExit("Anchor MITM_OLD not found in hflow.v1.bak")
        base_src = base_src.replace(MITM_OLD, MITM_NEW, 1)

    # 1b. Omit --add-dir for cursor-agent (unified Grok CLI 2.x rejects additionalDirectories at runtime)
    cursor_add_dir_old = (
        '            "--approve-mcps",\n'
        '            "--add-dir",\n'
        '            str(batch_dir),'
    )
    cursor_add_dir_new = '            "--approve-mcps",'
    if cursor_add_dir_old in base_src:
        base_src = base_src.replace(cursor_add_dir_old, cursor_add_dir_new, 1)

    # 2. Embed v2 modules using isolated package namespace
    sources = {name: path.read_text(encoding="utf-8") for name, path in MODULES}
    loader_block = V2_LOADER_TEMPLATE.replace("{embedded_repr}", repr(sources))

    anchor_parser_ret = "    sp_close.set_defaults(func=cmd_close)\n\n    return p"
    replacement_parser_ret = (
        "    sp_close.set_defaults(func=cmd_close)\n\n"
        "    _load_hflow_v2_cli().register_v2_subcommands(sub)\n\n"
        "    return p"
    )
    if anchor_parser_ret not in base_src:
        raise SystemExit("Anchor sp_close/return p not found in hflow.v1.bak")
    base_src = base_src.replace(anchor_parser_ret, replacement_parser_ret, 1)

    main_anchor = '\nif __name__ == "__main__":'
    if main_anchor not in base_src:
        raise SystemExit("Anchor __main__ not found")
    head, tail = base_src.rsplit(main_anchor, 1)
    base_src = head + loader_block + main_anchor + tail

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(base_src, encoding="utf-8")
    target.chmod(target.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    print(f"Built single-file hflow v2 -> {target} ({len(base_src):,} bytes)")


if __name__ == "__main__":
    main()
