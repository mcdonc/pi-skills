#!/usr/bin/env bash
# last.sh — list the most recent captures, newest last, with any descriptions.
#
# Usage:
#   last.sh            # the most recent capture (path + description, if any)
#   last.sh 3          # the last 3 captures
#   last.sh --json     # the last capture as a raw JSON line
#   last.sh 2 --json   # last 2 as JSON lines
#
# Captures are discovered from the screenshot PNGs (by mtime), so captures the
# main model read directly — which never get a description — are listed too.
# Descriptions recorded by describe.sh are joined in by path.
#
# Env:
#   SCREENSHOT_DIR (default: /tmp/pi-screenshots)
set -euo pipefail
DIR="${SCREENSHOT_DIR:-/tmp/pi-screenshots}"
HIST="$DIR/history.jsonl"

COUNT="1"
AS_JSON=0
for a in "$@"; do
  case "$a" in
    --json) AS_JSON=1 ;;
    ''|*[!0-9]*) ;; # ignore non-numeric
    *) COUNT="$a" ;;
  esac
done

python3 - "$DIR" "$HIST" "$COUNT" "$AS_JSON" <<'PY'
import glob, json, os, sys
from datetime import datetime

d, hist, count, as_json = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4] == "1"

desc = {}
if os.path.exists(hist):
    with open(hist, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except Exception:
                continue
            if r.get("path") and r.get("description"):
                desc[r["path"]] = r  # later entries win

pngs = sorted(glob.glob(os.path.join(d, "screenshot-*.png")), key=os.path.getmtime)
if not pngs:
    print(f"No screenshots yet in {d}.", file=sys.stderr)
    sys.exit(0)

sel = pngs[-count:]
first_idx = len(pngs) - len(sel) + 1
for i, p in enumerate(sel, start=first_idx):
    r = desc.get(p)
    if as_json:
        out = dict(r) if r else {}
        out.setdefault("ts", datetime.fromtimestamp(os.path.getmtime(p)).isoformat())
        out.setdefault("ts_ms", int(os.path.getmtime(p) * 1000))
        out.setdefault("path", p)
        print(json.dumps(out, ensure_ascii=False))
        continue
    ts = r["ts"] if r else datetime.fromtimestamp(os.path.getmtime(p)).isoformat(timespec="seconds")
    model = r["model"] if r else "no description"
    print(f"#{i}  {ts}  {p}  [{model}]")
    if r:
        print(r["description"].strip())
    else:
        print("(not described — read the PNG to see it)")
    print()
PY
