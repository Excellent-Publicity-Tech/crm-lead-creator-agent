// Usage: npm run parse-eml -- <file.eml> [out-dir]. Parses a saved mail the way the service does and writes
// <name>.parsed.json (headers, messages by author, hints) and <name>.ai-input.txt (the per-mail AI input). No Gmail, CRM or AI calls.
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { gmail_v1 } from "googleapis";
import { buildUserMessage } from "../src/extract.js";
import { parseMessage } from "../src/mail.js";
import { cleanThread, isOurDomain, splitMessages, threadHints } from "../src/thread.js";

type Part = gmail_v1.Schema$MessagePart;

const qpBytes = (s: string) =>
  Buffer.from(s.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1");

function decodeText(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

// RFC 2047 encoded words in headers ("=?UTF-8?B?…?=", "=?UTF-8?Q?…?="); the space between two of them is dropped.
function decodeWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=(?:\s+(?==\?))?/gi, (_, charset: string, enc: string, text: string) =>
    decodeText(enc.toLowerCase() === "b" ? Buffer.from(text, "base64") : qpBytes(text.replace(/_/g, " ")), charset),
  );
}

// One MIME part (raw is the file read as latin1, so bytes survive) in the shape the Gmail API returns.
function parsePart(raw: string): Part {
  const split = raw.search(/\r?\n\r?\n/);
  const head = split < 0 ? raw : raw.slice(0, split);
  const body = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
  const headers = head
    .replace(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/)
    .map((line) => {
      const i = line.indexOf(":");
      return { name: line.slice(0, i).trim(), value: decodeWords(Buffer.from(line.slice(i + 1).trim(), "latin1").toString("utf8")) };
    })
    .filter((h) => h.name);
  const get = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";

  const type = get("content-type");
  const mimeType = (type.split(";")[0] || "text/plain").trim().toLowerCase();
  const filename = `${get("content-disposition")};${type}`.match(/\bfilename\*?="?([^";]+)"?/i)?.[1] ?? "";
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (mimeType.startsWith("multipart/") && boundary) {
    const parts = body
      .split(`--${boundary}`)
      .slice(1)
      .filter((chunk) => !chunk.startsWith("--"))
      .map((chunk) => parsePart(chunk.replace(/^\r?\n/, "")));
    return { mimeType, filename, headers, parts };
  }

  const encoding = get("content-transfer-encoding").toLowerCase();
  const bytes =
    encoding === "base64" ? Buffer.from(body.replace(/\s+/g, ""), "base64") : encoding === "quoted-printable" ? qpBytes(body) : Buffer.from(body, "latin1");
  return { mimeType, filename, headers, body: { data: bytes.toString("base64url"), size: bytes.length } };
}

const file = process.argv[2];
if (!file) {
  console.error("Usage: npm run parse-eml -- <file.eml> [out-dir]");
  process.exit(1);
}

const payload = parsePart(readFileSync(file).toString("latin1"));
const mail = parseMessage({ id: basename(file).replace(/\.eml$/i, ""), threadId: "", labelIds: [], payload });

// Our domains as the service sees them, minus the CRM users list (no CRM call): config plus the sender's domain.
const env = process.env;
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ourAddresses = [env.INTAKE_MAILBOX, env.LEAD_GENERATOR_EMAIL, ...list(env.ALLOWED_SENDERS)].filter((a): a is string => !!a).map((a) => a.toLowerCase());
const known = [...new Set([...list(env.INTERNAL_DOMAINS), ...[mail.from, ...ourAddresses].map((a) => a.split("@")[1] ?? "")])].filter(Boolean);
const company = env.COMPANY_NAME || "Excellent Publicity";

const hints = threadHints(mail, known, company);
const skip = new Set([mail.from, ...ourAddresses]);
const assignees = mail.to.filter((a) => isOurDomain(a.split("@")[1] ?? "", known) && !skip.has(a));
const isOurs = (email: string) => hints.ourPeople.some((p) => p.email === email) || isOurDomain(email.split("@")[1] ?? "", hints.ourDomains, hints.stem);
const aiInput = buildUserMessage(mail, { assignees, hints });

const result = {
  file,
  ourDomainsGiven: known,
  mail: { from: mail.fromHeader, to: mail.to, cc: mail.cc, deliveredTo: mail.deliveredTo, subject: mail.subject, date: mail.date, bodyChars: mail.body.length },
  messages: splitMessages(mail.body, mail.from)
    .map((s) => ({ author: s.author, side: isOurs(s.author) ? "ours" : "client", text: cleanThread(s.text) }))
    .filter((m) => m.text),
  hints,
  aiInputChars: aiInput.length,
};

const out = join(process.argv[3] ?? dirname(file), basename(file).replace(/\.eml$/i, ""));
writeFileSync(`${out}.parsed.json`, JSON.stringify(result, null, 2));
writeFileSync(`${out}.ai-input.txt`, aiInput);
console.log(`Wrote ${out}.parsed.json and ${out}.ai-input.txt`);
console.log(JSON.stringify({ ourPeople: hints.ourPeople, outsideParticipants: hints.outsideParticipants, phoneLines: hints.phoneLines }, null, 2));
process.exit(0);
