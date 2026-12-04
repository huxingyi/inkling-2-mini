#!/bin/bash
# Runs scripts/bench-image.py, then prints the quality summary from results.
# Requires the server running (scripts/start-server.sh).
# Usage: scripts/bench-image.sh [sizes=100000,250000,...]
set -euo pipefail
cd "$(dirname "$0")/.."
python3 scripts/bench-image.py ${1:+--sizes "$1"}
echo
echo "=== Quality summary ==="
python3 - <<'PY'
import json, pathlib
res = json.loads(pathlib.Path("bench/image-results.json").read_text())
for r in res.get("results", []):
    print(f"{r.get('target'):>8} B: quality={r.get('quality')}  matched={','.join(r.get('matched') or []) or '-'}  answer={r.get('answer')!r}")
PY
