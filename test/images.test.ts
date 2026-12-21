import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasClientMobile, pickClientImages } from "../src/images.js";
import { parseMessage, searchableText } from "../src/mail.js";
import { threadHints } from "../src/thread.js";
import { validate } from "../src/validate.js";
import { gmailMessage, mockAi, unmockAi } from "./helpers.js";

const COMPANY = "Excellent Publicity";
const OURS = ["excellentpublicity.com"];
const pic = (seed: string, size = 3000) => Buffer.from(seed.repeat(Math.ceil(size / seed.length)).slice(0, size));

const plain = [
  "Akash, PFB",
  "",
  "On Tue, Dec 8, 2026 at 1:57 PM Asha Rao <asha.rao@suncrest.com> wrote:",
  "> Please call me.",
  "> Best Regards, Asha Rao",
  ">",
  "> On Mon, Dec 7, 2026 at 10:00 AM Mohit Bhandari <mohit@excellentpublicity.com> wrote:",
  ">> Hi Asha, a quick pitch from us.",
].join("\n");

const html = `
<div>Akash, PFB</div><img src="cid:ours1" alt="Man Navlakha - Excellent Publicity">
<div>On Tue, Dec 8, 2026 at 1:57 PM Asha Rao &lt;asha.rao@suncrest.com&gt; wrote:</div>
<blockquote>
  <p>Please call me.</p><p>Best Regards, Asha Rao</p>
  <img src="cid:logo" alt="Suncrest"><img src="cid:sig" alt="image.png"><img src="cid:sigcopy" alt="image.png">
  <img src="cid:li" alt="LinkedIn"><img src="cid:px" alt="">
  <div>On Mon, Dec 7, 2026 at 10:00 AM Mohit Bhandari &lt;mohit@excellentpublicity.com&gt; wrote:</div>
  <blockquote><p>Hi Asha, a quick pitch from us.</p><img src="cid:mohit" alt="image.png"></blockquote>
</blockquote>`;

// Our signature, the client's logo, the client's signature (twice, under two cids), a social icon, a pixel, our teammate's image.
const images = [
  { cid: "ours1", bytes: pic("OURS") },
  { cid: "logo", bytes: pic("LOGO") },
  { cid: "sig", bytes: pic("SIG") },
  { cid: "sigcopy", bytes: pic("SIG") },
  { cid: "li", bytes: pic("LI") },
  { cid: "px", bytes: pic("PX", 500) },
  { cid: "mohit", bytes: pic("MOHIT") },
  { cid: "unused", bytes: pic("UNUSED") },
];

const thread = () =>
  parseMessage(
    gmailMessage({
      body: plain,
      html,
      images,
      headers: { From: "Vaishal <vaishal@excellentpublicity.com>", To: "akash@excellentpublicity.com" },
    }),
  );

describe("pickClientImages", () => {
  it("keeps only the client's own images, each cid once, in the order they appear", () => {
    const mail = thread();
    const { picked, skipped } = pickClientImages(mail, threadHints(mail, OURS, COMPANY));
    expect(picked.map((p) => [p.cid, p.author])).toEqual([
      ["logo", "asha.rao@suncrest.com"],
      ["sig", "asha.rao@suncrest.com"],
      ["sigcopy", "asha.rao@suncrest.com"],
    ]);
    expect(Object.fromEntries(skipped.map((s) => [s.cid, s.why]))).toEqual({
      ours1: "in one of our messages",
      li: "social icon",
      px: "too small",
      mohit: "in one of our messages",
      unused: "not shown in any message",
    });
  });

  it("reads images only when the client's text has no mobile", () => {
    const mail = thread();
    expect(hasClientMobile(threadHints(mail, OURS, COMPANY))).toBe(false);
    const withMobile = { ...mail, body: mail.body.replace("Best Regards, Asha Rao", "Best Regards, Asha Rao\n> Mobile: 98765 01234") };
    expect(hasClientMobile(threadHints(withMobile, OURS, COMPANY))).toBe(true);
  });
});

describe("readClientImages", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries({
      INTAKE_MAILBOX: "leads@x.com", GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "a", GMAIL_REFRESH_TOKEN: "a",
      GMAIL_PUBSUB_TOPIC: "projects/p/topics/t", PUBSUB_AUDIENCE: "https://x.com/gmail/push",
      PUBSUB_SERVICE_ACCOUNT: "sa@p.iam.gserviceaccount.com", CRM_URL: "https://crm.test", LEAD_IMPORT_API_KEY: "k",
      ALLOWED_SENDERS: "cofounder@excellentpublicity.com", LEAD_GENERATOR_EMAIL: "lg@excellentpublicity.com",
      ALERT_EMAIL: "al@x.com", OPENAI_API_KEY: "sk-test", AI_MODEL: "main", AI_FALLBACK_MODELS: "backup", AI_REPAIR_MODEL: "fixer",
    })) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    unmockAi();
  });

  it("sends one image per call, skips the identical copy, stops at the first phone, and the mobile then passes validation", async () => {
    const calls = mockAi((_call, i) =>
      JSON.stringify({ text: i === 0 ? "SUNCREST" : "Asha Rao\nHead of Marketing\nMobile: +91 98765 01234" }),
    );
    const { readClientImages } = await import("../src/images.js");
    const mail = thread();
    const notes = await readClientImages(mail, threadHints(mail, OURS, COMPANY));

    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.prompt.match(/input_image/g)).toHaveLength(1);
    expect(notes).toEqual([
      { author: "asha.rao@suncrest.com", name: "Asha Rao", text: "SUNCREST" },
      { author: "asha.rao@suncrest.com", name: "Asha Rao", text: "Asha Rao\nHead of Marketing\nMobile: +91 98765 01234" },
    ]);

    const reference = { users: [{ name: "Akash", email: "akash@excellentpublicity.com" }], services: [], sources: [], channels: [] };
    const payload = { companyName: "Suncrest", mobile: "9876501234", source: "Email marketing", salesPersonEmails: ["akash@excellentpublicity.com"] };
    expect(validate(payload, reference, searchableText({ ...mail, imageNotes: notes })).ok).toBe(true);
    expect(validate(payload, reference, searchableText(mail)).ok).toBe(false);
  });
});
