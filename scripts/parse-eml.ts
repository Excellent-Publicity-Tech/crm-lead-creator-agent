// Usage: npm run parse-eml -- <file.eml> [out-dir] [--images]. Parses a saved mail the way the service does and writes
// <name>.parsed.json (headers, messages by author, hints, images) and <name>.ai-input.txt (the per-mail AI input).
// No Gmail or CRM calls; --images also reads the client's signature images with the real AI (needs OPENAI_API_KEY).
import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { buildUserMessage } from "../src/extract.js";
import { hasClientMobile, pickClientImages, readClientImages } from "../src/images.js";
import { cleanThread, isOurDomain, isOurPerson, splitMessages, threadHints } from "../src/thread.js";
import { readEml } from "./eml.js";

const args = process.argv.slice(2);
const [file, outDir] = args.filter((a) => !a.startsWith("--"));
if (!file) {
  console.error("Usage: npm run parse-eml -- <file.eml> [out-dir] [--images]");
  process.exit(1);
}

let mail = readEml(file);

// Our domains as the service sees them, minus the CRM users list (no CRM call): config plus the sender's domain.
const env = process.env;
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ourAddresses = [env.INTAKE_MAILBOX, env.LEAD_GENERATOR_EMAIL, ...list(env.ALLOWED_SENDERS)].filter((a): a is string => !!a).map((a) => a.toLowerCase());
const known = [...new Set([...list(env.INTERNAL_DOMAINS), ...[mail.from, ...ourAddresses].map((a) => a.split("@")[1] ?? "")])].filter(Boolean);
const company = env.COMPANY_NAME || "Excellent Publicity";

const hints = threadHints(mail, known, company);
const skip = new Set([mail.from, ...ourAddresses]);
const assignees = mail.to.filter((a) => isOurDomain(a.split("@")[1] ?? "", known) && !skip.has(a));
const { picked, skipped } = pickClientImages(mail, hints);
if (args.includes("--images")) mail = { ...mail, imageNotes: await readClientImages(mail, hints) };
const aiInput = buildUserMessage(mail, { assignees, hints });

const result = {
  file,
  ourDomainsGiven: known,
  mail: { from: mail.fromHeader, to: mail.to, cc: mail.cc, deliveredTo: mail.deliveredTo, subject: mail.subject, date: mail.date, bodyChars: mail.body.length },
  messages: splitMessages(mail.body, mail.from)
    .map((s) => ({ author: s.author, side: isOurPerson(s.author, hints) ? "ours" : "client", text: cleanThread(s.text) }))
    .filter((m) => m.text),
  hints,
  images: {
    wouldRead: mail.images.length > 0 && !hasClientMobile(hints),
    picked: picked.map((p) => ({ cid: p.cid, filename: p.filename, author: p.author, size: p.size })),
    skipped,
    notes: mail.imageNotes,
  },
  aiInputChars: aiInput.length,
};

const out = join(outDir ?? dirname(file), basename(file).replace(/\.eml$/i, ""));
writeFileSync(`${out}.parsed.json`, JSON.stringify(result, null, 2));
writeFileSync(`${out}.ai-input.txt`, aiInput);
console.log(`Wrote ${out}.parsed.json and ${out}.ai-input.txt`);
console.log(JSON.stringify({ ourPeople: hints.ourPeople, outsideParticipants: hints.outsideParticipants, phoneLines: hints.phoneLines }, null, 2));
process.exit(0);
