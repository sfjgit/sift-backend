// File: mailClaude.ts
// Path: src/services/ai/mailClaude.ts
//
// The Claude call behind every personalised mail (CSR: personalMail.service, KaaS: kaas/write): the models and their
// prices, one request with retries, and what it cost. Ported from CASPA view_spoc_csr_dashboard.php L5650-5680 and
// L6527-6619. The key is the person's own: it goes to the SDK and nowhere else - never logged, stored or put in a message.

import Anthropic from "@anthropic-ai/sdk";

/** models the page may pick: label, USD per 1M tokens (input, output, cache read, cache write), fallback model */
export const PTPL_MODELS: Record<
  string,
  { label: string; inPer1M: number; outPer1M: number; cacheReadPer1M: number; cacheWritePer1M: number; fallback: string }
> = {
  "claude-haiku-5-5": {
    label: "Claude Haiku 5.5 - cheapest, fast (default)",
    inPer1M: 0.1,
    outPer1M: 0.5,
    cacheReadPer1M: 0.01,
    cacheWritePer1M: 0.125,
    fallback: "claude-sonnet-5-5",
  },
  "claude-sonnet-5-5": {
    label: "Claude Sonnet 5.5 - better writing, about 20x Haiku",
    inPer1M: 2.0,
    outPer1M: 10.0,
    cacheReadPer1M: 0.2,
    cacheWritePer1M: 2.5,
    fallback: "claude-haiku-5-5",
  },
  "claude-opus-5-5": {
    label: "Claude Opus 5.5 - best quality, most expensive",
    inPer1M: 4.0,
    outPer1M: 20.0,
    cacheReadPer1M: 0.2,
    cacheWritePer1M: 5.0,
    fallback: "claude-sonnet-5-5",
  },
};
/** B2I_PTPL_MODEL — the default on the page (user 3 Nov 2026) */
export const PTPL_DEFAULT_MODEL = "claude-haiku-5-5";

/** CASPA B2iPtplError. key_refused = CASPA code 401: stops at once (no fallback model, no second attempt) */
export class PersonalMailError extends Error {
  constructor(
    message: string,
    readonly code: "bad_model" | "no_key" | "key_refused" | "api" = "api",
    /** the HTTP status Claude answered with; 0 = never reached */
    readonly status?: number,
  ) {
    super(message);
    this.name = "PersonalMailError";
  }
}

type Usage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
/** b2ispoc_ptplCost: USD from usage at the model's prices (a model not in the list is priced as Opus) */
const costOf = (model: string, u: Usage) => {
  let p: [number, number, number, number] = [4.0, 20.0, 0.2, 5.0];
  for (const [id, m] of Object.entries(PTPL_MODELS))
    if (model === id || model.startsWith(`${id}-`)) p = [m.inPer1M, m.outPer1M, m.cacheReadPer1M, m.cacheWritePer1M];
  return (
    ((u.input_tokens ?? 0) * p[0] +
      (u.output_tokens ?? 0) * p[1] +
      (u.cache_read_input_tokens ?? 0) * p[2] +
      (u.cache_creation_input_tokens ?? 0) * p[3]) /
    1e6
  );
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** server-side refusal fallback: Opus / Sonnet 5.5 only, not Haiku */
const SERVER_FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
/** CASPA's static $serverFallback: once the API says it does not take `fallbacks`, stop sending it */
let serverFallback = true;

export type Cost = { usd: number };

export const mailClient = (apiKey: string) => new Anthropic({ apiKey, timeout: 280_000, maxRetries: 0 });

export type Ask = {
  model: string;
  system: string;
  schema: Record<string, unknown>;
  userText: string;
  maxTokens: number;
  /** Haiku only: write without thinking first (it used up the reply's room) */
  noThinking?: boolean;
};
export type Reply = { text: string; stop: string; model: string; usd: number };

/** a JSON object / list, else null */
export const parseReply = (text: string): unknown => {
  try {
    const d: unknown = JSON.parse(text);
    return d && typeof d === "object" ? d : null;
  } catch {
    return null;
  }
};

/** one Messages API request: cached system prompt, structured output at medium effort, server-side refusal fallback for
 *  Opus / Sonnet. Retries 429 / 408 / 409 / 5xx / network (4 tries, 2-4-8 s or retry-after); 401 / 403 = key refused.
 *  How the reply ended (cut off, declined) is the caller's to judge - it was paid for either way. */
export const askClaude = async (client: Anthropic, ask: Ask): Promise<Reply> => {
  const { model } = ask;
  for (let attempt = 0; attempt < 4; attempt++) {
    const withFallback = serverFallback && SERVER_FALLBACK_MODELS.has(model);
    const params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: ask.maxTokens,
      system: [{ type: "text", text: ask.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: ask.userText }] }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: ask.schema } },
      ...(ask.noThinking && model === "claude-haiku-5-5" ? { thinking: { type: "disabled" as const } } : {}),
      ...(withFallback ? { fallbacks: "default" as const, betas: ["server-side-fallback-2026-07-01"] } : {}),
    };
    let resp: Anthropic.Beta.Messages.BetaMessage;
    try {
      resp = await client.beta.messages.create(params);
    } catch (e) {
      if (!(e instanceof Anthropic.APIError)) throw new PersonalMailError(`network error: ${(e as Error)?.message ?? "unknown"}`, "api", 0);
      const code = e.status ?? 0;
      const msg = e.apiMessage ?? "";
      if (code === 400 && withFallback && /fallback/i.test(msg)) {
        serverFallback = false;
        attempt--;
        continue;
      }
      if (code === 401 || code === 403) throw new PersonalMailError("Claude refused the key - check your Claude key", "key_refused", code);
      const network = e instanceof Anthropic.APIConnectionError;
      if (network || code === 429 || code === 408 || code === 409 || code >= 500) {
        if (attempt === 3)
          throw new PersonalMailError(network ? `network error: ${e.message}` : `HTTP ${code}${msg !== "" ? `: ${msg}` : ""}`, "api", code);
        let wait = Math.min(20, 2 * 2 ** attempt);
        const ra = /^\s*(\d+)/.exec(e.headers?.get("retry-after") ?? "");
        if (ra) wait = Math.min(30, Math.max(1, parseInt(ra[1] ?? "1", 10)));
        await sleep(wait * 1000);
        continue;
      }
      throw new PersonalMailError(`HTTP ${code}${msg !== "" ? `: ${msg}` : ""}`, "api", code);
    }
    const used = resp.model || model;
    return {
      text: resp.content.find((b) => b.type === "text")?.text ?? "",
      stop: resp.stop_reason ?? "",
      model: used,
      usd: costOf(used, resp.usage as Usage),
    };
  }
  throw new PersonalMailError("no reply");
};
