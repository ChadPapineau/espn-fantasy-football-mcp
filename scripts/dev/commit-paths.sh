#!/bin/zsh
# commit-paths.sh — commit EXPLICIT owned paths on the current build branch and push it, without
# touching the shared index or any other agent's uncommitted work (CLAUDE.md "Security", "Workflow").
# Ported from sibling @d72e03b, adapted (no attribution trailer is added — one is refused; the message
# itself is scanned and checked).
#
# Usage (any cwd):  scripts/dev/commit-paths.sh "<conventional subject>\n\n<body>" <path>...
#   A literal "\n" in the message becomes a newline; the message is then cleaned like an edited
#   `git commit` message (`git stripspace --strip-comments`: `#` comment lines dropped) and that one
#   cleaned text is what is checked, scanned and committed. <path> may be a file or a directory you
#   own; additions, edits and deletions under it are included; git-ignored files never are.
#
# Refuses (nothing committed) when:
#   * the branch is main/master, or HEAD is detached (exit 7)
#   * a path is outside the repository (exit 1)
#   * the change is empty (exit 3), or touches a path not under the given paths (exit 4)
#   * a changed name looks like an iCloud/Finder conflict copy, "x 2.ts" (exit 8)
#   * scripts/dev/scan-secrets.mjs finds a secret, a personal identifier or a deny-list term in any
#     blob being committed, in its path, in the message, or in the name of the branch the push
#     publishes (exit 9) — a branch name is published like a path (branch list, PR head, run names)
#   * the author/committer address is not a GitHub no-reply address (exit 10)
#   * the message is not a Conventional Commit or carries an AI attribution trailer (exit 11)
#   * an explicitly named file is git-ignored, so it would be left out silently (exit 12)
#   * a named directory under src/, tests/, scripts/ or skills/ holds a git-ignored file that is
#     not OS junk (.DS_Store, ._*, Thumbs.db, editor swap files) — a source file an over-broad
#     .gitignore pattern would drop: local runs pass, CI fails or a test is never committed (exit 12)
#
# How: a private index (GIT_INDEX_FILE) is built from HEAD, the paths are added to it, `git
# commit-tree` + a compare-and-swap `update-ref` move the branch, and the shared index is realigned
# for those paths only. A mkdir lock in the worktree's git dir serialises commits. Then the branch is pushed.
set -euo pipefail
ROOT=$(git rev-parse --show-toplevel); cd "$ROOT"
(( $# >= 2 )) || { print -u2 "usage: commit-paths.sh \"<message>\" <path>..."; exit 1; }
msg=${1//\\n/$'\n'}; shift
branch=$(git symbolic-ref -q --short HEAD) || { print -u2 "commit-paths: HEAD is detached — check out a build/* branch"; exit 7; }
[[ $branch == main || $branch == master ]] && { print -u2 "commit-paths: refusing to commit on $branch — use a build/* branch"; exit 7; }

rel=()
for p in "$@"; do
  abs=${p:A}
  [[ $abs == $ROOT/* ]] || { print -u2 "commit-paths: outside the repo: $p"; exit 1; }
  rel+=("${abs#$ROOT/}")
done

# git-ignored files are never committed — so an explicitly named one is an error (it would be
# dropped silently), and ignored files under a named directory are reported
for r in "${rel[@]}"; do
  if [[ -f $r ]] && git check-ignore -q --no-index -- "$r"; then
    print -u2 "commit-paths: $r is git-ignored (.gitignore) and would be silently left out — rename it; nothing committed"
    exit 12
  fi
  if [[ -d $r ]]; then
    ignored=(${(0)"$(git ls-files -z --others --ignored --exclude-standard -- "$r")"})
    if (( ${#ignored} )); then
      if [[ $r == (src|tests|scripts|skills) || $r == (src|tests|scripts|skills)/* ]]; then
        source_ignored=()
        for f in "${ignored[@]}"; do
          base=${f:t}
          [[ $base == (.DS_Store|Thumbs.db|desktop.ini|Desktop.ini) || $base == ._* || $base == *.sw[op] || $base == *~ ]] && continue
          [[ $f == (src|tests|scripts|skills)/* ]] && source_ignored+=("$f")
        done
        if (( ${#source_ignored} )); then
          print -u2 "commit-paths: ${#source_ignored} git-ignored file(s) under a source directory would be silently left out: ${source_ignored[*]} — fix .gitignore or rename; nothing committed"
          exit 12
        fi
      fi
      print -u2 "commit-paths: note: ${#ignored} git-ignored file(s) under $r are NOT included: ${ignored[*]}"
    fi
  fi
done

# the per-worktree git dir: in a linked worktree `.git` is a file, so "$ROOT/.git/…" could never be made
LOCK="$(git rev-parse --absolute-git-dir)/commit-paths.lock"
waited=0
until mkdir "$LOCK" 2>/dev/null; do
  owner=$(cat "$LOCK/pid" 2>/dev/null || true)
  if [[ -n $owner ]] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "$LOCK"; continue; fi
  (( waited >= 900 )) && { print -u2 "commit-paths: lock held for ${waited}s by pid $owner"; exit 75; }
  sleep 2; waited=$((waited + 2))
done
print $$ > "$LOCK/pid"
IDX=$(mktemp -u "${TMPDIR:-/tmp}/eff-idx.XXXXXX")
ERR=$(mktemp "${TMPDIR:-/tmp}/eff-push.XXXXXX")
MSG=$(mktemp "${TMPDIR:-/tmp}/eff-msg.XXXXXX")
trap 'rm -rf "$LOCK"; rm -f "$IDX" "$ERR" "$MSG"' EXIT INT TERM HUP
# cleaned the way `git commit` cleans an edited message (comment lines dropped — core.commentChar —,
# trailing whitespace and blank-line runs collapsed) BEFORE the check, the scan and commit-tree read
# the SAME file: `git commit-tree -F` keeps `#` lines verbatim, so a check that ignored them would
# pass a `#…` subject or a `# Co-Authored-By:` trailer that is then published
print -r -- "$msg" | git stripspace --strip-comments > "$MSG"

# the message first: it is published with the commit
"$ROOT/scripts/dev/with-node.sh" node "$ROOT/scripts/dev/check-commit-msg.mjs" "$MSG" \
  || { print -u2 "commit-paths: commit message refused — nothing committed"; exit 11; }

PARENT=$(git rev-parse HEAD)
GIT_INDEX_FILE=$IDX git read-tree "$PARENT"
# a private index, explicit pathspecs only (never the shared index)
GIT_INDEX_FILE=$IDX git add -A -- "${rel[@]}"
T=$(GIT_INDEX_FILE=$IDX git write-tree)
# NUL-separated, so a name git would C-quote (non-ASCII, tab, quote) stays the real name
changed=(${(0)"$(git diff --name-only -z --no-renames "$PARENT" "$T")"})
(( ${#changed} )) || { print -u2 "commit-paths: nothing to commit under: ${rel[*]}"; exit 3; }

for c in "${changed[@]}"; do
  ok=0
  for r in "${rel[@]}"; do [[ $c == $r || $c == $r/* ]] && { ok=1; break; }; done
  (( ok )) || { print -u2 "commit-paths: unexpected path in commit: $c — nothing committed"; exit 4; }
done

# iCloud/Finder conflict copies ("types 2.ts", "coverage 2") must never be committed
for c in "${changed[@]}"; do
  base=${c:t}
  if [[ $base =~ ' [0-9]+(\.[^.]+)*$' ]]; then
    print -u2 "commit-paths: refusing a conflict-copy name (iCloud/Finder duplicate?): $c — nothing committed"; exit 8
  fi
done

# the commit identity: a machine-derived address must never be published
"$ROOT/scripts/dev/with-node.sh" node "$ROOT/scripts/dev/scan-secrets.mjs" --identity \
  || { print -u2 "commit-paths: commit identity refused — nothing committed"; exit 10; }
# then EXACTLY the blobs being committed (the private index against HEAD, read by object id, any
# status but a deletion), the message, and the ref the push below publishes — the very name it
# pushes, whatever HEAD names by then (Stage C finding scan-ref-names-unscanned)
GIT_INDEX_FILE=$IDX "$ROOT/scripts/dev/with-node.sh" node "$ROOT/scripts/dev/scan-secrets.mjs" --index --message "$MSG" --ref "refs/heads/$branch" \
  || { print -u2 "commit-paths: secret/identifier scan FAILED — nothing committed"; exit 9; }

C=$(git commit-tree "$T" -p "$PARENT" -F "$MSG")
git update-ref "refs/heads/$branch" "$C" "$PARENT"
git reset -q -- "${rel[@]}" 2>/dev/null || true
print "commit-paths: committed ${C[1,10]} on $branch (${#changed} path(s))"

for attempt in 1 2 3 4; do
  if git push -q origin "$branch" 2>"$ERR"; then print "commit-paths: pushed $branch"; exit 0; fi
  print -u2 "commit-paths: push attempt $attempt failed: $(tail -1 "$ERR")"
  sleep $((attempt * 3))
done
print -u2 "commit-paths: committed locally but the push failed — report this; the orchestrator will push"
exit 5
