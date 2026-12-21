import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reference } from "../src/crm.js";
import { parseMessage } from "../src/mail.js";
import { fixture, gmailMessage, mockAi, unmockAi } from "./helpers.js";

const reference: Reference = {
  users: [{ name: "Priya Shah", email: "priya@excellentpublicity.com" }],
  services: ["Radio"],
  sources: [],
  channels: [],
  fetchedAt: Date.now(),
};

const lead = (over: Record<string, unknown> = {}) => ({
  companyName: "Sunrise Foods Pvt Ltd", email: null, mobile: "9876543210", mobileCountryCode: "+91",
  contactName: null, designation: null, city: null, budget: null, notes: null, services: [],
  salesPersonEmails: ["priya@excellentpublicity.com"], ...over,
});
const answer = (over: Record<string, unknown> = {}) => JSON.stringify(lead(over));

describe("AI extraction through OpenAI", () => {
  beforeEach(() => {
    vi.resetModules();
    // Stamped ahead, so draftLead never re-fetches it from the CRM however slow the imports are.
    reference.fetchedAt = Date.now() + 60_000;
    for (const [k, v] of Object.entries({
      INTAKE_MAILBOX: "leads@x.com", GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "a", GMAIL_REFRESH_TOKEN: "a",
      GMAIL_PUBSUB_TOPIC: "projects/p/topics/t", PUBSUB_AUDIENCE: "https://x.com/gmail/push",
      PUBSUB_SERVICE_ACCOUNT: "sa@p.iam.gserviceaccount.com", CRM_URL: "https://crm.test", LEAD_IMPORT_API_KEY: "k",
      ALLOWED_SENDERS: "cofounder@excellentpublicity.com", LEAD_GENERATOR_EMAIL: "lg@excellentpublicity.com",
      ALERT_EMAIL: "al@x.com", OPENAI_API_KEY: "sk-test", AI_MODEL: "main", AI_FALLBACK_MODELS: "backup", AI_REPAIR_MODEL: "fixer",
      DEBUG_DUMP: "false",
    })) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    unmockAi();
  });

  const mail = () => parseMessage(gmailMessage({ body: fixture("forwarded-inquiry.txt") }));

  it("creates a lead from one call to the main model", async () => {
    const calls = mockAi(() => answer());
    const { draftLead } = await import("../src/process.js");
    expect(await draftLead(mail(), reference)).toMatchObject({ ok: true, payload: { companyName: "Sunrise Foods Pvt Ltd" } });
    expect(calls.map((c) => c.modelId)).toEqual(["main"]);
  });

  it("repairs broken output with the repair model, sending it only the broken JSON", async () => {
    const calls = mockAi((call) => (call.modelId === "main" ? '{"companyName":' : answer()));
    const { draftLead } = await import("../src/process.js");
    expect(await draftLead(mail(), reference)).toMatchObject({ ok: true });
    expect(calls.map((c) => c.modelId)).toEqual(["main", "fixer"]);
    expect(calls[1]?.prompt).not.toContain("Sunrise Foods Pvt Ltd");
  });

  it("sends a failed code check back to the model once", async () => {
    const calls = mockAi((_call, i) => answer(i === 0 ? { salesPersonEmails: ["ghost@excellentpublicity.com"] } : {}));
    const { draftLead } = await import("../src/process.js");
    expect(await draftLead(mail(), reference)).toMatchObject({ ok: true, payload: { salesPersonEmails: ["priya@excellentpublicity.com"] } });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toContain("Unknown salesperson: ghost@excellentpublicity.com");
  });

  it("always creates, even when a model still answers in the old review shape", async () => {
    const old = { decision: "review", reviewCode: "not_a_lead", reason: "Client declined", lead: lead({ notes: "Client: no budget now, OOH next year." }) };
    mockAi(() => JSON.stringify(old));
    const { draftLead } = await import("../src/process.js");
    const result = await draftLead(mail(), reference);
    expect(result).toMatchObject({ ok: true, payload: { notes: expect.stringContaining("Client: no budget now") } });
    expect(result.ok && result.payload.notes).not.toMatch(/Source:|Not used:/);
  });

  it("follows reviewer instructions and keeps the salesperson they name", async () => {
    const calls = mockAi(() => answer());
    const { draftLead } = await import("../src/process.js");
    const original = parseMessage(gmailMessage({ body: fixture("forwarded-inquiry.txt"), headers: { To: "leads@x.com" } }));
    const result = await draftLead(original, reference, "Make the lead anyway, assign to Priya");
    expect(result).toMatchObject({ ok: true, payload: { salesPersonEmails: ["priya@excellentpublicity.com"] } });
    expect(calls[0]?.prompt).toContain("<reviewer_instructions>");
  });

  it("sends the strict lead schema with store off", async () => {
    const calls = mockAi(() => answer());
    const { draftLead } = await import("../src/process.js");
    await draftLead(mail(), reference);
    const body = calls[0]?.body as { store: boolean; text: { format: { strict: boolean; schema: { required: string[]; $schema?: string } } } };
    expect(body.store).toBe(false);
    expect(body.text.format.strict).toBe(true);
    expect(body.text.format.schema.$schema).toBeUndefined();
    expect(body.text.format.schema.required).toEqual(Object.keys(lead()));
  });

  it("falls back to the next model on a rate limit", async () => {
    const calls = mockAi((call) => (call.modelId === "main" ? { status: 429, code: "rate_limit_exceeded" } : answer()));
    const { draftLead } = await import("../src/process.js");
    expect(await draftLead(mail(), reference)).toMatchObject({ ok: true });
    expect(calls.at(-1)?.modelId).toBe("backup");
  });

  it("stops at once when the credit is exhausted", async () => {
    const calls = mockAi(() => ({ status: 429, code: "insufficient_quota" }));
    const { draftLead } = await import("../src/process.js");
    const { AiUnavailableError } = await import("../src/ai.js");
    await expect(draftLead(mail(), reference)).rejects.toBeInstanceOf(AiUnavailableError);
    expect(calls.map((c) => c.modelId)).not.toContain("backup");
  });

  it("throws AiUnavailableError when every model fails", async () => {
    mockAi(() => {
      throw new Error("network down");
    });
    const { draftLead } = await import("../src/process.js");
    const { AiUnavailableError } = await import("../src/ai.js");
    await expect(draftLead(mail(), reference)).rejects.toBeInstanceOf(AiUnavailableError);
  });
});

describe("reviewerText", () => {
  it("keeps only the reviewer's new words, not the quoted review mail", async () => {
    const { reviewerText } = await import("../src/process.js");
    const body = [
      "Make the lead anyway. Add in notes: wants OOH in March.",
      "",
      "On Fri, 21 Nov 2026 at 10:00, Leads <leads@excellentpublicity.com> wrote:",
      "> Couldn't create this lead automatically.",
      "> Reason: client declined",
    ].join("\n");
    expect(reviewerText(body, "lg@excellentpublicity.com")).toBe("Make the lead anyway. Add in notes: wants OOH in March.");
  });
});
