import { readFileSync } from "node:fs";
import { MockLanguageModelV4 } from "ai/test";
import type { gmail_v1 } from "googleapis";

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

export function gmailMessage(opts: {
  body: string;
  html?: string;
  headers?: Record<string, string | string[]>;
}): gmail_v1.Schema$Message {
  const headers = Object.entries({
    From: "Co Founder <cofounder@excellentpublicity.com>",
    To: "leads@excellentpublicity.com",
    Subject: "Fwd: Radio campaign for Diwali",
    Date: "Mon, 26 Oct 2026 11:30:00 +0530",
    "Message-ID": "<abc123@mail.gmail.com>",
    ...opts.headers,
  }).flatMap(([name, v]) => (Array.isArray(v) ? v : [v]).map((value) => ({ name, value })));

  const parts: gmail_v1.Schema$MessagePart[] = [
    { mimeType: "text/plain", headers: [{ name: "Content-Type", value: 'text/plain; charset="UTF-8"' }], body: { data: b64(opts.body) } },
  ];
  if (opts.html) parts.push({ mimeType: "text/html", body: { data: b64(opts.html) } });

  return {
    id: "msg1",
    threadId: "thr1",
    labelIds: ["INBOX"],
    payload: { mimeType: "multipart/alternative", headers, parts },
  };
}

export type AiCall = { modelId: string; prompt: string };

// Routes every AI SDK call by model id to `reply`; a thrown error acts like a failing gateway.
export function mockAi(reply: (call: AiCall, index: number) => string): AiCall[] {
  const calls: AiCall[] = [];
  const languageModel = (modelId: string) =>
    new MockLanguageModelV4({
      modelId,
      doGenerate: async (options) => {
        const call = { modelId, prompt: JSON.stringify(options.prompt) };
        calls.push(call);
        return {
          content: [{ type: "text", text: reply(call, calls.length - 1) }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 50, text: 50, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });
  globalThis.AI_SDK_DEFAULT_PROVIDER = { specificationVersion: "v4", languageModel } as unknown as typeof globalThis.AI_SDK_DEFAULT_PROVIDER;
  return calls;
}

export function unmockAi(): void {
  globalThis.AI_SDK_DEFAULT_PROVIDER = undefined;
}
