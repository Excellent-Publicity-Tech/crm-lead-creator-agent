import { createLead, findChannel, getReference, type Channel, type CreateResult, type LeadPayload, type Reference } from "./crm.js";
import { getEnv } from "./env.js";
import { buildUserMessage, contactsNote, extract, recipientAssignees, refine, refitToReference, unknownColleagues, type ExtractResult } from "./extract.js";
import * as gmail from "./gmail.js";
import { hasClientMobile, pickClientImages, readClientImages } from "./images.js";
import { dumpToFile, log } from "./log.js";
import { isSenderAuthenticated, searchableText, type Mail } from "./mail.js";
import { FREE_MAIL, splitMessages, threadHints } from "./thread.js";
import { validate } from "./validate.js";

export type Draft = { ok: true; payload: LeadPayload } | { ok: false; reason: string; draft?: LeadPayload };

export type Outcome = "done" | "review" | "ignored" | "skipped";

const STALE_REASON = /^Unknown salesperson/;

// Company name the CRM never matches to a client, for enquiries from a personal address that name no company.
export const NO_COMPANY = "Not given";

// The CRM channel rule this mail matches, by its From address and subject as received.
export const channelOf = (mail: Mail, reference: Reference): Channel | undefined => findChannel(mail.from, mail.subject, reference.channels);

// To: salespeople, minus our own addresses (sender, intake mailbox, lead generator).
function toAssignees(mail: Mail, reference: Reference): string[] {
  const env = getEnv();
  return recipientAssignees(mail, reference, [mail.from, env.INTAKE_MAILBOX, env.LEAD_GENERATOR_EMAIL]);
}

// Re-fetches the CRM lists unless this copy was fetched just now.
async function refreshed(reference: Reference, mailId: string, why: string): Promise<Reference> {
  if (Date.now() - (reference.fetchedAt ?? 0) < 2000) return reference;
  log.info({ messageId: mailId, why }, "crm reference refreshed");
  return getReference(0);
}

// Every domain that is ours: configured INTERNAL_DOMAINS plus the domains of our own known addresses and CRM users.
export function ourDomains(reference: Reference): string[] {
  const env = getEnv();
  const addresses = [env.INTAKE_MAILBOX, env.LEAD_GENERATOR_EMAIL, ...env.ALLOWED_SENDERS, ...reference.users.map((u) => u.email)];
  return [...new Set([...env.INTERNAL_DOMAINS.map((d) => d.toLowerCase()), ...addresses.map((a) => a.split("@")[1] ?? "")])].filter(Boolean);
}

// Validation failures the model can fix itself when told what was wrong.
const FIXABLE_REASON = /^Unknown salesperson|does not appear in the mail|not a valid|one of our own|No client company name/;

// AI extraction followed by code validation; shared with scripts/dry-run.ts and scripts/try-examples.ts.
// A cached reference that misses a new CRM user or service is refreshed once; a fixable check failure goes back to the AI once.
// instructions: a reviewer's reply about this mail, which may correct fields and replaces the To: assignees when it names salespeople.
export async function draftLead(mail: Mail, cached: Reference, instructions?: string): Promise<Draft> {
  const env = getEnv();
  const exclude = [mail.from, env.INTAKE_MAILBOX, env.LEAD_GENERATOR_EMAIL];
  const internal = [env.INTAKE_MAILBOX, env.LEAD_GENERATOR_EMAIL, ...env.ALLOWED_SENDERS];

  let reference = cached;
  const unknown = unknownColleagues(mail, reference, internal, exclude);
  if (unknown.length) reference = await refreshed(reference, mail.id, `To: has unknown colleagues ${unknown.join(", ")}`);

  // The matched rule's salespeople replace the To: line; with none, To: salespeople are used.
  const channel = channelOf(mail, reference);
  const assignees = channel?.salesPersonEmails.length ? channel.salesPersonEmails : recipientAssignees(mail, reference, exclude);
  const hints = threadHints(mail, ourDomains(reference), env.COMPANY_NAME);
  if (env.READ_SIGNATURE_IMAGES && mail.images.length && !hasClientMobile(hints)) {
    const imageNotes = await readClientImages(mail, hints);
    if (env.DEBUG_DUMP) {
      const { picked, skipped } = pickClientImages(mail, hints);
      const shown = picked.map((p) => ({ cid: p.cid, author: p.author, size: p.size }));
      await dumpToFile(mail.id, "Signature images", JSON.stringify({ picked: shown, skipped, imageNotes }, null, 2));
    }
    if (imageNotes.length) mail = { ...mail, imageNotes };
  }
  const options = { assignees, hints, ...(channel ? { channel } : {}), ...(instructions ? { instructions } : {}) };
  if (env.DEBUG_DUMP) await dumpToFile(mail.id, "AI input (per-mail part; system prompt and CRM lists come before it)", buildUserMessage(mail, options));
  let extracted = await extract(mail, reference, options);
  if (env.DEBUG_DUMP) await dumpToFile(mail.id, "AI result", JSON.stringify(extracted.result, null, 2));

  const mailText = instructions ? `${searchableText(mail)}\n${instructions}` : searchableText(mail);
  const check = (payload: LeadPayload, ref: Reference) => {
    const p = { ...payload };
    const personal = FREE_MAIL.has(p.email?.split("@")[1]?.toLowerCase() ?? "");
    if (!p.companyName.trim()) p.companyName = hints.companyGuess ?? (personal ? NO_COMPANY : "");
    return validate(p, ref, mailText, internal, {
      ourDomains: hints.ourDomains,
      ourPhones: hints.ourPhones,
      ourAddresses: hints.ourPeople.map((x) => x.email),
      stem: hints.stem,
    });
  };

  const validated = async (result: ExtractResult): Promise<Draft> => {
    if (!result.ok) return result;
    let checked = check(result.payload, reference);
    const unknown = checked.ok ? [...checked.unknownServices, ...checked.unknownSalespeople] : [];
    const stale = checked.ok ? unknown.length > 0 : STALE_REASON.test(checked.reason);
    if (stale) {
      const why = checked.ok ? `Unknown service or salesperson: ${unknown.join(", ")}` : checked.reason;
      const fresh = await refreshed(reference, mail.id, why);
      if (fresh !== reference) {
        reference = fresh;
        checked = check(result.payload, reference);
      }
    }
    if (!checked.ok) return { ok: false, reason: checked.reason, draft: result.payload };
    if (checked.dropped.length || checked.unknownSalespeople.length) {
      log.info({ messageId: mail.id, dropped: checked.dropped, unknownSalespeople: checked.unknownSalespeople }, "details left out of the lead");
    }
    return { ok: true, payload: checked.payload };
  };

  let draft = await validated(extracted.result);
  if (!draft.ok && extracted.result.ok && FIXABLE_REASON.test(draft.reason)) {
    log.info({ messageId: mail.id, reason: draft.reason }, "asking the AI to fix a failed check");
    extracted = await refine(extracted, draft.reason);
    draft = await validated(extracted.result);
  }
  if (draft.ok) {
    const { payload } = draft;
    payload.externalRef = mail.id;
    const headerName = hints.outsideParticipants.find((p) => p.email === payload.email)?.name;
    if (!payload.contactName && headerName) payload.contactName = headerName;
    const others = contactsNote(draft.payload, hints);
    if (others) draft.payload.notes = [draft.payload.notes, others].filter(Boolean).join("\n");
  }
  if (env.DEBUG_DUMP) await dumpToFile(mail.id, "Validation", JSON.stringify(draft, null, 2));
  return draft;
}

// DEBUG_DUMP: the parsed mail as the service sees it, written to a temp file whose path goes to the console.
async function dumpMail(mail: Mail): Promise<void> {
  const text = [
    `Gmail id:   ${mail.id}  (thread ${mail.threadId})`,
    `Labels:     ${mail.labelIds.join(", ")}`,
    `From:       ${mail.fromHeader}`,
    `To:         ${mail.to.join(", ")}`,
    `Cc:         ${mail.cc.join(", ")}`,
    `Delivered:  ${mail.deliveredTo}`,
    `Subject:    ${mail.subject}`,
    `Date:       ${mail.date}`,
    `Auth:       ${mail.authResults.join("\n            ") || "(no Authentication-Results header)"}`,
    `Body chars: ${mail.body.length}`,
    "",
    mail.body,
  ].join("\n");
  const file = await dumpToFile(mail.id, "Mail received", text);
  console.log(`[debug] mail ${mail.id} "${mail.subject}" from ${mail.from} → ${file}`);
}

// True when SECRET_INTAKE_ADDRESS received the mail as a Bcc (delivered to it, but not listed in To or Cc).
export function bccToSecret(mail: Mail): boolean {
  const secret = getEnv().SECRET_INTAKE_ADDRESS;
  return !!secret && mail.deliveredTo === secret && !mail.to.includes(secret) && !mail.cc.includes(secret);
}

// Allowed senders plus the lead generator, whose replies to review mails carry instructions.
function trustedSenders(): string[] {
  const env = getEnv();
  return [...env.ALLOWED_SENDERS, env.LEAD_GENERATOR_EMAIL];
}

// Bcc to the secret address passes from any sender; otherwise the sender must be trusted or match a CRM channel rule, and be authenticated.
export function senderCheck(mail: Mail, channels: Channel[] = []): string | undefined {
  if (bccToSecret(mail)) return undefined;
  const secret = getEnv().SECRET_INTAKE_ADDRESS;
  const inToOrCc = !!secret && [...mail.to, ...mail.cc].includes(secret);
  const known = trustedSenders().includes(mail.from) || !!findChannel(mail.from, mail.subject, channels);
  if (!known) return inToOrCc ? "secret address must be in Bcc" : "sender not on the allowlist";
  if (!isSenderAuthenticated(mail)) return "sender failed DMARC/SPF+DKIM";
  return undefined;
}

export type ReviewReply = { originId: string; original: Mail; instructions: string };

// The reviewer's own words: the newest part of the reply, without the quoted review mail below it.
export function reviewerText(body: string, from: string): string {
  const newest = splitMessages(body, from)[0]?.text ?? body;
  return (newest.split(/^-{5,}\s*Forwarded message/im)[0] ?? "").trim().slice(0, 3000);
}

// A trusted, authenticated reply in the thread of one of our review mails; resolves the inquiry it is about.
export async function reviewReply(mail: Mail): Promise<ReviewReply | undefined> {
  if (bccToSecret(mail) || !trustedSenders().includes(mail.from) || !isSenderAuthenticated(mail)) return undefined;
  const originId = await gmail.reviewOrigin(mail);
  if (!originId) return undefined;
  const instructions = reviewerText(mail.body, mail.from);
  if (!instructions) return undefined;
  return { originId, original: await gmail.getMail(originId), instructions };
}

// CRM users worth suggesting when the reviewer named a salesperson the CRM doesn't know.
function salespersonHint(reason: string, reference: Reference): string {
  if (!/salesperson/i.test(reason)) return "";
  const named = reason.match(/^Unknown salesperson: (.+)$/)?.[1] ?? "";
  const tokens = (named.split("@")[0] ?? "").toLowerCase().split(/[._\s-]+/).filter((t) => t.length > 2);
  const close = reference.users.filter((u) => tokens.some((t) => `${u.name} ${u.email}`.toLowerCase().includes(t)));
  const list = (close.length ? close : reference.users).slice(0, 40).map((u) => `- ${u.name} <${u.email}>`);
  return [`${close.length ? "Closest CRM salespeople" : "CRM salespeople"}:`, ...list].join("\n");
}

// Answers the reviewer in their own thread, so they can reply again with corrected instructions.
async function answerReviewer(mail: Mail, reply: ReviewReply, reason: string, reference: Reference, draft?: LeadPayload): Promise<void> {
  const hint = salespersonHint(reason, reference);
  const text = [
    "I couldn't create this lead from your instructions.",
    `Reason: ${reason}`,
    ...(hint ? [hint] : []),
    "Reply to this mail with corrected instructions and I'll try again.",
    ...(draft ? [`Draft I would have created:\n${JSON.stringify(draft, null, 2)}`] : []),
  ].join("\n\n");
  await gmail.replyInThread(mail, text, reply.originId);
  await gmail.addLabel(mail.id, gmail.REVIEW);
}

// CRM codes meaning our copy of its lists is stale: refetch, refit the payload and retry once.
const STALE_CODES = new Set(["UNKNOWN_CHANNEL", "UNKNOWN_SERVICE", "UNKNOWN_SALESPERSON"]);

// Creates the lead; a stale-name refusal is retried once against fresh CRM lists. original: the inquiry the lead is about.
async function submit(original: Mail, payload: LeadPayload, keepSalespeople: boolean): Promise<CreateResult> {
  const first = await createLead(payload);
  if (first.kind !== "rejected" || !first.code || !STALE_CODES.has(first.code)) return first;
  const reference = await getReference(0);
  const refit = refitToReference(payload, channelOf(original, reference), toAssignees(original, reference), reference, keepSalespeople);
  log.info({ messageId: original.id, code: first.code, reason: first.error, retry: !!refit }, "crm reference refreshed after refusal");
  return refit ? createLead(refit) : first;
}

// A reviewer's reply: re-extract the original inquiry with their instructions, then create or answer them.
async function processReviewReply(mail: Mail, reply: ReviewReply, reference: Reference): Promise<Outcome> {
  const env = getEnv();
  const ctx = { messageId: mail.id, originId: reply.originId, dryRun: env.DRY_RUN };
  if (env.DEBUG_DUMP) await dumpToFile(mail.id, "Reviewer instructions", reply.instructions);
  const draft = await draftLead(reply.original, reference, reply.instructions);

  if (!draft.ok) {
    log.info({ ...ctx, outcome: "review", reason: draft.reason }, "reviewer instructions could not be applied");
    if (!env.DRY_RUN) await answerReviewer(mail, reply, draft.reason, reference, draft.draft);
    return "review";
  }
  if (env.DRY_RUN) {
    log.info({ ...ctx, outcome: "done", payload: draft.payload }, "dry run: lead from review not created");
    return "done";
  }

  const result = await submit(reply.original, draft.payload, true);
  if (result.kind === "rejected") {
    log.info({ ...ctx, outcome: "review", reason: result.error, code: result.code, status: result.status }, "CRM refused lead from review");
    await answerReviewer(mail, reply, result.error, reference, draft.payload);
    return "review";
  }

  await gmail.addLabel(reply.originId, gmail.DONE);
  await gmail.addLabel(mail.id, gmail.DONE);
  const done = { ...ctx, outcome: "done", leadId: result.leadId, client: result.client, salesPersons: result.salesPersons, channel: draft.payload.channel };
  log.info(done, result.existing ? "lead from review already existed" : "lead created from review");
  return "done";
}

async function review(mail: Mail, reason: string, draft?: LeadPayload): Promise<void> {
  const env = getEnv();
  const note = [
    "Couldn't create this lead automatically.",
    `Reason: ${reason}`,
    ...(draft ? ["", "Draft payload (check before reusing):", JSON.stringify(draft, null, 2)] : []),
  ].join("\n");
  await gmail.forward(mail, env.LEAD_GENERATOR_EMAIL, note);
  await gmail.addLabel(mail.id, gmail.REVIEW);
}

// Runs one message through the pipeline; the outcome label is applied last so a crash means a retry.
export async function processMessage(id: string): Promise<Outcome> {
  const env = getEnv();
  const mail = await gmail.getMail(id);
  const ctx = { messageId: id, dryRun: env.DRY_RUN };
  if (gmail.hasOutcomeLabel(mail)) return "skipped";
  if (env.DEBUG_DUMP) await dumpMail(mail);

  const reference = await getReference();
  const rejected = senderCheck(mail, reference.channels);
  if (env.DEBUG_DUMP) await dumpToFile(id, "Sender check", rejected ?? (bccToSecret(mail) ? "passed (Bcc to secret address)" : "passed (allowed sender or channel rule, authenticated)"));
  if (rejected) {
    log.info({ ...ctx, outcome: "ignored", reason: rejected }, "mail ignored");
    if (!env.DRY_RUN) await gmail.addLabel(id, gmail.IGNORED);
    return "ignored";
  }

  const reply = await reviewReply(mail);
  if (reply) return processReviewReply(mail, reply, reference);
  const draft = await draftLead(mail, reference);

  if (!draft.ok) {
    log.info({ ...ctx, outcome: "review", reason: draft.reason, draft: draft.draft }, "mail sent to review");
    if (!env.DRY_RUN) await review(mail, draft.reason, draft.draft);
    return "review";
  }

  if (env.DRY_RUN) {
    log.info({ ...ctx, outcome: "done", payload: draft.payload }, "dry run: lead not created");
    return "done";
  }

  const result = await submit(mail, draft.payload, false);
  if (result.kind === "rejected") {
    log.info({ ...ctx, outcome: "review", reason: result.error, code: result.code, status: result.status }, "CRM refused lead");
    await review(mail, result.error, draft.payload);
    return "review";
  }

  // No mail on success: the CRM itself notifies the assigned salespeople. existing: an earlier run already created it.
  await gmail.addLabel(id, gmail.DONE);
  const done = { ...ctx, outcome: "done", leadId: result.leadId, client: result.client, salesPersons: result.salesPersons, channel: draft.payload.channel };
  log.info(done, result.existing ? "lead already existed" : "lead created");
  return "done";
}
