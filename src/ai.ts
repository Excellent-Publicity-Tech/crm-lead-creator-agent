import OpenAI, { APIConnectionError, APIError } from "openai";
import type { Response } from "openai/resources/responses/responses";
import { z } from "zod";
import { getEnv } from "./env.js";
import { log } from "./log.js";

// Every model failed, or the key or credit is unusable: the mail is left for the next sweep.
export class AiUnavailableError extends Error {}

export type Usage = { input?: number; output?: number; cached?: number };

// text is the model's raw reply, so callers can repair output that failed the schema.
export type Answer = { text: string; finishReason: string | undefined; model: string; usage: Usage };

// image_url is a data URL ("data:image/png;base64,…").
export type ContentPart = { type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail: "low" | "high" | "auto" };

export type ChatMessage = { role: "user" | "assistant"; content: string | ContentPart[] };

export type ChatRequest = {
  system: string;
  messages: ChatMessage[];
  schema: z.ZodType;
  // Name of the JSON schema in the request; defaults to "lead".
  schemaName?: string;
  // Defaults to AI_MODEL with AI_FALLBACK_MODELS behind it.
  model?: string;
  messageId: string;
};

// Same key on every call, so OpenAI routes our requests to the same prompt cache.
const PROMPT_CACHE_KEY = "ep-lead-intake";

let client: OpenAI | undefined;

function openai(): OpenAI {
  client ??= new OpenAI({ apiKey: getEnv().OPENAI_API_KEY, maxRetries: 1, timeout: 120_000 });
  return client;
}

// One structured-output call to OpenAI; tries AI_FALLBACK_MODELS in order when the main model fails.
export async function chat(req: ChatRequest): Promise<Answer> {
  const env = getEnv();
  const models = req.model ? [req.model] : [env.AI_MODEL, ...env.AI_FALLBACK_MODELS];
  const schema: Record<string, unknown> = z.toJSONSchema(req.schema);
  delete schema.$schema;
  let lastError = "";
  for (const model of models) {
    try {
      const response = await openai().responses.create({
        model,
        instructions: req.system,
        input: req.messages,
        text: { format: { type: "json_schema", name: req.schemaName ?? "lead", strict: true, schema } },
        max_output_tokens: env.AI_MAX_OUTPUT_TOKENS,
        ...(isReasoningModel(model) ? { reasoning: { effort: env.AI_REASONING } } : {}),
        store: false,
        prompt_cache_key: PROMPT_CACHE_KEY,
      });
      const answer = toAnswer(response, model);
      log.info({ messageId: req.messageId, model: answer.model, tokens: answer.usage }, "AI answered");
      return answer;
    } catch (err) {
      if (!(err instanceof APIError)) throw err;
      lastError = `${model}: ${err.message}`;
      if (isFatal(err)) throw new AiUnavailableError(`OpenAI refused the request (${lastError})`);
      log.warn({ messageId: req.messageId, model, status: err.status, code: err.code, error: err.message }, "AI model failed, trying the next one");
    }
  }
  throw new AiUnavailableError(`Every AI model failed (${models.join(", ")}); last: ${lastError}`);
}

// Bad key or exhausted credit: no other model on the same key can succeed.
function isFatal(err: APIError): boolean {
  if (err instanceof APIConnectionError) return false;
  return err.status === 401 || err.status === 403 || err.code === "insufficient_quota";
}

const isReasoningModel = (model: string) => /^(gpt-5|o\d)/.test(model);

function toAnswer(response: Response, model: string): Answer {
  const refused = response.output.some((item) => item.type === "message" && item.content.some((c) => c.type === "refusal"));
  const reason = response.status === "incomplete" ? response.incomplete_details?.reason : undefined;
  const finishReason =
    reason === "max_output_tokens" ? "length" : reason === "content_filter" || refused ? "content-filter" : "stop";
  return {
    text: response.output_text ?? "",
    finishReason,
    model: response.model ?? model,
    usage: {
      input: response.usage?.input_tokens,
      output: response.usage?.output_tokens,
      cached: response.usage?.input_tokens_details?.cached_tokens ?? 0,
    },
  };
}
