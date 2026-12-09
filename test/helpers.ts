import { readFileSync } from "node:fs";
import { vi } from "vitest";
import type { gmail_v1 } from "googleapis";

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

export function gmailMessage(opts: {
  body: string;
  html?: string;
  // Inline image parts with a Content-ID, as an HTML mail carries them.
  images?: { cid: string; bytes: Buffer; mimeType?: string; filename?: string }[];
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
  for (const img of opts.images ?? []) {
    parts.push({
      mimeType: img.mimeType ?? "image/png",
      filename: img.filename ?? "image.png",
      headers: [{ name: "Content-ID", value: `<${img.cid}>` }],
      body: { data: img.bytes.toString("base64url"), size: img.bytes.length },
    });
  }

  return {
    id: "msg1",
    threadId: "thr1",
    labelIds: ["INBOX"],
    payload: { mimeType: "multipart/alternative", headers, parts },
  };
}

export type AiCall = { modelId: string; prompt: string; body: Record<string, unknown> };

// An HTTP failure from OpenAI, e.g. { status: 429, code: "rate_limit_exceeded" }.
export type AiFailure = { status: number; code?: string };

// Answers OpenAI Responses API calls by model id; a thrown error acts like a network failure. Other fetches pass through.
export function mockAi(reply: (call: AiCall, index: number) => string | AiFailure): AiCall[] {
  const calls: AiCall[] = [];
  const passThrough = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.openai.com/")) return passThrough(input, init);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const call = { modelId: String(body.model), prompt: JSON.stringify(body.input), body };
    calls.push(call);
    const out = reply(call, calls.length - 1);
    if (typeof out !== "string") {
      const error = { message: `mock ${out.status}`, type: "error", code: out.code ?? null };
      return Response.json({ error }, { status: out.status, headers: { "retry-after-ms": "0" } });
    }
    return Response.json({
      id: `resp_${calls.length}`,
      object: "response",
      model: call.modelId,
      status: "completed",
      output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: out, annotations: [] }] }],
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 0 } },
    });
  });
  return calls;
}

export function unmockAi(): void {
  vi.unstubAllGlobals();
}
