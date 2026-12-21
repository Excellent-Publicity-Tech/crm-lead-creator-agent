import { describe, expect, it } from "vitest";
import { buildUserMessage, coerceExtraction, contactsNote, parseJsonContent, readAnswer, recipientAssignees, SOURCE, systemMessage, systemPrompt, toPayload } from "../src/extract.js";
import { parseMessage } from "../src/mail.js";
import { fixture, gmailMessage } from "./helpers.js";

describe("prompt layout", () => {
  it("puts users and services in the cacheable system message, the mail in the user message", () => {
    const mail = parseMessage(gmailMessage({ body: fixture("no-contact.txt") }));
    const system = systemMessage("Acme Media", { users: [{ name: "Ravi Kumar", email: "ravi@excellentpublicity.com" }], services: ["Hoardings"], sources: [], channels: [] });
    expect(system).toContain("Ravi Kumar <ravi@excellentpublicity.com>");
    expect(system).toContain("- Hoardings");
    const msg = buildUserMessage(mail);
    expect(msg).toContain("Bluefin Logistics");
    expect(msg).not.toContain("<users>");
  });

  it("puts reviewer instructions before the mail", () => {
    const mail = parseMessage(gmailMessage({ body: "Thread" }));
    const msg = buildUserMessage(mail, { assignees: [], instructions: "Make the lead anyway" });
    expect(msg.indexOf("<reviewer_instructions>\nMake the lead anyway")).toBeLessThan(msg.indexOf("<mail>"));
  });
});

describe("toPayload", () => {
  const lead = {
    companyName: " Sunrise Foods ",
    email: "",
    mobile: "9876543210",
    mobileCountryCode: null,
    contactName: null,
    designation: null,
    city: null,
    budget: null,
    notes: "Pitch: Diwali radio\nSource: Email marketing",
    services: [],
    salesPersonEmails: ["Priya@excellentpublicity.com"],
  };

  it("maps the extraction to a clean payload, never with a Source line in notes", () => {
    expect(toPayload(lead)).toEqual({
      companyName: "Sunrise Foods",
      mobile: "9876543210",
      mobileCountryCode: "+91",
      notes: "Pitch: Diwali radio",
      source: SOURCE,
      salesPersonEmails: ["priya@excellentpublicity.com"],
    });
  });
});

describe("contactsNote", () => {
  const hints = {
    stem: "excellentpublicity",
    ourDomains: [],
    ourPeople: [],
    outsideParticipants: [
      { email: "jiga@safeinvest.co.in", name: "Jiga Maniar", mentions: 3, messages: 2 },
      { email: "anu@safeinvest.co.in", name: "Anushree Merchant", mentions: 1, messages: 0 },
    ],
    ourPhones: [],
    phoneLines: ["(M) +919979915070", "(L) +91 261 2975089"],
  };

  it("lists every other client email and phone line, leaving out the primary ones", () => {
    const payload = { companyName: "SAFEinvest", email: "jiga@safeinvest.co.in", mobile: "9979915070", source: SOURCE, salesPersonEmails: [] };
    expect(contactsNote(payload, hints)).toBe("Other contacts: Anushree Merchant <anu@safeinvest.co.in>; (L) +91 261 2975089");
  });

  it("is empty when there is nothing else", () => {
    const only = { ...hints, outsideParticipants: hints.outsideParticipants.slice(0, 1), phoneLines: [] };
    expect(contactsNote({ companyName: "S", email: "jiga@safeinvest.co.in", source: SOURCE, salesPersonEmails: [] }, only)).toBeUndefined();
  });
});

describe("parseJsonContent", () => {
  it("ignores think blocks, fences and surrounding text", () => {
    expect(parseJsonContent('<think>hmm {not this}</think>\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonContent('Here you go: {"a":{"b":2}} done')).toEqual({ a: { b: 2 } });
  });

  it("throws when there is no object", () => {
    expect(() => parseJsonContent("no json here")).toThrow();
  });
});

describe("readAnswer", () => {
  it("flags truncated and malformed answers as unusable", () => {
    expect(readAnswer({ text: "{}", finishReason: "length" })).toMatchObject({ ok: false, repairable: false });
    expect(readAnswer({ text: '{"companyName": "Acme", ', finishReason: "stop" })).toMatchObject({ ok: false, repairable: true });
  });

  it("repairs near-misses in code without another AI call", () => {
    const sloppy = {
      decision: "Create",
      lead: { companyName: "Acme", email: "a@acme.com", mobile: "null", services: "Radio, Cinema", salesPersonEmails: null, extra: 1 },
    };
    const result = readAnswer({ text: JSON.stringify(sloppy), finishReason: "stop" });
    expect(result).toMatchObject({
      ok: true,
      value: { companyName: "Acme", mobile: null, city: null, services: ["Radio", "Cinema"], salesPersonEmails: [] },
    });
    expect(coerceExtraction("x")).toBe("x");
  });
});

describe("systemPrompt", () => {
  it("uses the configured company name", () => {
    const prompt = systemPrompt("Acme Media");
    expect(prompt).toContain("Never use Acme Media");
    expect(prompt).not.toContain("{{");
  });
});

describe("recipientAssignees", () => {
  const reference = {
    users: [
      { name: "Priya Shah", email: "priya@excellentpublicity.com" },
      { name: "Ravi Kumar", email: "ravi@excellentpublicity.com" },
      { name: "Lead Gen", email: "man@excellentpublicity.com" },
    ],
    services: [],
    sources: [],
    channels: [],
  };
  const mailTo = (to: string, cc = "") =>
    parseMessage(gmailMessage({ body: "Fwd thread", headers: { To: to, ...(cc ? { Cc: cc } : {}) } }));

  it("assigns the To: recipients who are CRM users", () => {
    const mail = mailTo("Priya <Priya@excellentpublicity.com>, ravi@excellentpublicity.com, client@acme.com");
    expect(recipientAssignees(mail, reference, [])).toEqual(["priya@excellentpublicity.com", "ravi@excellentpublicity.com"]);
  });

  it("leaves out the lead generator, intake mailbox and sender", () => {
    const mail = mailTo("man@excellentpublicity.com, priya@excellentpublicity.com, leads@x.com");
    expect(recipientAssignees(mail, reference, ["man@excellentpublicity.com", "leads@x.com"])).toEqual(["priya@excellentpublicity.com"]);
  });

  it("ignores Cc", () => {
    const mail = mailTo("leads@x.com", "ravi@excellentpublicity.com");
    expect(recipientAssignees(mail, reference, ["leads@x.com"])).toEqual([]);
  });

  it("tells the AI who is assigned", () => {
    const mail = mailTo("priya@excellentpublicity.com");
    expect(buildUserMessage(mail, { assignees: ["priya@excellentpublicity.com"] })).toContain("<assignees>\npriya@excellentpublicity.com\n</assignees>");
    expect(buildUserMessage(mail)).not.toContain("<assignees>");
  });
});
