import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanThread, companyFromDomain, fitBody, isOurDomain, renderThread, splitMessages, threadHints } from "../src/thread.js";
import { readEml } from "../scripts/eml.js";
import type { Mail } from "../src/mail.js";
import { fixture } from "./helpers.js";

// Only what the service knows without configuration: the CRM users' domain. Outreach domains must be learned.
const OURS = ["excellentpublicity.com"];
const COMPANY = "Excellent Publicity";
const STEM = "excellentpublicity";

describe("cleanThread", () => {
  it("drops quote markers, link fragments, dial-ins, our footer and repeated paragraphs", () => {
    const pitch = "Hi Daya,\nA limited opportunity has opened up for Venus Rent a Car in IndiGo's inflight magazine.";
    const body = [
      "> Thanks,",
      "",
      "Feel free to contact us in case of any query.",
      "",
      "[image: Atlas by Excellent Publicity]",
      "Or dial: (US) +1 575-689-8788 <(575)%20689-8788> PIN: 798 269 061#",
      "",
      pitch,
      "",
      `> ${pitch.replace("\n", "\n> ")}`,
      "",
      "(M) +919979915070 <+91%2099799%2015070>",
    ].join("\n");
    const cleaned = cleanThread(body);
    expect(cleaned).not.toMatch(/Feel free|image:|Or dial|%20/);
    expect(cleaned.match(/limited opportunity/g)).toHaveLength(1);
    expect(cleaned).toContain("(M) +919979915070");
  });

  it("keeps the start and end of a long thread", () => {
    const text = `START${"x".repeat(50_000)}END`;
    const fitted = fitBody(text, 1000);
    expect(fitted.startsWith("START")).toBe(true);
    expect(fitted.endsWith("END")).toBe(true);
    expect(fitted.length).toBeLessThan(1100);
  });
});

describe("domains", () => {
  it("treats configured domains and brand look-alikes as ours", () => {
    expect(isOurDomain("excellentpublicityooh.com", [], STEM)).toBe(true);
    expect(isOurDomain("mail.thecreativewonder.com", ["thecreativewonder.com"])).toBe(true);
    expect(isOurDomain("safeinvest.co.in", OURS, STEM)).toBe(false);
  });

  it("guesses a company from a business domain only", () => {
    expect(companyFromDomain("safeinvest.co.in")).toBe("Safeinvest");
    expect(companyFromDomain("primaluxury.com")).toBe("Primaluxury");
    expect(companyFromDomain("gmail.com")).toBeUndefined();
  });
});

describe("threadHints with quoted mail after a separator line", () => {
  it("a client reply followed by our quoted pitch stays the client", () => {
    const mail = {
      from: "vaishal@excellentpublicity.com",
      fromHeader: "<vaishal@excellentpublicity.com>",
      to: ["akash@excellentpublicity.com", "manan@excellentpublicity.com"],
      cc: [],
      body: fixture("separator-quote.txt"),
    } as unknown as Mail;
    const h = threadHints(mail, OURS, COMPANY);
    expect(h.ourPeople.map((p) => p.email)).not.toContain("asha.rao@suncrest.com");
    expect(h.ourDomains).not.toContain("suncrest.com");
    expect(h.outsideParticipants[0]).toMatchObject({ email: "asha.rao@suncrest.com", name: "Asha Rao" });
    expect(h.ourPhones).toEqual(["7600623456"]);
    expect(h.phoneLines).toEqual(["Mobile: 9876501234 | Direct Extension: 8050"]);
  });
});

describe("splitMessages header styles", () => {
  const authors = (body: string) => splitMessages(body, "fwd@excellentpublicity.com").map((s) => [s.author, s.date, s.text.trim()]);

  it("Gmail 'On … wrote:' on one line and wrapped", () => {
    const body = [
      "top note",
      "On Mon, Oct 26, 2026 at 10:03 AM Radhika Joshi <radhika@x.in> wrote:",
      "> reply one",
      "> On Mon, Dec 7, 2026 at 05:51 AM UTC Mohit Bhandari",
      "> <mohit@y.com> wrote:",
      ">> reply two",
    ].join("\n");
    expect(authors(body)).toEqual([
      ["fwd@excellentpublicity.com", undefined, "top note"],
      ["radhika@x.in", "Mon, Oct 26, 2026 at 10:03 AM", "reply one"],
      ["mohit@y.com", "Mon, Dec 7, 2026 at 05:51 AM UTC", "reply two"],
    ]);
  });

  it("Zoho '---- On … wrote ----', and 'On <date>, Name wrote:' lines with no address", () => {
    const body = [
      "top note",
      "From: Hemanth Gowda <hemanth@excellentpublicity.in>",
      "",
      "pitch one",
      "---- On Fri, 04 Dec 2026 12:32:38 +0530 Hemanth Gowda <Hemanth@excellentpublicity.in <mailto:Hemanth@excellentpublicity.in> > wrote ----",
      "zoho quote",
      "On 12/7/2026 1:21 PM, Hemanth Gowda wrote:",
      "thunderbird quote",
      "On 7 Dec 2026, at 12:11 PM, Pankti wrote: > > apple quote",
      "I wrote to them on Monday about it.",
    ].join("\n");
    expect(authors(body).map(([a, , t]) => [a, t])).toEqual([
      ["fwd@excellentpublicity.com", "top note"],
      ["hemanth@excellentpublicity.in", "pitch one"],
      ["hemanth@excellentpublicity.in", "zoho quote"],
      ["hemanth@excellentpublicity.in", "thunderbird quote"],
      ["Pankti", "> > apple quote\nI wrote to them on Monday about it."],
    ]);
  });

  it("Outlook bold From/Sent block and a Gmail forward block", () => {
    const body = [
      "top note",
      "",
      "*From:* Radhika Joshi <radhika@x.in>",
      "*Sent:* 26 October 2026 17:14",
      "*To:* inquiry@excellentpublicity.com",
      "",
      "outlook body",
      "",
      "---------- Forwarded message ---------",
      "From: Victoria <victoria@prima.com>",
      "Date: Mon, Oct 26, 2026 at 05:10 pm",
      "",
      "forwarded body",
    ].join("\n");
    expect(authors(body).slice(1)).toEqual([
      ["radhika@x.in", "26 October 2026 17:14", "outlook body\n\n---------- Forwarded message ---------"],
      ["victoria@prima.com", "Mon, Oct 26, 2026 at 05:10 pm", "forwarded body"],
    ]);
  });
});

describe("threadHints with a client reply quoting our pitch", () => {
  const pitch = ["Hi Divyam,", "A fresh opportunity has come up for ISAC in IndiGo's inflight magazine.", "I can share a meeting link for a short 10-minute call."];

  it("an address our forwarding note names stays the client even when their message carries our pitch", () => {
    const body = ["PFB", "", "divyam@isacshooting.com", "", "From: Divyam <divyam@isacshooting.com>", "", "Thanks, tell me more.", "", ...pitch].join("\n");
    const mail = { from: "vaishal@excellentpublicity.com", fromHeader: "", to: [], cc: [], body } as unknown as Mail;
    const h = threadHints(mail, OURS, COMPANY);
    expect(h.ourPeople.map((p) => p.email)).not.toContain("divyam@isacshooting.com");
    expect(h.ourDomains).not.toContain("isacshooting.com");
    expect(h.outsideParticipants[0]?.email).toBe("divyam@isacshooting.com");
  });

  it("without that note, the quoted pitch is cut off at the Zoho header and the client stays the client", () => {
    const body = [
      "From: Divyam <divyam@isacshooting.com>",
      "",
      "Thanks, tell me more.",
      "---- On Fri, 04 Dec 2026 12:36:54 +0530 Hemanth Gowda <hemanth@excellentpublicityadvisor.com> wrote ----",
      ...pitch,
    ].join("\n");
    const mail = { from: "vaishal@excellentpublicity.com", fromHeader: "", to: [], cc: [], body } as unknown as Mail;
    expect(threadHints(mail, OURS, COMPANY).outsideParticipants[0]?.email).toBe("divyam@isacshooting.com");
  });
});

describe("threadHints with an enquiry form sent by our own platform", () => {
  const mail = (body: string): Mail => ({ ...readForm, body });
  const readForm: Mail = {
    id: "f1", threadId: "", labelIds: [], from: "admin@excellentpublicity.com", fromHeader: "Excellent Publicity <admin@excellentpublicity.com>",
    to: ["priya@excellentpublicity.com"], cc: [], subject: "Registration | Excellent Publicity", date: "", body: "", images: [], imageNotes: [],
  } as unknown as Mail;

  it("keeps the client's form number, with label and value on separate lines", () => {
    const h = threadHints(mail("Your Details\n\nName \n\n: Asha\n\nEmail \n\n: asha@acmefoods.in \n\nContact \n\n: +91 9812345678 \n\nCity \n\n: Pune"), OURS, COMPANY);
    expect(h.ourPhones).not.toContain("9812345678");
    expect(h.phoneLines).toEqual(["Mobile (enquiry form): +91 9812345678"]);
  });

  it("still treats our signature number as ours", () => {
    const h = threadHints(mail("Client email: asha@acmefoods.in\n\nRegards,\nPriya\nMobile: 9898946420\nEmail: priya@excellentpublicity.com"), OURS, COMPANY);
    expect(h.ourPhones).toContain("9898946420");
    expect(h.phoneLines).toEqual([]);
  });
});

describe("renderThread", () => {
  it("labels each message with its author and side, and prints a repeated paragraph once", () => {
    const mail = {
      from: "vaishal@excellentpublicity.com",
      fromHeader: "",
      to: [],
      cc: [],
      body: fixture("separator-quote.txt"),
    } as unknown as Mail;
    const out = renderThread(mail, threadHints(mail, OURS, COMPANY));
    expect(out.split("\n").filter((l) => l.startsWith("["))).toEqual([
      "[forwarding mail · OURS · vaishal@excellentpublicity.com]",
      "[message 1 · CLIENT · Asha Rao <asha.rao@suncrest.com> · Tue, Dec 08, 2026 at 01:57 pm]",
      "[message 2 · OURS · mohit@excellent-publicity.com · Mon, Dec 7, 2026 at 05:51 AM UTC]",
    ]);
    expect(out.match(/\+91 7600 623 456/g)).toHaveLength(1);
    expect(out).toContain("Mobile: 9876501234");
  });
});

// The real threads in examples/ (saved as <gmail-id>.eml) are not committed with the code; these checks run only where they exist.
const hasExamples = existsSync("examples/1a18b59aad879e4e.eml");
const hints = (id: string) => threadHints(readEml(`examples/${id}.eml`), OURS, COMPANY);

describe.skipIf(!hasExamples)("threadHints on real threads", () => {
  it("SAFEinvest: client first, Meet dial-in is ours, mobile line kept", () => {
    const h = hints("1a18b59aad879e4e");
    expect(h.outsideParticipants[0]).toMatchObject({ email: "jiga.maniar@safeinvest.co.in", name: "Jiga Maniar" });
    expect(h.ourPhones).toContain("5756898788");
    expect(h.phoneLines.some((l) => l.includes("(M) +919979915070"))).toBe(true);
  });

  it("JK Group: our salesperson's personal number is ours", () => {
    expect(hints("1a18b8aec9948936").ourPhones).toEqual(expect.arrayContaining(["9898597813", "7600623456"]));
  });

  it("GSIS: a signature-only client still has a named contact", () => {
    expect(hints("1a18b7803150ad35").outsideParticipants[0]).toMatchObject({ email: "digitalmarketing@gsis.ac.in", name: "Vinola Hilary" });
  });

  it("Venus: an unlisted outreach domain is learned from its signature, not mistaken for the client", () => {
    const h = hints("1a18b925e0027b8f");
    expect(h.outsideParticipants.map((p) => p.email)).toEqual(["daya@venusrentacar.com"]);
    expect(h.ourDomains).toContain("thecreativewonder.com");
    expect(h.ourPeople.find((p) => p.email === "pratham@thecreativewonder.com")?.why).toBeTruthy();
  });

  it("a client who merely mentions us or writes to inquiry@ stays the client", () => {
    const h = hints("1a18b59aad879e4e");
    expect(h.ourPeople.map((p) => p.email)).not.toContain("jiga.maniar@safeinvest.co.in");
    expect(h.outsideParticipants[0]?.messages).toBeGreaterThan(0);
  });
});
