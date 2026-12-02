#!/usr/bin/env python3
"""Pull the main checkout of every herdr workspace, skipping linked worktrees.

Each repo is pulled with `git pull --ff-only --no-rebase`, so a pull either
fast-forwards or fails cleanly; it never starts a merge or a rebase that needs
resolving, whatever pull.rebase says. Workspaces that share a repo are pulled
once.

On a terminal it draws a live table and a summary. With --json, or when
stdout is not a terminal, it prints one JSON object instead, whose `status` is
"ok", "failed" when any pull failed, or "error" when herdr could not list the
workspaces. It exits 0, 1, or 2 to match.
"""
# pyright: strict

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import shutil
import subprocess
import sys
import unicodedata
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, cast

PULL_TIMEOUT_S = 120
JOBS = 8

# Never block on a credential prompt: nobody is there to answer. LC_ALL keeps
# git's messages in English for summarize_error.
GIT_ENV = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C"}
SSH_CONFIGURED = "GIT_SSH" in GIT_ENV or "GIT_SSH_COMMAND" in GIT_ENV

# Pull outcomes, in the order the summary lists them.
PENDING, RUNNING = "pending", "running"
FAILED, UPDATED, UP_TO_DATE, SKIPPED = "failed", "updated", "up_to_date", "skipped"
OUTCOMES = [FAILED, UPDATED, UP_TO_DATE, SKIPPED]

# Why a workspace is not pulled at all, in the order the summary lists them.
NOT_GIT, NO_DIRECTORY, HERDR_ERROR, WORKTREE = "not_git", "no_directory", "herdr_error", "worktree"
REASONS = [NOT_GIT, NO_DIRECTORY, HERDR_ERROR, WORKTREE]


@dataclass
class Workspace:
    number: int
    workspace_id: str
    label: str
    checkout: str | None


@dataclass
class Repo:
    path: str
    workspaces: list[str] = field(default_factory=lambda: list[str]())
    state: str = PENDING
    branch: str = ""
    detail: str = ""
    output: str = ""


@dataclass
class NotPulled:
    workspace: str
    reason: str
    path: str = ""


def run(
    cmd: list[str],
    cwd: str | None = None,
    timeout: float | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        check=False,
        cwd=cwd,
        env=env or GIT_ENV,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def herdr(*args: str) -> dict[str, Any]:
    proc = run(["herdr", *args])
    if proc.returncode != 0:
        raise RuntimeError(
            f"herdr {' '.join(args)} failed: {proc.stderr.strip() or proc.stdout.strip()}"
        )
    return cast("dict[str, Any]", json.loads(proc.stdout)).get("result", {})


def parse_workspaces(result: dict[str, Any]) -> list[Workspace]:
    out: list[Workspace] = []
    for raw in cast("list[dict[str, Any]]", result.get("workspaces", [])):
        tree = cast("dict[str, Any]", raw.get("worktree") or {})
        out.append(
            Workspace(
                number=int(raw.get("number", 0)),
                workspace_id=str(raw["workspace_id"]),
                label=str(raw.get("label") or raw["workspace_id"]),
                checkout=tree.get("checkout_path"),
            )
        )
    return sorted(out, key=lambda w: w.number)


def pane_cwds(workspace_id: str) -> list[str]:
    """Herdr only reports a checkout for repos it recognised, so fall back to the panes' cwds."""
    panes = cast(
        "list[dict[str, Any]]", herdr("pane", "list", "--workspace", workspace_id).get("panes", [])
    )
    return list(dict.fromkeys(str(p["cwd"]) for p in panes if p.get("cwd")))


def git_toplevel(path: str) -> tuple[str, bool] | None:
    """The repo's top level and whether it is a linked worktree, or None outside git."""
    proc = run(
        [
            "git",
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ],
        cwd=path,
    )
    lines = proc.stdout.split("\n")
    if proc.returncode != 0 or len(lines) < 3:
        return None
    top, git_dir, common = lines[:3]
    return top, Path(git_dir).resolve() != Path(common).resolve()


def collect(workspaces: list[Workspace]) -> tuple[list[Repo], list[NotPulled]]:
    """The unique repos to pull, and every workspace that will not be pulled, with why."""
    repos: dict[str, Repo] = {}
    not_pulled: list[NotPulled] = []
    for ws in workspaces:
        try:
            paths = [ws.checkout] if ws.checkout else pane_cwds(ws.workspace_id)
        except (RuntimeError, ValueError) as e:
            not_pulled.append(NotPulled(ws.label, HERDR_ERROR, str(e)))
            continue
        dirs = [p for p in paths if Path(p).is_dir()]
        found = next(filter(None, map(git_toplevel, dirs)), None)
        if found is None:
            reason = NOT_GIT if dirs else NO_DIRECTORY
            not_pulled.append(NotPulled(ws.label, reason, paths[0] if paths else ""))
        elif found[1]:
            not_pulled.append(NotPulled(ws.label, WORKTREE, found[0]))
        else:
            repos.setdefault(found[0], Repo(found[0])).workspaces.append(ws.label)
    return list(repos.values()), not_pulled


def summarize_error(text: str) -> str:
    """The line of git's output that says what went wrong, without its prefix."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for prefix in ("fatal:", "error:"):
        for line in lines:
            if line.startswith(prefix):
                return line[len(prefix) :].strip()
    meaningful = [line for line in lines if not line.startswith("hint:")]
    return meaningful[-1] if meaningful else "git pull failed"


def pull_env(path: str) -> dict[str, str]:
    """Stop ssh from prompting for a passphrase, unless the user chose their own ssh command."""
    if SSH_CONFIGURED or run(["git", "config", "core.sshCommand"], cwd=path).stdout.strip():
        return GIT_ENV
    return {**GIT_ENV, "GIT_SSH_COMMAND": "ssh -o BatchMode=yes"}


def pull(repo: Repo) -> None:
    repo.state = RUNNING
    try:
        repo.state, repo.detail = _pull(repo)
    except subprocess.TimeoutExpired:
        repo.state, repo.detail = FAILED, f"timed out after {PULL_TIMEOUT_S}s"
    except Exception as e:  # noqa: BLE001 - every repo must end in a reported state
        repo.state, repo.detail = FAILED, str(e) or type(e).__name__


def _pull(repo: Repo) -> tuple[str, str]:
    branch = run(["git", "symbolic-ref", "--short", "-q", "HEAD"], cwd=repo.path)
    if branch.returncode != 0:
        return SKIPPED, "detached HEAD"
    repo.branch = branch.stdout.strip()
    if run(["git", "rev-parse", "--abbrev-ref", "@{upstream}"], cwd=repo.path).returncode != 0:
        configured = run(["git", "config", f"branch.{repo.branch}.merge"], cwd=repo.path)
        return SKIPPED, "upstream branch is gone" if configured.returncode == 0 else "no upstream"
    before = run(["git", "rev-parse", "HEAD"], cwd=repo.path).stdout.strip()
    proc = run(
        ["git", "pull", "--ff-only", "--no-rebase"],
        cwd=repo.path,
        timeout=PULL_TIMEOUT_S,
        env=pull_env(repo.path),
    )
    if proc.returncode != 0:
        repo.output = (proc.stderr + proc.stdout).strip()
        return FAILED, summarize_error(repo.output)
    after = run(["git", "rev-parse", "HEAD"], cwd=repo.path).stdout.strip()
    if after == before:
        return UP_TO_DATE, "up to date"
    count = run(["git", "rev-list", "--count", f"{before}..{after}"], cwd=repo.path).stdout.strip()
    plural = "" if count == "1" else "s"
    return UPDATED, f"{count} new commit{plural} ({before[:7]}..{after[:7]})"


def pull_all(repos: list[Repo], tick: Callable[[int], None] = lambda _: None) -> None:
    """Pull every repo, calling `tick` with a frame number while they run."""
    pool = ThreadPoolExecutor(max_workers=JOBS)
    try:
        futures = [pool.submit(pull, r) for r in repos]
        frame = 0
        while wait(futures, timeout=0.08).not_done:
            tick(frame)
            frame += 1
    finally:
        # On Ctrl-C, drop the queued pulls; running ones get the same SIGINT.
        pool.shutdown(wait=False, cancel_futures=True)


def summary(repos: list[Repo], not_pulled: list[NotPulled]) -> dict[str, int]:
    counts = {state: sum(r.state == state for r in repos) for state in OUTCOMES}
    for reason in REASONS:
        counts[reason] = sum(n.reason == reason for n in not_pulled)
    return counts


def tilde(path: str) -> str:
    home = str(Path.home())
    return "~" + path[len(home) :] if path == home or path.startswith(home + "/") else path


# ------------------------------------------------------------------ terminal

COLOR = "NO_COLOR" not in os.environ
SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
# state or reason -> (icon, SGR colour, summary label)
STYLE = {
    PENDING: ("·", "2", ""),
    RUNNING: ("", "36", ""),
    FAILED: ("✗", "1;31", "failed"),
    UPDATED: ("↓", "1;32", "updated"),
    UP_TO_DATE: ("✓", "32", "up to date"),
    SKIPPED: ("–", "33", "skipped"),
    NOT_GIT: ("○", "2", "not git"),
    NO_DIRECTORY: ("○", "2", "no directory"),
    HERDR_ERROR: ("!", "31", "herdr error"),
    WORKTREE: ("", "2", "skipped worktree"),
}
NOT_PULLED_DETAIL = {NOT_GIT: "not a git repo", NO_DIRECTORY: "no directory", HERDR_ERROR: ""}


def paint(code: str, text: str) -> str:
    return f"\x1b[{code}m{text}\x1b[0m" if COLOR and text else text


def cells(text: str) -> int:
    """Terminal columns the text takes: wide characters, such as most emoji, take two."""
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)


def fit(text: str, width: int) -> str:
    """Truncate to at most `width` columns and pad to exactly that."""
    if width <= 0:
        return ""
    if cells(text) > width:
        kept, used = "", 0
        for c in text:
            used += cells(c)
            if used > width - 1:
                break
            kept += c
        text = kept + "…"
    return text + " " * (width - cells(text))


def render(repos: list[Repo], not_pulled: list[NotPulled], frame: int, done: bool) -> list[str]:
    cols = shutil.get_terminal_size().columns
    # (workspaces, branch, status, style key) per row: repos, then unpulled non-worktrees.
    rows = [(", ".join(r.workspaces), r.branch, r.detail, r.state) for r in repos]
    for n in not_pulled:
        if n.reason != WORKTREE:
            status = "  ".join(filter(None, [NOT_PULLED_DETAIL[n.reason], tilde(n.path)]))
            rows.append((n.workspace, "", status, n.reason))
    # Rows must never wrap: the live redraw moves up one line per row.
    name_w = min(max((cells(r[0]) for r in rows), default=9), 32, max(cols // 3, 4))
    branch_w = min(max((cells(r[1]) for r in rows), default=6), 28, max(cols // 5, 4))
    status_w = cols - 5 - name_w - 2 - branch_w - 2
    spin = SPINNER[frame % len(SPINNER)]
    finished = sum(r.state not in (PENDING, RUNNING) for r in repos)
    progress = "done" if done else f"{spin} pulling {finished}/{len(repos)}"
    lines = [f"{paint('1', ' herdr workspaces')}  {paint('2', progress)}", ""]
    for name, branch, status, key in rows:
        icon, color, _ = STYLE[key]
        if key == RUNNING:
            icon, status = spin, "pulling…"
        lines.append(
            f"  {paint(color, icon)} {fit(name, name_w)}  {paint('35', fit(branch, branch_w))}  "
            f"{paint(color, fit(status, status_w).rstrip())}"
        )
    if done:
        counts = summary(repos, not_pulled)
        plural = {WORKTREE: "s"}
        parts = [
            paint(STYLE[k][1], f"{n} {STYLE[k][2]}{plural.get(k, '') if n > 1 else ''}")
            for k, n in counts.items()
            if n
        ]
        lines += ["", "  " + paint("2", " · ").join(parts)]
        failed = [r for r in repos if r.state == FAILED]
        if failed:
            lines += ["", paint("1;31", "  Failed")]
            for r in failed:
                lines.append(
                    f"  {paint('1', ', '.join(r.workspaces))}  {paint('2', tilde(r.path))}"
                )
                output = [line for line in r.output.splitlines() if not line.startswith("hint:")]
                lines += [f"    {line}" for line in output] or [f"    {r.detail}"]
    return lines


def run_tui(repos: list[Repo], not_pulled: list[NotPulled]) -> None:
    out = sys.stdout
    drawn = 0

    def draw(frame: int, done: bool) -> None:
        nonlocal drawn
        lines = render(repos, not_pulled, frame, done)
        # Redrawing in place only works while the whole table fits on screen.
        live = len(lines) < shutil.get_terminal_size().lines
        if not live and not done:
            return
        if drawn:
            out.write(f"\x1b[{drawn}F")
        out.write("".join(f"\x1b[2K{line}\n" for line in lines))
        out.write("\x1b[J")
        out.flush()
        drawn = len(lines) if live else 0

    out.write("\x1b[?25l")
    try:
        pull_all(repos, lambda frame: draw(frame, done=False))
        draw(0, done=True)
    finally:
        out.write("\x1b[?25h")
        out.flush()


def report(repos: list[Repo], not_pulled: list[NotPulled]) -> dict[str, Any]:
    return {
        "status": FAILED if any(r.state == FAILED for r in repos) else "ok",
        "summary": summary(repos, not_pulled),
        "repos": [dataclasses.asdict(r) for r in repos],
        "not_pulled": [dataclasses.asdict(n) for n in not_pulled],
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--json", action="store_true", help="print one JSON object instead of the live table"
    )
    args = parser.parse_args()
    as_json = cast(bool, args.json) or not sys.stdout.isatty()
    try:
        repos, not_pulled = collect(parse_workspaces(herdr("workspace", "list")))
    except (RuntimeError, OSError, ValueError) as e:
        if as_json:
            print(json.dumps({"status": "error", "error": str(e)}))
        else:
            print(f"pull-workspaces: {e}", file=sys.stderr)
        return 2
    try:
        if as_json:
            pull_all(repos)
            print(json.dumps(report(repos, not_pulled)))
        else:
            run_tui(repos, not_pulled)
    except KeyboardInterrupt:
        return 130
    return 1 if any(r.state == FAILED for r in repos) else 0


if __name__ == "__main__":
    sys.exit(main())
