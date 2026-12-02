import { generateText, NoObjectGeneratedError, Output, type ModelMessage } from "ai";
import type { z } from "zod";
import { getEnv } from "./env.js";
import { log } from "./log.js";

// The gateway and every fallback model failed: the mail is left for the next sweep.
export class AiUnavailableError extends Error {}

export type Usage = { input?: number; output?: number; cached?: number };

// text is the model's raw reply, so callers can repair output that failed the schema.
export type Answer = { text: string; finishReason: string | undefined; model: string; usage: Usage };

export type ChatRequest = {
  system: string;
  messages: ModelMessage[];
  schema: z.ZodType;
  // Defaults to AI_MODEL with AI_FALLBACK_MODELS behind it.
  model?: string;
  messageId: string;
};

// One structured-output call through the Vercel AI Gateway; the gateway falls back through AI_FALLBACK_MODELS.
export async function chat(req: ChatRequest): Promise<Answer> {
  const env = getEnv();
  const model = req.model ?? env.AI_MODEL;
  const fallbacks = req.model ? [] : env.AI_FALLBACK_MODELS;
  try {
    const result = await generateText({
      model,
      instructions: req.system,
      messages: req.messages,
      output: Output.object({ schema: req.schema }),
      maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
      reasoning: env.AI_REASONING,
      maxRetries: 1,
      timeout: 120_000,
      telemetry: { isEnabled: false },
      providerOptions: { gateway: { models: fallbacks } },
    });
    const answer = toAnswer(result.text, result.finishReason, result.response.modelId ?? model, result.usage);
    log.info({ messageId: req.messageId, model: answer.model, tokens: answer.usage }, "AI answered");
    return answer;
  } catch (err) {
    // Schema or JSON failure: hand the raw text back for repair instead of failing the mail.
    if (NoObjectGeneratedError.isInstance(err)) {
      const answer = toAnswer(err.text ?? "", err.finishReason, err.response?.modelId ?? model, err.usage);
      log.warn({ messageId: req.messageId, model: answer.model, tokens: answer.usage }, "AI answer failed the schema");
      return answer;
    }
    throw new AiUnavailableError(`AI gateway failed (${[model, ...fallbacks].join(", ")}): ${(err as Error).message}`);
  }
}

type SdkUsage = { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number } } | undefined;

function toAnswer(text: string, finishReason: string | undefined, model: string, usage: SdkUsage): Answer {
  return {
    text,
    finishReason,
    model,
    usage: { input: usage?.inputTokens, output: usage?.outputTokens, cached: usage?.inputTokenDetails?.cacheReadTokens ?? 0 },
  };
}
