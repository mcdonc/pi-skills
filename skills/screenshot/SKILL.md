---
name: screenshot
description: Capture the left monitor and read it directly with the main model (falls back to a vision model only when the main model is text-only). Use when the user says /screenshot or asks to screenshot the screen and act on what's shown (compare, read text, answer about, etc.).
---

# Screenshot skill

Capture the user's left monitor and **look at it yourself**: `read` the PNG.
The main model stays in charge the whole time. Only when the main model is
text-only, delegate the single "seeing" step to a throwaway vision subprocess
(`describe.sh`) and reason over its description.

## Commands

- `capture.sh [out.png]` — capture the left monitor. Prints the output path.
  Default: `import -window root -crop 3840x2160+0+0 <out>`; on Wayland it uses
  `spectacle` + `magick` instead (X11 grabbers capture nothing there).
  Override geometry via `CAPTURE_ARGS=...`, or the whole binary via `CAPTURE_BIN=...`.
- `last.sh [N] [--json]` — list the most recent N captures (default 1), newest
  last: path, plus the vision description when one exists. Use for "compare to
  the last screenshot", then `read` the earlier PNGs.
- `describe.sh <image.png> [prompt]` — fallback for text-only main models.
  Describes an image with a vision model, prints the description, and records
  it in history. Override the model with `VISION_MODEL=...`
  (default `z-ai/glm-5v-turbo` via OpenRouter).

History: `$SCREENSHOT_DIR/history.jsonl` (default `/tmp/pi-screenshots/history.jsonl`),
one JSON object per line: `{ts, ts_ms, path, model, description}`. Only
`describe.sh` writes it. Captures you `read` directly show up in `last.sh`
without a description.

All scripts are in this skill's `scripts/` directory. Use the directory of this
SKILL.md file as the base for relative paths. For example, if this skill is at
`~/.pi/agent/skills/screenshot/SKILL.md`, run `~/.pi/agent/skills/screenshot/scripts/capture.sh`.

## Workflow

When the user runs `/screenshot <further command>` (or asks equivalently):

1. **Capture** the left monitor:
   ```bash
   <skill_dir>/scripts/capture.sh
   ```
   It prints the path to the new screenshot, e.g. `/tmp/pi-screenshots/screenshot-20260627-065500.png`.

2. **Look at it** with the `read` tool:
   ```
   read <printed path>
   ```
   pi downsamples the image automatically (long side ≈2000 px, JPEG) before it
   reaches the model. The PNG on disk stays full resolution for crops.

3. **Check the result.** If it contains
   `tool image omitted: model does not support images`, the main model is
   text-only. Fall back:
   ```bash
   <skill_dir>/scripts/describe.sh "<printed path>"
   ```
   and use the printed description as the source of truth. Otherwise, continue
   with what you saw.

4. If the request refers to earlier screenshots ("compare to the last
   screenshot", "what changed?"), list them and `read` the earlier PNGs too:
   ```bash
   <skill_dir>/scripts/last.sh 3
   ```

5. **Carry out the user's `<further command>`** using what you saw. You stay in
   charge; the fallback subprocess only supplies a description.

## Reading small text on a 4K capture

The downscaled image can blur small terminal text. Do not guess; crop the
region at full resolution and `read` the crop:
```bash
magick <png> -crop WxH+X+Y +repage /tmp/pi-screenshots/crop.png
```
Coordinates in the first `read` are in the downscaled space; multiply by the
factor pi reports (1.92 for 3840x2160 → 2000x1125) to get original pixels.
Delete the crop when done.

## Notes

- Each `read` of an image puts it in the session context. Read each screenshot
  once; crop instead of re-reading the whole screen.
- The `describe.sh` fallback costs real tokens on a separate provider. One
  description per screenshot is enough.
- If the user only wants the screenshot file with no interpretation, run just
  `capture.sh` and report the path.
- If capture fails (`import` not found / X permissions / `spectacle` missing),
  report the error verbatim; don't interpret a missing image.
