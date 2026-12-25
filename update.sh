#!/bin/bash
set -euo pipefail

# --------------------------------------------------------------------------
# Usage:
#   ./update.sh              pull the site, then rebuild and publish every
#                            project whose repository has changed
#   ./update.sh --force      rebuild and publish all projects
# --------------------------------------------------------------------------

# Never hang on a credential prompt: a private/missing repo should fail loudly
export GIT_TERMINAL_PROMPT=0

FORCE=0

# The commit each project was last deployed from is noted in here. It lies
# inside .git so that it is neither tracked nor in the way of a pull.
STAMP_DIR=""
LIVE_DIR=""
BUILD_DIR=""

# Is the project missing on the site, or not at the latest commit?
needs_update() {
  local repo_url=$1 repo_name=$2 latest
  latest=$(git ls-remote "$repo_url" HEAD | cut -f1)
  [ -n "$latest" ] || { echo "no commit found at $repo_url" >&2; exit 1; }
  if [ "$FORCE" -eq 0 ] && [ -d "$LIVE_DIR/$repo_name" ] &&
     [ "$(cat "$STAMP_DIR/$repo_name" 2>/dev/null)" = "$latest" ]; then
    echo "==> $repo_name is up to date (${latest:0:7})."
    return 1
  fi
}

# Note the commit that was published (from the clone, not from needs_update:
# there may have been a push in between).
fetch() { git clone --depth 1 "$1" "$BUILD_DIR/$2"; }
commit_of() { git -C "$BUILD_DIR/$1" rev-parse HEAD; }
note_deployed() { mkdir -p "$STAMP_DIR"; echo "$2" > "$STAMP_DIR/$1"; }

check_wasm_tools() {
  command -v wasm-pack >/dev/null 2>&1 || {
    echo "wasm-pack not found. Install it with: cargo install wasm-pack" >&2
    exit 1
  }
  rustup target list --installed 2>/dev/null | grep -q wasm32-unknown-unknown || {
    echo "Adding wasm32 target..."; rustup target add wasm32-unknown-unknown
  }
}

# Clone, build, and publish ONLY the necessary web files. The old version stays
# online until the new one is complete, also if the build fails.
deploy_wasm() {
  local repo_url=$1 repo_name=$2 wasm_out_dir=$3
  needs_update "$repo_url" "$repo_name" || return 0

  echo "==> Building $repo_name..."
  check_wasm_tools
  fetch "$repo_url" "$repo_name"
  local commit
  commit=$(commit_of "$repo_name")
  cd "$BUILD_DIR/$repo_name"
  wasm-pack build --target web --out-dir "$wasm_out_dir" --release

  # Next to the live folder, so that the exchange below is a mere renaming.
  local target="$LIVE_DIR/$repo_name" new="$LIVE_DIR/.$repo_name.new"
  rm -rf "$new"
  mkdir "$new"
  # -prune ignores the .git and target directories to save time.
  find . -type d \( -name ".git" -o -name "target" \) -prune -o \
         -type f \( -name "*.html" -o -name "*.js" -o -name "*.css" -o -name "*.wasm" -o -name "*.stx" \) -print0 |
  while IFS= read -r -d '' file; do
    mkdir -p "$new/$(dirname "$file")"
    cp "$file" "$new/$file"
  done
  cd "$LIVE_DIR"
  rm -rf "$target"
  mv "$new" "$target"
  note_deployed "$repo_name" "$commit"
}

# Static project: nothing to compile. The repo's own layout is published
# verbatim. Existing files are overwritten, extra files on the server are left
# alone: reviewers' decisions move problems between the candidates/ and
# accepted/ folders there, and a wipe would throw them away.
deploy_static() {
  local repo_url=$1 repo_name=$2
  local target="$LIVE_DIR/$repo_name" commit=""

  if needs_update "$repo_url" "$repo_name"; then
    echo "==> Publishing $repo_name (static, no build)..."
    fetch "$repo_url" "$repo_name"
    commit=$(commit_of "$repo_name")
    mkdir -p "$target"
    # publish the working tree, minus git's own bookkeeping
    rm -rf "$BUILD_DIR/$repo_name/.git"
    cp -r "$BUILD_DIR/$repo_name/." "$target/"
  fi

  # All of the following also when nothing is new in the repo: it takes care
  # of what happened on the server.

  # Permissions for a restricted server: every problem is fetched by name out
  # of a manifest, never by listing a directory, so each directory needs the
  # search bit and each published file the read bit. Symbolic modes (capital X
  # = directories only) so group/write bits the CGI relies on survive.
  chmod a+x "$target"
  chmod -R a+rX "$target/web"
  find "$target/web" -name '*.cgi' -exec chmod a+rx {} +
  for d in candidates accepted rejected; do
    if [ -d "$target/$d" ]; then
      chmod a+x "$target/$d"                                  # enterable ...
      find "$target/$d" -type f -exec chmod a+r {} +          # ... files readable
    fi
  done
  # review.cgi records decisions in this log and cannot do anything else: it
  # has no write access to the pool directories. It runs as the web server's
  # user, so the log has to be writable by someone other than the owner.
  # Set LOG_MODE= if your host lets you use a shared group instead.
  local log="$target/review-log.jsonl"
  [ -e "$log" ] || : > "$log"
  chmod "${LOG_MODE:-666}" "$log"

  # Carry out the decisions recorded since the last run and bring the manifests
  # in line with where the files actually are. So a stale committed manifest
  # cannot roll back a decision.
  if [ -f "$target/web/update.py" ]; then
    python3 "$target/web/update.py" --root "$target" ||
      echo "  WARNING: web/update.py reported problems (above)." >&2
  else
    echo "  WARNING: $target/web/update.py is missing -- review decisions" \
         "are not applied and the manifests may be stale." >&2
  fi

  if [ ! -f "$target/web/manifest.json" ] && \
     [ ! -f "$target/web/problems.json" ]; then
    echo "  WARNING: no manifest published for $repo_name --" \
         "the page will load but show no problems." >&2
  fi
  [ -z "$commit" ] || note_deployed "$repo_name" "$commit"
}

main() {
  for arg in "$@"; do
    case "$arg" in
      -f|--force) FORCE=1 ;;
      -h|--help) sed -n '/^# Usage:/,/^# ---/p' "$0"; exit 0 ;;
      *) echo "unknown option: $arg (try --help)" >&2; exit 1 ;;
    esac
  done

  echo "Pulling latest changes for the main website..."
  git pull origin main

  # The live website is the current directory (WWW root)
  LIVE_DIR="$PWD"
  STAMP_DIR="$(git rev-parse --absolute-git-dir)/deployed"
  BUILD_DIR=$(mktemp -d)
  trap 'rm -rf -- "$BUILD_DIR" "$LIVE_DIR"/.*.new' EXIT

  deploy_wasm "https://github.com/rlauff/rhombic_strips.git" "rhombic_strips" "www/pkg"
  deploy_wasm "https://github.com/rlauff/subtext.git" "subtext" "pkg"
  deploy_wasm "https://github.com/rlauff/quiver_mutations.git" "quiver_mutations" "pkg"
  deploy_static "https://github.com/rlauff/dead-or-alive.git" "dead-or-alive"

  echo "Deploy complete!"
}

# Bash has read the whole file before main starts, so the pull may replace it.
main "$@"; exit
