#!/usr/bin/env bash
# describe.sh — describe a screenshot using a vision-capable model.
#
# Fallback for text-only main models. The main model should `read` the PNG
# itself when it accepts images (see SKILL.md); use this only when that read
# reports "model does not support images".
#
# Spawns a throwaway `pi` subprocess in print mode with a vision model. The
# description is printed to stdout and appended to a JSONL history so callers
# like "compare to the last screenshot" can reference prior captures.
#
# Usage:
#   describe.sh <image.png>                   # default prompt + default model
#   describe.sh <image.png> "<prompt>"        # custom prompt
#   VISION_MODEL=z-ai/glm-4.6v describe.sh ... # override model
#
# Env:
#   VISION_MODEL   (default: z-ai/glm-5v-turbo)
#   SCREENSHOT_DIR (default: /tmp/pi-screenshots)
#   PI_BIN         (default: pi)  — set to a full path if pi isn't on PATH here
#
# The subprocess reads the image with pi's `read` tool, which downsamples it
# (long side ~2000 px, JPEG) before sending. No manual resize is needed; tune
# with `inputLimits.images.resize` in models.json for the vision model.
set -euo pipefail

IMG="${1:?usage: describe.sh <image.png> [prompt]}"
PROMPT="${2:-Describe what is visible on this screen. Be concrete: list UI elements, open windows, any text or code shown, and overall layout. Keep it under ~150 words.}"

MODEL="${VISION_MODEL:-z-ai/glm-5v-turbo}"
DIR="${SCREENSHOT_DIR:-/tmp/pi-screenshots}"
PI="${PI_BIN:-pi}"
mkdir -p "$DIR"

if [ ! -f "$IMG" ]; then
  echo "describe.sh: image not found: $IMG" >&2
  exit 1
fi

# Resolve pi to an absolute path if it is on PATH (subshells may have a minimal PATH).
if ! command -v "$PI" >/dev/null 2>&1; then
  if command -v pi >/dev/null 2>&1; then PI="$(command -v pi)"; fi
fi

# Ask the vision model to read the image and describe it.
DESC="$("$PI" -p --no-session --no-skills --model "$MODEL" \
  "Use the read tool to read this image: $IMG

Then answer:
$PROMPT

Output only the answer, no preamble." 2>/dev/null)"

if [ -z "$DESC" ]; then
  echo "describe.sh: vision model $MODEL returned nothing for $IMG" >&2
  exit 1
fi

# Append to JSONL history (one JSON object per line).
TS="$(date -Iseconds 2>/dev/null || date)"
TS_MS="$(date +%s%3N 2>/dev/null || date +%s)"
LINE="$(printf '%s' "$DESC" | tr -d '\r')"
# Build compact JSON, escaping the description text.
JSON_DESC="$(printf '%s' "$LINE" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read().strip()))')"
printf '{"ts":"%s","ts_ms":%s,"path":%s,"model":"%s","description":%s}\n' \
  "$TS" "${TS_MS:-0}" "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$IMG")" \
  "$MODEL" "$JSON_DESC" >> "$DIR/history.jsonl"

printf '%s' "$DESC"
