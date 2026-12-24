---
name: gh-pr-issue
description: Mechanics for safely creating, editing, and commenting on GitHub PRs, issues, and comments via the gh CLI. Covers correct --body/--body-file usage (the `--body -` and process-substitution traps) and the rule against filing issues without explicit direction. Use when running `gh issue`/`gh pr` create/edit/comment, or whenever a body must be passed to gh.
---

# GitHub PR / issue / comment mechanics (gh CLI)

Rules for using `gh` to create, edit, or comment on PRs, issues, and comments.
These are **uniform across every `gh` create/edit/comment subcommand** — there
are no exceptions and no per-subcommand stdin semantics.

## Before you file anything

Never create a GitHub issue (or PR) without explicit direction to do so.
"Investigate X" or "research X" is not direction to file — confirm both the
target repo and the go-ahead before creating anything. Drafting locally for the
user to review is fine; creating it on GitHub is not. When in doubt, show the
user the draft and ask.

## Passing bodies: the traps

`--body` (`-b`) always takes its value as a **literal string**, on every
subcommand (`issue create`, `pr create`, `issue edit`, `pr edit`, `issue
comment`, `pr comment`). `--body` is never a stdin reader.

- **Never `--body -`.** It sets the body to the literal string `-` and silently
  ignores any pipe. Result: an issue/PR/comment whose entire body is `-`.
- **Never `--body <(...)`** (process substitution). It sets the body to the
  literal path (e.g. `/dev/fd/63`). Same trap.
- **Never `--body-file <(...)`** when the `gh` call may be wrapped (e.g. by a
  `devenv shell --` layer): the process-substitution fd often does not survive
  the wrapper, leaving an empty or truncated body.

## Passing bodies: the correct forms

Only two forms work, and they are uniform across subcommands:

- **`--body-file -`** reads stdin. Use for a pipe or heredoc:

  ```bash
  cat <<'EOF' | gh pr create --base main --head <branch> --title "..." --body-file -
  <markdown body>
  EOF
  ```

- **`--body-file <path>`** reads a real file. This is the **recommended default**
  for long bodies and for any `gh` call that may be wrapped (e.g. by
  `devenv shell --`), because it does not depend on stdin being forwarded:

  ```bash
  gh issue create --title "..." --body-file /tmp/issue_body.md
  gh issue edit 1234 --body-file /tmp/issue_body.md
  ```

Write the body to a real temp file first, then pass `--body-file <path>`.

## Verify after creating

After `gh issue create` / `gh pr create`, confirm the stored body is not `-` or
`/dev/fd/63` (`gh issue view N` / `gh pr view N`). If it is, the wrong body form
was used — redo it with `--body-file`.