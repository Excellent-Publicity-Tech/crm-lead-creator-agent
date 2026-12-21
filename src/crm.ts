import { getEnv } from "./env.js";

export type User = { name: string; email: string };

// A CRM channel rule: how to recognise a channel's mail and what its lead gets.
export type Channel = {
  name: string;
  priority: number;
  match: { fromEmail: string | null; fromDomain: string | null; subjectContains: string[] | null };
  source: string;
  services: string[];
  salesPersonEmails: string[];
};

export type Reference = { users: User[]; services: string[]; sources: string[]; channels: Channel[]; fetchedAt?: number };

export type LeadPayload = {
  companyName: string;
  email?: string;
  mobile?: string;
  mobileCountryCode?: string;
  contactName?: string;
  designation?: string;
  city?: string;
  budget?: string;
  notes?: string;
  source: string;
  services?: string[];
  salesPersonEmails: string[];
  channel?: string;
  externalRef?: string;
  notificationService?: boolean;
};

// existing: the CRM already had a lead with this externalRef and created nothing.
export type CreateResult =
  | { kind: "created"; leadId: number; client: string; salesPersons: string[]; existing: boolean }
  | { kind: "rejected"; status: number; code?: string; error: string };

// Our fault, not the mail's (auth, CRM down, network): the mail is left for the next run.
export class CrmUnavailableError extends Error {}

const REFERENCE_TTL_MS = 5 * 60 * 1000;
let referenceCache: { at: number; value: Reference } | undefined;

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const env = getEnv();
  let res: Response;
  try {
    res = await fetch(`${env.CRM_URL}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${env.LEAD_IMPORT_API_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new CrmUnavailableError(`CRM request failed: ${(err as Error).message}`);
  }
  const body: unknown = await res.json().catch(() => undefined);
  return { status: res.status, body };
}

function errorText(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | undefined)?.error;
  return typeof error === "string" ? error : undefined;
}

function errorCode(body: unknown): string | undefined {
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

type ReferenceBody = {
  data?: {
    salesPersons?: string[];
    services?: { name: string }[];
    users?: User[];
    sources?: { name: string }[];
    channels?: Partial<Channel>[];
  };
};

const lowerList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim().toLowerCase()).filter(Boolean) : []);
const textList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean) : []);
const lowerOrNull = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null);

// Normalises one channel rule; a rule without a name, source or sender condition is dropped.
function toChannel(raw: Partial<Channel>): Channel | undefined {
  const fromEmail = lowerOrNull(raw.match?.fromEmail);
  const fromDomain = lowerOrNull(raw.match?.fromDomain)?.replace(/^@/, "") ?? null;
  const phrases = lowerList(raw.match?.subjectContains);
  if (typeof raw.name !== "string" || !raw.name.trim() || typeof raw.source !== "string" || (!fromEmail && !fromDomain)) return undefined;
  return {
    name: raw.name.trim(),
    priority: typeof raw.priority === "number" ? raw.priority : Number.MAX_SAFE_INTEGER,
    match: { fromEmail, fromDomain, subjectContains: phrases.length ? phrases : null },
    source: raw.source,
    services: textList(raw.services),
    salesPersonEmails: lowerList(raw.salesPersonEmails),
  };
}

// Builds the reference lists, falling back to salesPersons emails when the CRM has no users list yet.
export function toReference(body: ReferenceBody): Reference {
  const data = body.data ?? {};
  const users = data.users?.length
    ? data.users.map((u) => ({ name: u.name, email: u.email.toLowerCase() }))
    : (data.salesPersons ?? []).map((email) => ({ name: email.split("@")[0] ?? email, email: email.toLowerCase() }));
  const services = (data.services ?? []).map((s) => s.name);
  const sources = (data.sources ?? []).map((s) => s.name);
  const channels = (data.channels ?? []).map(toChannel).filter((c): c is Channel => !!c).sort((a, b) => a.priority - b.priority);
  return { users, services, sources, channels };
}

// The first rule (in priority order) whose sender and subject conditions all hold; null conditions are skipped.
export function findChannel(sender: string, subject: string, channels: Channel[]): Channel | undefined {
  const from = sender.trim().toLowerCase();
  const domain = from.split("@")[1] ?? "";
  const subj = subject.toLowerCase();
  return channels.find(({ match: m }) => {
    if (!m.fromEmail && !m.fromDomain) return false;
    if (m.fromEmail && m.fromEmail !== from) return false;
    if (m.fromDomain && m.fromDomain !== domain) return false;
    return !m.subjectContains || m.subjectContains.every((p) => subj.includes(p));
  });
}

// Cached for 5 minutes; pass maxAgeMs = 0 to force a fresh fetch.
export async function getReference(maxAgeMs = REFERENCE_TTL_MS): Promise<Reference> {
  if (referenceCache && Date.now() - referenceCache.at < maxAgeMs) return referenceCache.value;
  const { status, body } = await call("/api/leads/bulk-create/reference");
  if (status !== 200) {
    throw new CrmUnavailableError(`CRM reference returned ${status}: ${errorText(body) ?? "no error message"}`);
  }
  const at = Date.now();
  const value = { ...toReference(body as ReferenceBody), fetchedAt: at };
  if (!value.users.length) throw new CrmUnavailableError("CRM reference has no users");
  referenceCache = { at, value };
  return value;
}

export async function createLead(payload: LeadPayload): Promise<CreateResult> {
  const { status, body } = await call("/api/leads/bulk-create", { method: "POST", body: JSON.stringify(payload) });

  if (status === 201 || status === 200) {
    const data = (body as { data?: { leadId?: number; client?: string; salesPersons?: string[]; existing?: boolean } }).data ?? {};
    if (typeof data.leadId !== "number") throw new CrmUnavailableError(`CRM ${status} response had no leadId`);
    const existing = status === 200 || data.existing === true;
    return { kind: "created", leadId: data.leadId, client: data.client ?? "", salesPersons: data.salesPersons ?? [], existing };
  }
  if (status === 400) {
    const code = errorCode(body);
    return { kind: "rejected", status, ...(code ? { code } : {}), error: errorText(body) ?? "CRM refused the lead (400)" };
  }
  throw new CrmUnavailableError(`CRM create returned ${status}: ${errorText(body) ?? "no error message"}`);
}
