import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChannel, toReference, type Channel, type Reference } from "../src/crm.js";
import { applyChannel, refitToReference, SOURCE } from "../src/extract.js";
import { parseMessage } from "../src/mail.js";
import { gmailMessage, mockAi, unmockAi } from "./helpers.js";

const rule = (over: Partial<Omit<Channel, "match">> & { match?: Partial<Channel["match"]> } = {}): Channel => ({
  name: "Portal",
  priority: 1,
  source: "Inbound · Portal",
  services: [],
  salesPersonEmails: [],
  ...over,
  match: { fromEmail: null, fromDomain: null, subjectContains: null, ...over.match },
});

const insight = rule({
  name: "Insight Pages",
  priority: 1,
  source: "Inbound · Insight Pages",
  salesPersonEmails: ["priya@excellentpublicity.com"],
  match: { fromDomain: "excellentpublicity.com", subjectContains: ["unlocked the", "brand report"] },
});
const portal = rule({ name: "Portal", priority: 2, services: ["Hoardings"], match: { fromEmail: "noreply@portal.example.com" } });

const env = {
  INTAKE_MAILBOX: "crm@excellentpublicity.co", GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "a", GMAIL_REFRESH_TOKEN: "a",
  GMAIL_PUBSUB_TOPIC: "projects/p/topics/t", PUBSUB_AUDIENCE: "https://x.com/gmail/push",
  PUBSUB_SERVICE_ACCOUNT: "sa@p.iam.gserviceaccount.com", CRM_URL: "https://crm.test", LEAD_IMPORT_API_KEY: "k",
  ALLOWED_SENDERS: "cofounder@excellentpublicity.com", LEAD_GENERATOR_EMAIL: "lg@excellentpublicity.com",
  ALERT_EMAIL: "al@x.com", OPENAI_API_KEY: "sk-test", DEBUG_DUMP: "false",
};
const DMARC_PASS = "mx.google.com; dmarc=pass (p=NONE) header.from=portal.example.com";

describe("findChannel", () => {
  const channels = [insight, portal];

  it("matches sender domain plus every subject phrase, ignoring case", () => {
    expect(findChannel("Someone@ExcellentPublicity.com", "Fwd: hello@buzzcrewz.com Unlocked The Flipkart brand REPORT", channels)?.name).toBe("Insight Pages");
  });

  it("does not match when only some phrases are in the subject", () => {
    expect(findChannel("someone@excellentpublicity.com", "Fwd: hello@buzzcrewz.com unlocked the door", channels)).toBeUndefined();
  });

  it("matches an exact sender email and skips null conditions", () => {
    expect(findChannel("noreply@portal.example.com", "New enquiry", channels)?.name).toBe("Portal");
    expect(findChannel("other@portal.example.com", "New enquiry", channels)).toBeUndefined();
  });

  it("takes the first matching rule in priority order", () => {
    const broad = rule({ name: "Broad", priority: 2, match: { fromDomain: "excellentpublicity.com" } });
    const ref = toReference({ data: { channels: [broad, insight] } });
    expect(findChannel("a@excellentpublicity.com", "x unlocked the y brand report", ref.channels)?.name).toBe("Insight Pages");
    expect(findChannel("a@excellentpublicity.com", "Fwd: hello", ref.channels)?.name).toBe("Broad");
  });

  it("never matches a rule without a sender condition", () => {
    const subjectOnly = rule({ match: { subjectContains: ["enquiry"] } });
    expect(findChannel("a@b.com", "New enquiry", [subjectOnly])).toBeUndefined();
    expect(toReference({ data: { channels: [subjectOnly] } }).channels).toEqual([]);
  });
});

describe("applyChannel", () => {
  const base = { companyName: "Acme", email: "neha@acme.in", source: SOURCE, salesPersonEmails: ["ravi@excellentpublicity.com"] };

  it("uses the default source and no channel when no rule matched", () => {
    expect(SOURCE).toBe("Inbound · Email marketing");
    expect(applyChannel({ ...base, channel: "Old" }, undefined)).toEqual({ ...base, source: SOURCE });
  });

  it("sets the rule's source and name, keeping the AI's services when the rule has none", () => {
    expect(applyChannel({ ...base, services: ["Meta Ads"] }, insight)).toMatchObject({ source: "Inbound · Insight Pages", channel: "Insight Pages", services: ["Meta Ads"] });
  });

  it("uses exactly the rule's services and notes the AI's other picks", () => {
    const out = applyChannel({ ...base, services: ["hoardings", "Radio"], notes: "Client: wants Pune" }, portal);
    expect(out.services).toEqual(["Hoardings"]);
    expect(out.notes).toBe("Client: wants Pune\nAlso interested in: Radio.");
  });
});

describe("refitToReference", () => {
  const reference: Reference = {
    users: [{ name: "Ravi", email: "ravi@excellentpublicity.com" }],
    services: ["Hoardings"],
    sources: [],
    channels: [],
  };
  const payload = { companyName: "Acme", email: "neha@acme.in", source: "Inbound · Portal", channel: "Portal", services: ["Gone"], salesPersonEmails: ["ravi@excellentpublicity.com"] };

  it("drops a channel that no longer matches and services no longer in the catalog", () => {
    expect(refitToReference(payload, undefined, [], reference, false)).toEqual({ companyName: "Acme", email: "neha@acme.in", source: SOURCE, salesPersonEmails: ["ravi@excellentpublicity.com"] });
  });

  it("gives up when no known salesperson is left", () => {
    expect(refitToReference({ ...payload, salesPersonEmails: ["gone@excellentpublicity.com"] }, undefined, [], reference, true)).toBeUndefined();
  });
});

describe("senderCheck with channel rules", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  const fromPortal = (headers: Record<string, string> = {}) =>
    parseMessage(gmailMessage({ body: "x", headers: { From: "Portal <noreply@portal.example.com>", Subject: "New enquiry", ...headers } }));

  it("accepts a rule sender that passes authentication", async () => {
    const { senderCheck } = await import("../src/process.js");
    expect(senderCheck(fromPortal({ "Authentication-Results": DMARC_PASS }), [portal])).toBeUndefined();
  });

  it("ignores a rule sender without authentication, and any sender without a rule", async () => {
    const { senderCheck } = await import("../src/process.js");
    expect(senderCheck(fromPortal(), [portal])).toBe("sender failed DMARC/SPF+DKIM");
    expect(senderCheck(fromPortal({ "Authentication-Results": DMARC_PASS }), [])).toBe("sender not on the allowlist");
  });
});

describe("draftLead with channel rules", () => {
  const reference: Reference = {
    users: [
      { name: "Priya Shah", email: "priya@excellentpublicity.com" },
      { name: "Ravi Kumar", email: "ravi@excellentpublicity.com" },
    ],
    services: ["Hoardings", "Meta Ads"],
    sources: ["Inbound · Portal", "Inbound · Insight Pages", SOURCE],
    channels: [insight, portal],
    fetchedAt: Date.now(),
  };
  const lead = (over: Record<string, unknown>) =>
    JSON.stringify({
      companyName: "", email: null, mobile: null, mobileCountryCode: null, contactName: null, designation: null,
      city: null, budget: null, notes: null, services: [], salesPersonEmails: [], ...over,
    });

  beforeEach(() => {
    vi.resetModules();
    reference.fetchedAt = Date.now() + 60_000;
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    unmockAi();
  });

  it("Insight Pages forward: rule salespeople over To:, AI services, client from the subject", async () => {
    mockAi(() => lead({ companyName: "Buzzcrewz", email: "hello@buzzcrewz.com", services: ["Meta Ads"], salesPersonEmails: ["ravi@excellentpublicity.com"] }));
    const { draftLead } = await import("../src/process.js");
    const mail = parseMessage(gmailMessage({
      body: "Someone unlocked a report.",
      headers: { From: "Co Founder <cofounder@excellentpublicity.com>", To: "ravi@excellentpublicity.com", Subject: "Fwd: hello@buzzcrewz.com unlocked the Flipkart Com brand report" },
    }));
    const result = await draftLead(mail, reference);
    expect(result).toMatchObject({
      ok: true,
      payload: {
        email: "hello@buzzcrewz.com", source: "Inbound · Insight Pages", channel: "Insight Pages",
        services: ["Meta Ads"], salesPersonEmails: ["priya@excellentpublicity.com"], externalRef: "msg1",
      },
    });
  });

  it("Portal mail: exactly the rule's services, salespeople from To:", async () => {
    mockAi(() => lead({ companyName: "Acme Foods", email: "neha@acmefoods.in", services: ["Hoardings", "Meta Ads"] }));
    const { draftLead } = await import("../src/process.js");
    const mail = parseMessage(gmailMessage({
      body: "Name: Neha\nEmail: neha@acmefoods.in\nWants hoardings and Meta ads.",
      headers: { From: "Portal <noreply@portal.example.com>", To: "crm@excellentpublicity.co, ravi@excellentpublicity.com", Subject: "New enquiry" },
    }));
    const result = await draftLead(mail, reference);
    expect(result).toMatchObject({ ok: true, payload: { source: "Inbound · Portal", channel: "Portal", services: ["Hoardings"], salesPersonEmails: ["ravi@excellentpublicity.com"] } });
    expect(result.ok && result.payload.notes).toContain("Also interested in: Meta Ads.");
  });

  it("no rule matched and a personal address without a company → Email marketing, Not given", async () => {
    mockAi(() => lead({ email: "anita123@gmail.com" }));
    const { draftLead } = await import("../src/process.js");
    const mail = parseMessage(gmailMessage({
      body: "Hi, I want a hoarding. anita123@gmail.com",
      headers: { From: "Co Founder <cofounder@excellentpublicity.com>", To: "ravi@excellentpublicity.com", Subject: "Fwd: hoarding" },
    }));
    const result = await draftLead(mail, reference);
    expect(result).toMatchObject({ ok: true, payload: { companyName: "Not given", source: SOURCE, salesPersonEmails: ["ravi@excellentpublicity.com"] } });
    expect(result.ok && result.payload.channel).toBeUndefined();
  });
});

describe("createLead responses", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const payload = { companyName: "Acme", email: "a@acme.in", source: SOURCE, salesPersonEmails: [], externalRef: "m1" };

  it("treats 200 existing as created", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { leadId: 7, client: "linked", salesPersons: [], existing: true } }, { status: 200 })));
    const { createLead } = await import("../src/crm.js");
    expect(await createLead(payload)).toMatchObject({ kind: "created", leadId: 7, existing: true });
  });

  it("returns the CRM's code on a 400", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Unknown service: Hordings.", code: "UNKNOWN_SERVICE" }, { status: 400 })));
    const { createLead } = await import("../src/crm.js");
    expect(await createLead(payload)).toEqual({ kind: "rejected", status: 400, code: "UNKNOWN_SERVICE", error: "Unknown service: Hordings." });
  });
});
