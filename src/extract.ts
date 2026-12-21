import { readFileSync } from "node:fs";
import { z } from "zod";
import { AiUnavailableError, chat, type Answer, type ChatMessage } from "./ai.js";
import type { Channel, LeadPayload, Reference } from "./crm.js";
import { getEnv } from "./env.js";
import { log } from "./log.js";
import type { ImageNote, Mail } from "./mail.js";
import { cleanThread, fitBody, renderHints, renderThread, type ThreadHints } from "./thread.js";

// Source for mail that matches no channel rule; must be one of the CRM's reference sources.
export const SOURCE = "Inbound · Email marketing";

// AI calls that fix a reply which failed the schema; each sees only the broken JSON, never the mail.
const MAX_REPAIRS = 2;

// Every field is required and nullable, so strict JSON-schema mode works on every provider.
const LeadDraft = z.strictObject({
  companyName: z.string().describe("The client company that is inquiring, never the agency itself."),
  email: z.string().nullable().describe("Client contact email, exactly as written in the mail, or null."),
  mobile: z.string().nullable().describe("Client mobile number, digits only, without the dial code, or null."),
  mobileCountryCode: z.string().nullable().describe('Dial code written with the number, such as "+44" or "+971"; null if none is written.'),
  contactName: z.string().nullable(),
  designation: z.string().nullable(),
  city: z.string().nullable(),
  budget: z.string().nullable(),
  notes: z.string().nullable().describe("Brief of the conversation: Pitch / Client / Next lines. No source, designation, city or budget."),
  services: z.array(z.string()).describe("Names from the services list only; empty when none is clearly named."),
  salesPersonEmails: z.array(z.string()).describe("Emails from the assignees or users list only."),
});

export type Extraction = z.infer<typeof LeadDraft>;

export type ExtractResult =
  | { ok: true; payload: LeadPayload }
  | { ok: false; reason: string; draft?: LeadPayload };

// assignees: the rule's salespeople, else To: salespeople. instructions: a reviewer's reply, which may correct fields and name other salespeople.
// channel: the CRM channel rule the mail matched, which sets source, channel and fixed services.
export type ExtractOptions = { assignees: string[]; hints?: ThreadHints; instructions?: string; channel?: Channel };

// The conversation so far, kept so a failed code check can be sent back to the model as one more turn.
export type Extracted = { result: ExtractResult; messages: ChatMessage[]; system: string; options: ExtractOptions; messageId: string };

const PROMPT_FILE = new URL("../prompts/system.md", import.meta.url);
let promptTemplate: string | undefined;

// The system prompt lives in prompts/system.md so it can be edited without touching code; read once per process.
export function systemPrompt(company: string): string {
  promptTemplate ??= readFileSync(PROMPT_FILE, "utf8");
  return promptTemplate.replaceAll("{{COMPANY_NAME}}", company);
}

// Prompt plus the CRM lists: identical for every mail, so the provider's prompt cache can reuse it.
export function systemMessage(company: string, reference: Reference): string {
  const users = reference.users.map((u) => `${u.name} <${u.email}>`).join("\n");
  const services = reference.services.map((s) => `- ${s}`).join("\n") || "(none)";
  return `${systemPrompt(company)}\n\n<services>\n${services}\n</services>\n\n<users>\n${users}\n</users>`;
}

// Salespeople to assign: To: recipients who are CRM users, minus our own addresses (sender, intake mailbox, lead generator).
export function recipientAssignees(mail: Mail, reference: Reference, exclude: string[]): string[] {
  const users = new Set(reference.users.map((u) => u.email.toLowerCase()));
  const skip = new Set(exclude.map((e) => e.toLowerCase()));
  return mail.to.filter((a) => users.has(a) && !skip.has(a));
}

// To: addresses on one of our own domains that the reference doesn't know: a sign the cached user list is stale.
export function unknownColleagues(mail: Mail, reference: Reference, internalEmails: string[], exclude: string[]): string[] {
  const domain = (a: string) => a.split("@")[1] ?? "";
  const users = new Set(reference.users.map((u) => u.email.toLowerCase()));
  const domains = new Set([...reference.users.map((u) => u.email), ...internalEmails].map((e) => domain(e.toLowerCase())));
  const skip = new Set(exclude.map((e) => e.toLowerCase()));
  return mail.to.filter((a) => domains.has(domain(a)) && !users.has(a) && !skip.has(a));
}

// Per-mail part of the prompt: assignees, hints, reviewer instructions, then the cleaned thread.
export function buildUserMessage(mail: Mail, options: ExtractOptions = { assignees: [] }): string {
  return [
    ...(options.assignees.length ? [`<assignees>\n${options.assignees.join("\n")}\n</assignees>`] : []),
    ...(options.hints ? [renderHints(options.hints)] : []),
    ...(options.instructions ? [`<reviewer_instructions>\n${options.instructions}\n</reviewer_instructions>`] : []),
    ...(mail.imageNotes.length ? [renderImageNotes(mail.imageNotes)] : []),
    "<mail>",
    `From: ${mail.fromHeader}`,
    `To: ${mail.to.join(", ")}`,
    `Cc: ${mail.cc.join(", ")}`,
    `Date: ${mail.date}`,
    `Subject: ${mail.subject}`,
    "",
    options.hints ? renderThread(mail, options.hints) : fitBody(cleanThread(mail.body)),
    "</mail>",
  ].join("\n");
}

function renderImageNotes(notes: ImageNote[]): string {
  const blocks = notes.map((n) => `From ${n.name ? `${n.name} <${n.author}>` : n.author} (client), image text:\n${n.text}`);
  return ["<signature_images>", ...blocks, "</signature_images>"].join("\n");
}

function clean(value: string | null | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

// The CRM shows the source in its own field, so a "Source: …" line never belongs in the notes.
const stripSource = (notes: string | null) => notes?.split("\n").filter((l) => !/^\s*source\s*:/i.test(l)).join("\n") ?? null;

// Maps the model's draft to the CRM payload, dropping empty values and fixing the source.
export function toPayload(draft: Extraction): LeadPayload {
  const payload: LeadPayload = {
    companyName: draft.companyName.trim(),
    source: SOURCE,
    salesPersonEmails: draft.salesPersonEmails.map((e) => e.trim().toLowerCase()).filter(Boolean),
  };
  const strings = ["email", "mobile", "contactName", "designation", "city", "budget", "notes"] as const;
  for (const key of strings) {
    const v = clean(key === "notes" ? stripSource(draft.notes) : draft[key]);
    if (v) payload[key] = v;
  }
  if (payload.email) payload.email = payload.email.toLowerCase();
  if (payload.mobile) payload.mobileCountryCode = clean(draft.mobileCountryCode) ?? "+91";
  const services = (draft.services ?? []).map((s) => s.trim()).filter(Boolean);
  if (services.length) payload.services = services;
  return payload;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Applies the matched channel rule: its source and name, and its services when it fixes them (the AI's other picks go to notes).
export function applyChannel(payload: LeadPayload, channel: Channel | undefined): LeadPayload {
  if (!channel) {
    const result: LeadPayload = { ...payload, source: SOURCE };
    delete result.channel;
    return result;
  }
  const result: LeadPayload = { ...payload, source: channel.source, channel: channel.name };
  if (channel.services.length) {
    const extras = (payload.services ?? []).filter((s) => !channel.services.some((r) => sameName(r, s)));
    result.services = [...channel.services];
    if (extras.length) result.notes = [payload.notes, `Also interested in: ${extras.join(", ")}.`].filter(Boolean).join("\n");
  }
  return result;
}

// Fits a validated payload to a fresh reference after the CRM refused a name: re-matched rule, known services and salespeople.
// keepSalespeople: a reviewer chose them, so the rule and To: don't replace them. Undefined when no known salesperson is left.
export function refitToReference(payload: LeadPayload, channel: Channel | undefined, toAssignees: string[], reference: Reference, keepSalespeople: boolean): LeadPayload | undefined {
  const users = new Set(reference.users.map((u) => u.email.toLowerCase()));
  const previous = payload.services ?? [];
  const services = channel?.services.length ? [...channel.services] : previous.filter((s) => reference.services.some((r) => sameName(r, s)));
  const fromRule = !keepSalespeople && channel?.salesPersonEmails.length ? channel.salesPersonEmails : undefined;
  const chosen = fromRule ?? (keepSalespeople || !toAssignees.length ? payload.salesPersonEmails : toAssignees);
  const salesPersonEmails = chosen.filter((e) => users.has(e.toLowerCase()));
  if (!salesPersonEmails.length) return undefined;
  const result: LeadPayload = { ...payload, source: channel?.source ?? SOURCE, salesPersonEmails };
  delete result.channel;
  delete result.services;
  if (channel) result.channel = channel.name;
  if (services.length) result.services = services;
  return result;
}

// Minimal lead from code-found facts, used when no AI model returned a usable answer.
export function fallbackLead(hints: ThreadHints, assignees: string[], why: string): LeadPayload | undefined {
  const contact = hints.outsideParticipants[0];
  if (!contact || !hints.companyGuess || !assignees.length) return undefined;
  return {
    companyName: hints.companyGuess,
    email: contact.email,
    ...(contact.name ? { contactName: contact.name } : {}),
    source: SOURCE,
    salesPersonEmails: assignees,
    notes: `Created without AI (${why}); please check the company name and complete the details.`,
  };
}

// Pulls the JSON object out of a reply, ignoring <think> blocks, code fences or text around it.
export function parseJsonContent(content: string): unknown {
  const text = content.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new SyntaxError("no JSON object in reply");
  return JSON.parse(text.slice(start, end + 1));
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nullish = (v: unknown) => v === undefined || v === "" || (typeof v === "string" && v.trim().toLowerCase() === "null");
const toList = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map(String).map((s) => s.trim()).filter(Boolean);

// Free code repair of common near-misses: a {lead: …} wrapper, missing or "null" values, comma strings for lists, unknown keys.
export function coerceExtraction(json: unknown): unknown {
  if (!isRecord(json)) return json;
  const src = isRecord(json.lead) && !("companyName" in json) ? json.lead : json;
  const lead: Record<string, unknown> = {};
  for (const key of Object.keys(LeadDraft.shape) as (keyof typeof LeadDraft.shape)[]) {
    const value = src[key];
    if (key === "services" || key === "salesPersonEmails") lead[key] = toList(value);
    else if (key === "companyName") lead[key] = typeof value === "string" ? value : "";
    else lead[key] = nullish(value) ? null : typeof value === "number" ? String(value) : value;
  }
  return lead;
}

type Read = { ok: true; value: Extraction } | { ok: false; unusable: string; repairable: boolean };

// Turns one model answer into an extraction, or a reason it was unusable and whether a repair call could fix it.
export function readAnswer({ text, finishReason }: Pick<Answer, "text" | "finishReason">): Read {
  if (finishReason === "length") return { ok: false, unusable: "AI response was cut off", repairable: false };
  if (finishReason === "content-filter") return { ok: false, unusable: "AI declined to process this mail", repairable: false };
  if (!text.trim()) return { ok: false, unusable: "AI returned no usable lead", repairable: false };
  let json: unknown;
  try {
    json = parseJsonContent(text);
  } catch {
    return { ok: false, unusable: "AI returned output that was not JSON", repairable: true };
  }
  const parsed = LeadDraft.safeParse(coerceExtraction(json));
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  return { ok: false, unusable: `AI output did not match the lead format (${issues})`, repairable: true };
}

const REPAIR_SYSTEM =
  "You fix JSON so it matches the required schema. Keep every value that is already there; only fix structure and types. " +
  "Use null for a missing optional value and [] for a missing list. Never invent emails, phone numbers or names. Reply with the JSON only.";

// One extraction call, then up to MAX_REPAIRS cheap repair calls that see only the broken output.
async function ask(system: string, messages: ChatMessage[], messageId: string): Promise<{ read: Read; text: string }> {
  const answer = await chat({ system, messages, schema: LeadDraft, messageId });
  let text = answer.text;
  let read = readAnswer(answer);
  for (let i = 0; !read.ok && read.repairable && i < MAX_REPAIRS; i++) {
    log.info({ messageId, reason: read.unusable, attempt: i + 1 }, "repairing AI output");
    try {
      const fixed = await chat({
        system: REPAIR_SYSTEM,
        messages: [{ role: "user", content: `Problems: ${read.unusable}\n\nJSON to fix:\n${text}` }],
        schema: LeadDraft,
        model: getEnv().AI_REPAIR_MODEL,
        messageId,
      });
      text = fixed.text;
      read = readAnswer(fixed);
    } catch (err) {
      if (!(err instanceof AiUnavailableError)) throw err;
      break;
    }
  }
  return { read, text };
}

// Runs the conversation and turns the answer into a result, applying assignees and the no-AI fallback.
async function run(system: string, messages: ChatMessage[], options: ExtractOptions, messageId: string): Promise<Extracted> {
  const { read, text } = await ask(system, messages, messageId);
  const done = (result: ExtractResult): Extracted => ({
    result,
    system,
    options,
    messageId,
    messages: [...messages, { role: "assistant", content: text }],
  });
  if (!read.ok) {
    const fallback = options.hints && fallbackLead(options.hints, options.assignees, read.unusable);
    return done(fallback ? { ok: true, payload: applyChannel(fallback, options.channel) } : { ok: false, reason: read.unusable });
  }

  // Rule or To: assignees win, except when a reviewer named salespeople in their instructions.
  const payload = toPayload(read.value);
  const keepAi = !options.assignees.length || (!!options.instructions && payload.salesPersonEmails.length > 0);
  const assigned = keepAi ? payload : { ...payload, salesPersonEmails: options.assignees };
  return done({ ok: true, payload: applyChannel(assigned, options.channel) });
}

const digitsOf = (s: string) => s.replace(/\D/g, "");
const MAX_OTHER_CONTACTS = 6;

// Every other client email and phone line in the thread, so nothing the client shared is lost from the lead.
export function contactsNote(payload: LeadPayload, hints: ThreadHints): string | undefined {
  const primaryEmail = payload.email?.toLowerCase();
  const primaryMobile = payload.mobile ? digitsOf(payload.mobile) : undefined;
  const emails = hints.outsideParticipants
    .filter((p) => p.email !== primaryEmail)
    .map((p) => (p.name ? `${p.name} <${p.email}>` : p.email));
  const phones = hints.phoneLines.filter((line) => !primaryMobile || !digitsOf(line).includes(primaryMobile));
  const all = [...emails, ...phones].slice(0, MAX_OTHER_CONTACTS);
  return all.length ? `Other contacts: ${all.join("; ")}` : undefined;
}

// Throws AiUnavailableError when every model failed or OpenAI refused the key or credit.
export async function extract(mail: Mail, reference: Reference, options: ExtractOptions): Promise<Extracted> {
  const system = systemMessage(getEnv().COMPANY_NAME, reference);
  return run(system, [{ role: "user", content: buildUserMessage(mail, options) }], options, mail.id);
}

// Sends a failed code check back to the model as one more turn; the cached prefix keeps this cheap.
export async function refine(previous: Extracted, problem: string): Promise<Extracted> {
  const feedback = `Our code check rejected that answer: ${problem}. Fix only what this affects, keep everything else, and reply with the full JSON again.`;
  return run(previous.system, [...previous.messages, { role: "user", content: feedback }], previous.options, previous.messageId);
}
