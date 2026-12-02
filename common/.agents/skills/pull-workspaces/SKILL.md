---
name: pull-workspaces
description: Pull the latest changes into the main checkout of every herdr workspace, skipping linked worktrees, and report which pulls updated, failed, or were skipped, and which workspaces are not git repos. Use when the user asks to pull, update, or sync all their workspaces or repos, or runs /pull-workspaces.
---

# Pull Workspaces

## 1. Run the script

```bash
~/.agents/skills/pull-workspaces/scripts/pull_workspaces.py --json
```

It reads the workspace list from the running herdr server and pulls each repo once with `git pull --ff-only --no-rebase`.
A pull either fast-forwards or fails cleanly, so a failure never leaves a merge or rebase in progress.

It prints one JSON object whose `status` is `ok`, `failed` when any pull failed, or `error` when herdr could not list the workspaces (then `error` says why and nothing was pulled).

## 2. Report back

Lead with `summary`, then go through `repos` by `state`, failures first:
- `failed`: the workspaces, `path`, and `detail`; quote `output` when `detail` alone does not explain it.
- `updated`: the workspaces, `branch`, and `detail`.
- `skipped`: the workspaces and `detail` (detached HEAD, no upstream, or an upstream branch that is gone).
- `up_to_date`: a count only.

Then `not_pulled`, by `reason`:
- `herdr_error`: the workspace and the message in `path`.
- `not_git` and `no_directory`: the workspace and `path`, in one line.
- `worktree`: a count only.

Do not fix a failed pull (stash, rebase, merge, reset) unless the user asks; say what you would run instead.

## For the user

In a terminal, `pull-workspaces` runs the same pulls with a live table.
