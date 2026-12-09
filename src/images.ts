import { createHash } from "node:crypto";
import { z } from "zod";
import { AiUnavailableError, chat } from "./ai.js";
import { getAttachment } from "./gmail.js";
import { errInfo, log } from "./log.js";
import { htmlToText, type ImageNote, type InlineImage, type Mail } from "./mail.js";
import { isOurPerson, phonesIn, splitMessages, type ThreadHints } from "./thread.js";

const MAX_READS = 3;
const MAX_DOWNLOADS = 6;
const MIN_BYTES = 2_000;
const MAX_BYTES = 1_500_000;
const PICTURE = /^image\/(png|jpe?g|gif|webp)$/i;
const SOCIAL = /facebook|linkedin|instagram|twitter|youtube|whatsapp|tiktok|x-logo/i;
const MOBILE_LABEL = /\bmob(ile)?\b|\bcell\b|\(m\)|\bm\s*[:.]/i;

export type PickedImage = InlineImage & { author: string };
export type ImagePick = { picked: PickedImage[]; skipped: { cid: string; why: string }[] };

// Where each inline image appears: the author of every message that shows it, and its alt text.
// HTML is used when present (its <img src="cid:…"> tags say exactly where); otherwise Outlook-style "[cid:…]" in plain text.
export function locateImages(mail: Mail): { owners: Map<string, string[]>; alts: Map<string, string> } {
  const alts = new Map<string, string>();
  const located = mail.html
    ? htmlToText(
        mail.html.replace(/<img\b[^>]*>/gi, (tag) => {
          const cid = tag.match(/src\s*=\s*["']?cid:([^"'\s>]+)/i)?.[1]?.toLowerCase();
          if (!cid) return " ";
          const alt = tag.match(/alt\s*=\s*["']([^"']*)["']/i)?.[1];
          if (alt && !alts.has(cid)) alts.set(cid, alt);
          return ` [cid:${cid}] `;
        }),
      )
    : mail.body;
  const owners = new Map<string, string[]>();
  for (const s of splitMessages(located, mail.from)) {
    for (const m of s.text.matchAll(/\[cid:([^\]\s]+)\]/gi)) {
      const cid = (m[1] ?? "").toLowerCase();
      owners.set(cid, [...(owners.get(cid) ?? []), s.author]);
    }
  }
  return { owners, alts };
}

// The client's own inline images, each cid once: main client first, then by where they first appear (newest message first).
export function pickClientImages(mail: Mail, hints: ThreadHints): ImagePick {
  const { owners, alts } = locateImages(mail);
  const order = [...owners.keys()];
  const rank = new Map(hints.outsideParticipants.map((p, i) => [p.email, i]));
  const picked: PickedImage[] = [];
  const skipped: { cid: string; why: string }[] = [];
  const seen = new Set<string>();

  for (const image of mail.images) {
    const cid = image.cid.toLowerCase();
    const authors = owners.get(cid) ?? [];
    const label = `${alts.get(cid) ?? ""} ${image.filename}`;
    const why = seen.has(cid)
      ? "duplicate"
      : !authors.length
        ? "not shown in any message"
        : authors.some((a) => isOurPerson(a, hints))
          ? "in one of our messages"
          : hints.stem && label.toLowerCase().replace(/[^a-z0-9]/g, "").includes(hints.stem)
            ? "our signature image"
            : SOCIAL.test(label)
              ? "social icon"
              : !PICTURE.test(image.mimeType)
                ? "not a picture"
                : image.size < MIN_BYTES
                  ? "too small"
                  : image.size > MAX_BYTES
                    ? "too large"
                    : undefined;
    seen.add(cid);
    if (why) skipped.push({ cid: image.cid, why });
    else picked.push({ ...image, author: authors[0] ?? "" });
  }

  const score = (p: PickedImage) => rank.get(p.author) ?? hints.outsideParticipants.length;
  picked.sort((a, b) => score(a) - score(b) || order.indexOf(a.cid.toLowerCase()) - order.indexOf(b.cid.toLowerCase()));
  return { picked, skipped };
}

// True when the client's text already gives a mobile: a labelled mobile line, or an Indian mobile number.
export function hasClientMobile(hints: ThreadHints): boolean {
  return hints.phoneLines.some((line) => MOBILE_LABEL.test(line) || phonesIn(line).some((p) => /^[6-9]\d{9}$/.test(p.replace(/\D/g, "").slice(-10))));
}

const ImageText = z.strictObject({ text: z.string().nullable().describe("All text in the image, line by line; null if there is none.") });

const IMAGE_SYSTEM =
  "You read one image from an email signature. Transcribe all text in it exactly as written: names, titles, company, " +
  "phone numbers, emails, addresses, websites. Keep each line on its own line. Never guess unreadable characters. " +
  "If the image has no text (a logo or photo only), return null.";

async function readImageText(bytes: Buffer, mimeType: string, messageId: string): Promise<string | undefined> {
  const answer = await chat({
    system: IMAGE_SYSTEM,
    schema: ImageText,
    schemaName: "image_text",
    messageId,
    messages: [{ role: "user", content: [{ type: "input_image", image_url: `data:${mimeType};base64,${bytes.toString("base64")}`, detail: "high" }] }],
  });
  try {
    const parsed = ImageText.safeParse(JSON.parse(answer.text));
    return parsed.success ? parsed.data.text?.trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

// Reads the client's signature images, one image per call, and stops once a phone number is found.
// Identical pictures under different cids are read once; any error skips the image without failing the lead.
export async function readClientImages(mail: Mail, hints: ThreadHints): Promise<ImageNote[]> {
  const { picked } = pickClientImages(mail, hints);
  const names = new Map(hints.outsideParticipants.map((p) => [p.email, p.name]));
  const hashes = new Set<string>();
  const notes: ImageNote[] = [];
  let reads = 0;

  for (const image of picked.slice(0, MAX_DOWNLOADS)) {
    if (reads >= MAX_READS) break;
    try {
      const bytes = image.data
        ? Buffer.from(image.data, "base64url")
        : image.attachmentId
          ? await getAttachment(mail.id, image.attachmentId)
          : undefined;
      if (!bytes?.length) continue;
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hashes.has(hash)) continue;
      hashes.add(hash);

      reads++;
      const text = await readImageText(bytes, image.mimeType, mail.id);
      log.info({ messageId: mail.id, cid: image.cid, author: image.author, found: !!text }, "signature image read");
      if (!text) continue;
      const name = names.get(image.author);
      notes.push({ author: image.author, ...(name ? { name } : {}), text });
      if (text.split("\n").some((line) => phonesIn(line).length)) break;
    } catch (err) {
      log.warn({ messageId: mail.id, cid: image.cid, err: errInfo(err) }, "signature image skipped");
      if (err instanceof AiUnavailableError) break;
    }
  }
  return notes;
}
