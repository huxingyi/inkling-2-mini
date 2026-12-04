#!/bin/bash
# Benchmark every llama.cpp version recorded in this repo's git history.
#
# For each version: find (or download) a build, swap ./llama.cpp in,
# run ./scripts/start-server.sh, measure tok/s, stop the server, and
# restore the original ./llama.cpp.
#
# Prereq: no llama-server currently running (port 8080 must be free).
# Usage: ./scripts/bench-llama.sh [--dry-run]
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8080}"
MAX_TOKENS="${MAX_TOKENS:-128}"
WARMUP="${WARMUP:-1}"
RUNS="${RUNS:-2}"
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1

# --- Collect versions from git history (oldest first) ---
META=$(mktemp)
TAGS=""
for c in $(git log --reverse --format=%H -- scripts/setup.sh); do
  tag=$(git show "$c:scripts/setup.sh" 2>/dev/null | sed -n "s/^TAG=\"\(.*\)\"/\1/p")
  sha=$(git show "$c:scripts/setup.sh" 2>/dev/null | sed -n "s/^SHA256=\"\(.*\)\"/\1/p")
  [ -n "$tag" ] || continue
  grep -q "^$tag " "$META" 2>/dev/null && continue
  echo "$tag $sha" >> "$META"
  TAGS="$TAGS $tag"
done
TAGS="${TAGS# }"
echo "Versions found: $TAGS"
[ -z "$TAGS" ] && { echo "No versions found in git history"; exit 1; }
ORIGINAL_TAG=$(cat llama.cpp/.tag 2>/dev/null || echo unknown)
BACKUP="llama.cpp.bench-backup"

find_build() {
  local tag=$1
  if [ "$tag" = "$ORIGINAL_TAG" ]; then echo llama.cpp; return 0; fi
  local d
  d=$(ls -d llama.cpp.old.$tag* 2>/dev/null | head -1 || true)
  [ -n "$d" ] && { echo "$d"; return 0; }
  echo ""
}

fetch_build() {
  local tag=$1 sha=$2 dest=$3
  local url="https://github.com/unslothai/llama.cpp/releases/download/$tag/llama-$tag-bin-macos-arm64.tar.gz"
  echo "  downloading $url"
  mkdir -p "$dest"
  curl -fL --retry 3 -o "/tmp/$tag.tar.gz" "$url"
  if [ -n "$sha" ]; then echo "$sha  /tmp/$tag.tar.gz" | shasum -a 256 -c -; fi
  tar -xzf "/tmp/$tag.tar.gz" -C "$dest" --strip-components=1
  rm "/tmp/$tag.tar.gz"
  [ -x "$dest/llama-server" ] || { echo "  missing llama-server in $dest" >&2; return 1; }
  echo "$tag" > "$dest/.tag"
}

benchmark() {
  SERVER_TAG=$1
  python3 - "$PORT" "$MAX_TOKENS" "$RUNS" "$WARMUP" <<'PY'
import json, sys, time, urllib.request
port, max_tok, runs, warmup = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
def call():
    body = json.dumps({"model":"inkling-2-mini","messages":[{"role":"user","content":"Write a 200-word essay on why tokens matter."}],
                       "max_tokens":max_tok,"temperature":0.7}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",
                                 data=body, headers={"Content-Type":"application/json"})
    t0=time.time()
    with urllib.request.urlopen(req, timeout=300) as r:
        data=json.load(r)
    return data, time.time()-t0
total=0.0
for i in range(warmup+runs):
    d,dt=call()
    tok=d.get("usage",{}).get("completion_tokens",0)
    if i<warmup: continue
    total+=tok/dt
    print(f"  run {i-warmup+1}: {tok} tokens in {dt:.1f}s -> {tok/dt:.1f} tok/s")
avg=total/runs if runs else 0
print(f"  AVG: {avg:.1f} tok/s")
with open("bench/.latest_avg","w") as f: f.write(f"{avg:.2f}")
PY
}

start_server() {
  TAG=$1
  mkdir -p bench
  ./scripts/start-server.sh > "bench/server-$TAG.log" 2>&1 &
  SERVER_PID=$!
  for i in $(seq 1 90); do
    curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && { echo "  server up after ~$((i*2))s"; return 0; }
    kill -0 "$SERVER_PID" 2>/dev/null || { echo "  server exited early; see bench/server-$TAG.log" >&2; return 1; }
    sleep 2
  done
  echo "  server did not become healthy in time; see bench/server-$TAG.log" >&2
  kill "$SERVER_PID" 2>/dev/null || true
  return 1
}

restore() {
  if [ -e "$BACKUP" ]; then
    rm -rf llama.cpp
    mv "$BACKUP" llama.cpp
  fi
}
trap restore EXIT

if [ "$DRY" = 1 ]; then
  echo "Current build: $ORIGINAL_TAG"
  for tag in $TAGS; do
    b=$(find_build "$tag")
    echo "  $tag  ($([ -n "$b" ] && echo "$b" || echo 'will download'))"
  done
  exit 0
fi

if curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "Port $PORT is already serving llama-server. Stop it first (you can't run two)." >&2
  echo "Then re-run this script." >&2; exit 2
fi

if [ -e "$BACKUP" ]; then echo "$BACKUP already exists; remove it first." >&2; exit 2; fi

ORIGINAL_TAG=$(cat llama.cpp/.tag 2>/dev/null || echo unknown)
echo "Current build: $ORIGINAL_TAG"

mkdir -p bench
RESULTS="bench/results-$(date +%Y%m%d-%H%M%S).txt"
: > "$RESULTS"

for tag in $TAGS; do
  echo "=== $tag ==="
  build=$(find_build "$tag")
  if [ -z "$build" ]; then
    build="bench/build-$tag"
    sha=$(grep "^$tag " "$META" | cut -d" " -f2); fetch_build "$tag" "$sha" "$build"
  fi
  if [ "$build" != llama.cpp ]; then
    mv llama.cpp "$BACKUP"
    ln -s "$build" llama.cpp
  fi
  start_server "$tag" || echo "  (server failed; continuing)"
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    benchmark "$tag"
  fi
  kill "${SERVER_PID:-0}" 2>/dev/null || true
  sleep 3
  if [ "$build" != llama.cpp ]; then
    rm -rf llama.cpp
    mv "$BACKUP" llama.cpp
  fi
  avg=$(cat bench/.latest_avg 2>/dev/null || echo "n/a")
  echo "$tag, $avg" >> "$RESULTS"
  rm -f bench/.latest_avg
done

echo
echo "Results: $RESULTS"
cat "$RESULTS"
