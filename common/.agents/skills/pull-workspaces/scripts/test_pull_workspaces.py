from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

import pull_workspaces
import pytest
from pull_workspaces import (
    FAILED,
    HERDR_ERROR,
    NO_DIRECTORY,
    NOT_GIT,
    PENDING,
    SKIPPED,
    UP_TO_DATE,
    UPDATED,
    WORKTREE,
    NotPulled,
    Repo,
    Workspace,
    cells,
    collect,
    fit,
    parse_workspaces,
    pull,
    pull_env,
    summarize_error,
)


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def commit(repo: Path, name: str) -> None:
    (repo / name).write_text(name)
    git(repo, "add", name)
    git(repo, "commit", "-qm", name)


def origin_and_clone(tmp_path: Path) -> tuple[Path, Path]:
    """A clone tracking `main` of a bare origin, plus a second clone to push from."""
    origin = tmp_path / "origin.git"
    git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    pusher = tmp_path / "pusher"
    git(tmp_path, "clone", "-q", str(origin), str(pusher))
    git(pusher, "checkout", "-qb", "main")
    commit(pusher, "a")
    git(pusher, "push", "-q", "-u", "origin", "main")
    clone = tmp_path / "clone"
    git(tmp_path, "clone", "-q", str(origin), str(clone))
    return pusher, clone


def ws(number: int, label: str, checkout: str | None) -> Workspace:
    return Workspace(number, f"w{number}", label, checkout)


def test_parse_workspaces_orders_by_number_and_reads_the_checkout() -> None:
    raw: dict[str, Any] = {
        "workspaces": [
            {"workspace_id": "wB", "number": 2, "label": "wt", "worktree": {"checkout_path": "/b"}},
            {"workspace_id": "wA", "number": 1, "label": "home"},
        ]
    }
    assert parse_workspaces(raw) == [
        Workspace(1, "wA", "home", None),
        Workspace(2, "wB", "wt", "/b"),
    ]


def test_collect_dedupes_repos_and_says_why_the_rest_are_not_pulled(tmp_path: Path) -> None:
    _, clone = origin_and_clone(tmp_path)
    linked = tmp_path / "linked"
    git(clone, "worktree", "add", "-q", "-b", "feature", str(linked))
    (clone / "sub").mkdir()
    plain = tmp_path / "plain"
    plain.mkdir()
    repos, not_pulled = collect(
        [
            ws(1, "main", str(clone)),
            ws(2, "same repo", str(clone / "sub")),
            ws(3, "linked", str(linked)),
            ws(4, "plain", str(plain)),
            ws(5, "gone", str(tmp_path / "missing")),
        ]
    )
    assert [(r.path, r.workspaces, r.state) for r in repos] == [
        (str(clone), ["main", "same repo"], PENDING)
    ]
    assert not_pulled == [
        NotPulled("linked", WORKTREE, str(linked)),
        NotPulled("plain", NOT_GIT, str(plain)),
        NotPulled("gone", NO_DIRECTORY, str(tmp_path / "missing")),
    ]


def test_collect_uses_the_first_pane_that_is_in_a_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, clone = origin_and_clone(tmp_path)
    plain = tmp_path / "plain"
    plain.mkdir()
    monkeypatch.setattr(pull_workspaces, "pane_cwds", lambda _: [str(plain), str(clone)])
    repos, not_pulled = collect([ws(1, "home", None)])
    assert [(r.path, r.workspaces) for r in repos] == [(str(clone), ["home"])]
    assert not_pulled == []


def test_collect_marks_only_the_workspace_whose_pane_list_failed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, clone = origin_and_clone(tmp_path)

    def broken(_: str) -> list[str]:
        raise RuntimeError("herdr pane list failed")

    monkeypatch.setattr(pull_workspaces, "pane_cwds", broken)
    repos, not_pulled = collect([ws(1, "repo", str(clone)), ws(2, "closed", None)])
    assert [r.workspaces for r in repos] == [["repo"]]
    assert not_pulled == [NotPulled("closed", HERDR_ERROR, "herdr pane list failed")]


def test_pull_fast_forwards_and_then_reports_up_to_date(tmp_path: Path) -> None:
    pusher, clone = origin_and_clone(tmp_path)
    commit(pusher, "b")
    commit(pusher, "c")
    git(pusher, "push", "-q")
    repo = Repo(str(clone))
    pull(repo)
    assert (repo.state, repo.branch) == (UPDATED, "main")
    assert repo.detail.startswith("2 new commits (")
    again = Repo(str(clone))
    pull(again)
    assert (again.state, again.detail) == (UP_TO_DATE, "up to date")


def test_pull_fast_forwards_a_dirty_tree_even_with_pull_rebase_set(tmp_path: Path) -> None:
    pusher, clone = origin_and_clone(tmp_path)
    commit(pusher, "b")
    git(pusher, "push", "-q")
    git(clone, "config", "pull.rebase", "true")
    (clone / "a").write_text("local edit")
    repo = Repo(str(clone))
    pull(repo)
    assert repo.state == UPDATED
    assert (clone / "a").read_text() == "local edit"


def test_pull_fails_cleanly_when_the_branch_has_diverged(tmp_path: Path) -> None:
    pusher, clone = origin_and_clone(tmp_path)
    commit(pusher, "remote")
    git(pusher, "push", "-q")
    commit(clone, "local")
    repo = Repo(str(clone))
    pull(repo)
    assert repo.state == FAILED
    assert "fast-forward" in repo.detail
    assert "fast-forward" in repo.output
    assert not (clone / ".git" / "rebase-merge").exists()
    assert not (clone / ".git" / "MERGE_HEAD").exists()


def test_pull_skips_detached_head_and_branches_without_upstream(tmp_path: Path) -> None:
    _, clone = origin_and_clone(tmp_path)
    git(clone, "checkout", "-q", "--detach")
    detached = Repo(str(clone))
    pull(detached)
    assert (detached.state, detached.detail) == (SKIPPED, "detached HEAD")
    git(clone, "checkout", "-qb", "local-only")
    no_upstream = Repo(str(clone))
    pull(no_upstream)
    assert (no_upstream.state, no_upstream.detail) == (SKIPPED, "no upstream")


def test_pull_reports_an_upstream_branch_that_is_gone(tmp_path: Path) -> None:
    _, clone = origin_and_clone(tmp_path)
    git(clone, "config", "branch.main.merge", "refs/heads/deleted")
    repo = Repo(str(clone))
    pull(repo)
    assert (repo.state, repo.detail) == (SKIPPED, "upstream branch is gone")


def test_pull_records_an_unexpected_error_as_failed(tmp_path: Path) -> None:
    repo = Repo(str(tmp_path / "missing"))
    pull(repo)
    assert repo.state == FAILED
    assert repo.detail


def test_pull_env_keeps_a_configured_ssh_command(tmp_path: Path) -> None:
    _, clone = origin_and_clone(tmp_path)
    assert pull_env(str(clone)).get("GIT_SSH_COMMAND") == "ssh -o BatchMode=yes"
    git(clone, "config", "core.sshCommand", "ssh -i key")
    assert "GIT_SSH_COMMAND" not in pull_env(str(clone))


def test_summarize_error_prefers_fatal_then_error_then_last_line() -> None:
    assert summarize_error("hint: x\nfatal: Not possible to fast-forward, aborting.\n") == (
        "Not possible to fast-forward, aborting."
    )
    assert summarize_error("error: Your local changes would be overwritten\n\tf.txt\n") == (
        "Your local changes would be overwritten"
    )
    assert summarize_error("something odd\nhint: ignore me\n") == "something odd"
    assert summarize_error("") == "git pull failed"


def test_fit_counts_wide_characters_as_two_columns() -> None:
    assert cells("🚀🚀") == 4
    assert fit("🚀🚀🚀🚀🚀", 6) == "🚀🚀… "
    assert all(cells(fit(text, 5)) == 5 for text in ("ab", "abcdefg", "🚀🚀🚀🚀🚀", "a🚀b🚀c"))
