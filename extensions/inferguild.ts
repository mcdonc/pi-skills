/**
 * inferguild (#188): the guild as a pi provider, with live model
 * discovery.
 *
 * The guildhall serves the served Book of Rates at GET /v1/models
 * (#45): every entry is a catalog model at least one connected
 * node is serving right now (#179). This extension registers the
 * `inferguild` provider in code — baseUrl, openai-completions,
 * API key — so no member hand-edits `models.json`, and
 * refreshes the catalog through pi's refreshModels hook: every
 * time the model picker opens, the served set is re-read, so a
 * node dropping a model removes it and a lane adding one shows it.
 *
 * Configuration lives in pi's global settings.json — the file at
 * getAgentDir()/settings.json, normally ~/.pi/agent/settings.json
 * — under an `inferguild` key:
 *
 *   "inferguild": {
 *     "hall": "https://your-guildhall.example",
 *     "apiKeyFile": "/run/agenix/your-guild-api-key"
 *   }
 *
 * `hall` is the guildhall's base URL, the same value the guild CLI
 * reads; /v1 is appended when absent. `apiKeyFile` is the path to a
 * file whose trimmed contents are an API key (`guild issue --label
 * ...`). The key is the app's, not the member's: it spends the tab
 * and nothing else. Reading it from a file keeps the secret out of
 * settings.json and out of the environment, where it would be
 * world-readable.
 *
 * GUILD_HALL and GUILD_TOKEN still work, as a fallback for setups
 * that predate settings.json configuration. The settings block wins
 * over the matching variable, field by field. An apiKeyFile that is
 * unreadable or empty is an error. The provider does not register,
 * and it does not fall back to a different key. A block that still
 * carries the old `tokenFile` key is refused by name, not read.
 *
 * Configured nowhere? The extension registers nothing and pi starts
 * as if it were not installed — a member without a guild sees no
 * noise.
 *
 * What each wire entry maps to (#188):
 *
 *   - id verbatim — the routing contract, boring on purpose;
 *   - label verbatim — the live state the hall leaks ("N nodes
 *     hot · queue N", "· thinks" for a reasoning model) — with
 *     the declared context window appended ("· 256K"): the
 *     picker renders the label and no other field of the
 *     definition, so a window that never rides the label is a
 *     window the member cannot see at choice time (#209);
 *   - rank — the catalog curation order, clamped for pi's
 *     shared search scale, so -spot twins sort below their
 *     interactive siblings;
 *   - cost zero: pi's footer hard-codes the `$` glyph and offers
 *     no currency field, so a groat rate would render as dollars
 *     (#223). The manifest's x-guild-price-* fields stay on the
 *     guild side, where the currency is known; pi gets no rate
 *     and shows no cost tab;
 *   - reasoning on when x-guild-reasoning is true — the hall's
 *     own "this model thinks" flag, so a thinking model offers
 *     pi's thinking levels;
 *   - contextWindow from x-guild-context, the catalog's own
 *     number, with a conservative fallback for a hall too old to
 *     publish it;
 *   - maxTokens from x-guild-max-output-tokens (#236), the
 *     catalog's output cap — the one owner of the number — with
 *     the same fallback shape as the window for a hall too old
 *     to publish it; pi sends it as max_tokens, never guesses
 *     it;
 *   - compat maxTokensField max_tokens on every mapped model —
 *     the engine's own word for the field. Pi's compat detection
 *     defaults a base URL it does not recognize to the
 *     max_completion_tokens alias; the declaration makes pi send
 *     the field the engine reads, with no alias translation and
 *     no dependence on hall-side normalization (#213).
 *
 * Input is text-only: the catalog carries no modality data, and
 * a vision claim the catalog cannot back would make pi ship an
 * image the engine rejects. A catalog that grows a modality field
 * grows this mapping with it.
 *
 * Offline: every successful non-empty fetch persists the catalog
 * through pi's models store (context.publish), and a refresh that
 * cannot reach the hall — or runs with the network off — restores
 * that snapshot, so pi starts with the last-known catalog instead
 * of an empty provider. An empty served set (no hot nodes) is a
 * transient state, not a catalog to remember: it empties the live
 * picker but leaves the snapshot standing.
 */
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PROVIDER_ID = "inferguild";
const PROVIDER_NAME = "InferGuild";

/** Fallback context window for a hall that publishes no
 * x-guild-context — one that predates the field, or an entry
 * that names none. The catalog's windows vary entry to entry and
 * the fallback is a single guess for all of them. The two failure
 * modes are not symmetrical (#233): a too-small guess makes pi
 * compact far too early against a real hall, while a too-large
 * guess only risks engine-side truncation, which the user sees
 * and can clear. So the guess errs large. */
const FALLBACK_CONTEXT_WINDOW = 32768;

/** Fallback output cap for a hall that publishes no
 * x-guild-max-output-tokens (#236), the same shape as the
 * window's: an entry that names no cap leaves the ceiling to the
 * client, and 32768 holds a thinking model's reasoning plus a
 * large tool-call response without crowding the window. */
const FALLBACK_MAX_TOKENS = 32768;

/** pi's fuzzy search penalizes rank * 5 on one scale shared
 * across all providers, and built-in providers leave rank
 * unset. The catalog's curation index can run deeper than that
 * scale wants, so the search-visible rank is clamped; the
 * picker list is not rank-sorted — wire order survives there —
 * so the clamp costs nothing in the list itself. */
const RANK_SEARCH_CAP = 9;

/** How long an error body may run before it is capped — above
 * the hall's longest error detail, short enough that a flood
 * cannot drown the terminal. */
const REASON_CAP = 320;

/** How many bytes of an error body are read and kept. Reads
 * land in whole chunks, so what is kept stays near this cap;
 * the rest of the body is cancelled, never drained. Only the
 * error path is capped — the success body is the catalog
 * itself, and a real catalog can run past any fixed ceiling. */
const BODY_CAP = 1024;

/** One entry of the hall's GET /v1/models answer: the OpenAI
 * fields plus the guild's additive x-guild-* extras. */
interface GuildModelWire {
  id: string;
  label?: string;
  rank?: number;
  "x-guild-max-output-tokens"?: number;
  "x-guild-reasoning"?: boolean;
  "x-guild-context"?: number;
}

/** One model as pi's provider config names it. */
interface GuildModelConfig {
  id: string;
  name: string;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  /** The engine's own word for the max-tokens field (#213). */
  compat: { maxTokensField: "max_tokens" };
  rank?: number;
  label?: string;
}

/** One model as pi's models store holds it: the full definition,
 * persisted and restored as-is. */
interface StoredModel extends GuildModelConfig {
  api: "openai-completions";
  provider: string;
  baseUrl: string;
}

/** Strip C0/C1 control characters — ANSI terminal escapes among
 * them — so hall-supplied text cannot paint pi's console. */
function stripControl(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** Read up to `cap` bytes (in whole chunks) of a response
 * body, cancelling the rest. A body that races the abort reads
 * as empty. */
async function readCapped(response: Response, cap: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch {
    // A body that races the abort is a body we do not need.
  } finally {
    reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, cap - off);
    buf.set(chunk.subarray(0, take), off);
    off += take;
    if (off >= cap) break;
  }
  return new TextDecoder().decode(buf);
}

/** The reason a non-2xx answer carries, from the shapes the hall
 * and a FastAPI-shaped peer send. The body is read under a byte
 * ceiling, and the reason is control-free, single-lined, and
 * capped before it reaches a terminal. */
async function failureReason(response: Response): Promise<string> {
  let body: string;
  try {
    body = await readCapped(response, BODY_CAP);
  } catch {
    return ""; // the read raced the abort; the status is the answer
  }
  let reason = "";
  try {
    const parsed = JSON.parse(body) as {
      detail?: unknown;
      error?: { message?: unknown };
    };
    const detail = parsed.detail ?? parsed.error?.message;
    reason = typeof detail === "string" ? detail : "";
  } catch {
    reason = body; // truncated or malformed JSON: the raw prefix
  }
  return stripControl(reason).replace(/\s+/g, " ").trim().slice(0, REASON_CAP);
}

/** The hall's served set, or null when the fetch failed: one
 * attempt, the caller's signal honored, no retry — the picker
 * re-reads on the next open, and a dead hall is a dead hall for
 * this refresh. */
async function fetchServedSet(
  baseUrl: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<GuildModelWire[] | null> {
  try {
    const response = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!response.ok) {
      const why = await failureReason(response);
      console.error(
        `inferguild: GET ${baseUrl}/models failed: ` +
          `${response.status} ${stripControl(response.statusText)}` +
          (why ? ` — ${why}` : ""),
      );
      return null;
    }
    const payload = (await response.json()) as { data?: GuildModelWire[] };
    // A non-array data field is a malformed answer, not a
    // served set: read it as empty rather than let the map
    // step throw on it.
    return Array.isArray(payload.data) ? payload.data : [];
  } catch (err) {
    if (signal.aborted) return null; // a cancel is not a failure
    console.error("inferguild: GET /v1/models failed:", err);
    return null;
  }
}

/** The declared context window as the label's suffix: a window
 * that divides by 1024 reads as K (262144 → 256K, 16384 → 16K);
 * anything else stays raw. Display only — the definition's
 * contextWindow carries the number pi computes on. */
function formatContextWindow(window: number): string {
  return window % 1024 === 0 ? `${window / 1024}K` : String(window);
}

/** The hall's label with the declared context window appended
 * ("· 256K", #209). The picker renders the label and no other
 * field of the definition, so the window has to ride the label
 * to be visible at all. The suffix follows the label's live
 * state, never the other way round: the hall's label contract is
 * live state, and the window rides at its end. Only a declared
 * window gets a suffix — a hall that publishes no x-guild-context
 * leaves the fallback in contextWindow, and the fallback is one
 * guess for every entry at once; a guess does not go on the
 * label. The guard reads the same predicate as the definition's
 * window (`declared > 0`), so the suffix and the number pi
 * computes on can never disagree. A hall that sends no label at
 * all gets the suffix alone; a blank label gets the same — the
 * suffix alone, never a doubled separator in the picker. */
function labelWithWindow(
  label: string | undefined,
  declared: number,
): string | undefined {
  // A non-string label is wire garbage, not a label: it takes
  // the no-label path (suffix alone, or nothing) instead of
  // crashing stripControl's .replace and rejecting the whole
  // refresh — one bad row must not sink the served set, and
  // the served set is the callable truth: a display field's
  // garbage must not remove a routable model.
  const base = typeof label === "string" ? stripControl(label) : undefined;
  if (!(declared > 0)) return base;
  const trimmed = base?.trim() ?? "";
  if (trimmed === "") return formatContextWindow(declared);
  return `${trimmed} · ${formatContextWindow(declared)}`;
}

/** One wire number, sanitized: zero names none (the wire
 * contract), the same as absent. A string or a non-finite number
 * is wire garbage, not a value — JSON.parse admits 1e999 as
 * Infinity, and a non-number would be a type lie downstream. */
function wireNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** One wire entry to one pi model definition. Cost is zero: pi's
 * footer hard-codes the `$` glyph and has no currency field, so a
 * groat rate would render as dollars (#223). The ledger's number
 * stays on the guild side. */
function toModelConfig(entry: GuildModelWire): GuildModelConfig {
  // One sanitized read per wire field feeds both the definition
  // and (for the window) the label suffix, so they can never
  // disagree (#209 review).
  const declaredContext = wireNumber(entry["x-guild-context"]);
  const contextWindow =
    declaredContext > 0 ? declaredContext : FALLBACK_CONTEXT_WINDOW;
  const declaredMax = wireNumber(entry["x-guild-max-output-tokens"]);
  const maxTokens = Math.min(
    declaredMax > 0 ? declaredMax : FALLBACK_MAX_TOKENS,
    contextWindow,
  );
  return {
    id: entry.id,
    name: entry.id,
    input: ["text"],
    // No rate: pi renders the footer's cost tab only for a
    // nonzero total (#223). A supplied rate would be a groat
    // figure behind pi's hard-coded `$`.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: entry["x-guild-reasoning"] === true,
    contextWindow,
    // The catalog's cap (#236), never a guess — and never above
    // the window: the reply fits beside the prompt, inside it.
    maxTokens,
    // The engine's own word for the max-tokens field (#213):
    // pi's compat detection defaults a base URL it does not
    // recognize to the max_completion_tokens alias, and the hall
    // reads max_tokens. Declared per model, pi sends the field
    // the engine wants — no alias translation, no dependence on
    // hall-side normalization or on the hall's version.
    compat: { maxTokensField: "max_tokens" },
    rank: entry.rank === undefined ? undefined : Math.min(entry.rank, RANK_SEARCH_CAP),
    label: labelWithWindow(entry.label, declaredContext),
  };
}

/** The fetched definitions as full model objects for the store —
 * the shape pi persists and restores. */
function toStoredModels(
  configs: GuildModelConfig[],
  baseUrl: string,
): StoredModel[] {
  return configs.map((c) => ({
    ...c,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
  }));
}

/** The hall's base URL as an OpenAI-shaped endpoint: a ws://
 * value (the daemon's node-dial form) rewritten to http(s), a
 * trailing /node (the daemon's WS mount) stripped, trailing
 * slashes gone, /v1 present exactly once. */
function openaiBaseUrl(hall: string): string {
  const schemeFixed = hall.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");
  const trimmed = schemeFixed.replace(/\/+$/, "").replace(/\/node$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** The consumer's `inferguild` block from pi's global settings.json,
 * or null when there is no readable one. pi writes this file and
 * keeps unknown top-level keys across its own rewrites, so a block
 * placed here survives. Read through getAgentDir() so a relocated
 * agent directory (PI_CODING_AGENT_DIR) is honored, not just the
 * default ~/.pi/agent. */
function readSettingsBlock(): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
    const block = (parsed as Record<string, unknown> | null)?.[PROVIDER_ID];
    return block !== null && typeof block === "object" && !Array.isArray(block)
      ? (block as Record<string, unknown>)
      : null;
  } catch {
    return null; // no settings file, or one that will not parse
  }
}

/** The API key at `path`, trimmed. Null when the file does
 * not read. The path is configuration and may be logged; the
 * contents are the secret and are never logged. */
function readApiKeyFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/** The resolved guild configuration, or null when the extension
 * should stay dormant. The settings block wins per field; the
 * GUILD_HALL / GUILD_TOKEN environment variables are the fallback
 * that keeps pre-settings setups working. */
function resolveConfig(): { hall: string; apiKey: string } | null {
  const block = readSettingsBlock();

  // The old key name (#230): refuse by name instead of reading it.
  // A block carrying `tokenFile` is a clean break, not a fallback.
  if (block && "tokenFile" in block) {
    console.error(
      "inferguild: tokenFile is gone; use apiKeyFile, the path to a " +
        "file whose contents are an API key; provider not registered",
    );
    return null;
  }

  const settingsHall = typeof block?.hall === "string" ? block.hall.trim() : "";
  const hall = settingsHall || (process.env.GUILD_HALL?.trim() ?? "");

  const apiKeyFile = typeof block?.apiKeyFile === "string" ? block.apiKeyFile.trim() : "";
  let apiKey: string;
  if (apiKeyFile) {
    const fromFile = readApiKeyFile(apiKeyFile);
    if (fromFile === null) {
      console.error(
        `inferguild: apiKeyFile ${stripControl(apiKeyFile)} did not read; provider not registered`,
      );
      return null;
    }
    if (fromFile === "") {
      console.error(
        `inferguild: apiKeyFile ${stripControl(apiKeyFile)} is empty; provider not registered`,
      );
      return null;
    }
    apiKey = fromFile;
  } else {
    apiKey = process.env.GUILD_TOKEN?.trim() ?? "";
  }

  if (!hall || !apiKey) return null;
  return { hall, apiKey };
}

export default function (pi: ExtensionAPI) {
  const config = resolveConfig();
  if (!config) {
    return; // no guild configured — stay silent
  }
  const { hall, apiKey } = config;
  const baseUrl = openaiBaseUrl(hall);

  pi.registerProvider(PROVIDER_ID, {
    name: PROVIDER_NAME,
    baseUrl,
    api: "openai-completions",
    apiKey,
    refreshModels: async (context) => {
      // The last-known catalog, restored: pi's store hands back
      // full model objects; keep this provider's chat ones.
      const restore = (): GuildModelConfig[] => {
        const stored = context.stored;
        if (!stored) return [];
        const configs: GuildModelConfig[] = [];
        for (const model of stored.models) {
          if (model.provider !== PROVIDER_ID) continue;
          if (!("reasoning" in model)) continue; // not a chat model
          configs.push({
            id: model.id,
            name: model.name,
            input: model.input,
            // A snapshot persisted before #223 carries the old
            // face-value groat cost. Zero it on restore, so an
            // offline start cannot re-label groats as dollars.
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: model.reasoning,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            // Compat describes the engine, not the snapshot: a
            // snapshot persisted before #213 carries no compat,
            // and the restored model must still declare the
            // field the engine reads.
            compat: { maxTokensField: "max_tokens" },
            rank: model.rank,
            label: model.label,
          });
        }
        return configs;
      };

      // Offline init or a canceled refresh: restore, fetch
      // nothing.
      if (!context.allowNetwork || context.signal.aborted) {
        return restore();
      }
      const served = await fetchServedSet(baseUrl, apiKey, context.signal);
      if (served === null) {
        // The hall did not answer: the last-known catalog stands,
        // and the persisted snapshot is left untouched for the
        // next offline start.
        return restore();
      }
      // A malformed entry is dropped, not fatal: one bad row
      // must not sink the whole served set.
      const usable = served.filter(
        (e) =>
          e !== null && typeof e === "object" && typeof e.id === "string" && e.id !== "",
      );
      const configs = usable.map(toModelConfig);
      if (configs.length > 0) {
        // Persist for the next offline start. An empty served
        // set is a transient state — no hot nodes — and does
        // not overwrite the snapshot. The publish writes the
        // snapshot only; the model list travels on the return
        // path, where pi generation-checks it itself — so a
        // refused write (the store moved under the refresh)
        // costs the snapshot, not the fetch.
        await context.publish({
          persist: {
            models: toStoredModels(configs, baseUrl),
            checkedAt: Date.now(),
          },
        });
      }
      return configs;
    },
  });
}
