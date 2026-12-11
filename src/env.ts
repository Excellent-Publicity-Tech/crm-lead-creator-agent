import { z } from "zod";

const list = z.string().transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
const emailList = list.transform((xs) => xs.map((x) => x.toLowerCase())).pipe(z.array(z.email()).min(1));
const email = z.email().transform((e) => e.toLowerCase());
const optionalList = z
  .string()
  .optional()
  .transform((s) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean));
const bool = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),

  INTAKE_MAILBOX: email,
  COMPANY_NAME: z.string().min(1).default("Excellent Publicity"),

  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GMAIL_REFRESH_TOKEN: z.string().min(1),
  GMAIL_INTAKE_LABEL: z.string().min(1).default("Lead-Intake"),
  GMAIL_PUBSUB_TOPIC: z.string().regex(/^projects\/[^/]+\/topics\/[^/]+$/),
  PUBSUB_AUDIENCE: z.url(),
  PUBSUB_SERVICE_ACCOUNT: z.email(),

  OPENAI_API_KEY: z.string().min(1),
  AI_MODEL: z.string().min(1).default("gpt-5.4-mini"),
  AI_FALLBACK_MODELS: z
    .string()
    .default("gpt-5.4-nano")
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)),
  AI_REPAIR_MODEL: z.string().min(1).default("gpt-5.4-nano"),
  AI_REASONING: z.enum(["none", "minimal", "low", "medium", "high"]).default("low"),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(3000),

  CRM_URL: z.url().transform((u) => u.replace(/\/+$/, "")),
  LEAD_IMPORT_API_KEY: z.string().min(1),

  // Optional extra domains that are always ours; most are learned per thread (see threadHints).
  INTERNAL_DOMAINS: optionalList,
  ALLOWED_SENDERS: emailList,
  // Optional; mail Bcc'd to this address is accepted from any sender.
  SECRET_INTAKE_ADDRESS: z.preprocess((v) => (v === "" ? undefined : v), email.optional()),
  LEAD_GENERATOR_EMAIL: email,

  ALERT_EMAIL: emailList,
  ALERT_THROTTLE_MINUTES: z.coerce.number().int().min(0).default(60),
  // Optional Gmail SMTP sign-in for alerts when the Gmail API fails; the email defaults to INTAKE_MAILBOX.
  ALERT_SMTP_EMAIL: z.preprocess((v) => (v === "" ? undefined : v), email.optional()),
  ALERT_SMTP_APP_PASSWORD: z.preprocess(
    (v) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, "") : undefined),
    z.string().min(1).optional(),
  ),

  SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(10),
  DRY_RUN: bool,
  DEBUG_DUMP: bool,
  // Read the client's signature images when their text gives no mobile.
  READ_SIGNATURE_IMAGES: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
}).superRefine((env, ctx) => {
  if (env.SECRET_INTAKE_ADDRESS === env.INTAKE_MAILBOX) {
    ctx.addIssue({ code: "custom", path: ["SECRET_INTAKE_ADDRESS"], message: "must differ from INTAKE_MAILBOX" });
  }
});

export type Env = z.infer<typeof schema>;

// Lists every missing or malformed variable; values are never included, since many are secrets.
export class EnvError extends Error {
  constructor(
    readonly missing: string[],
    readonly invalid: string[],
  ) {
    const parts = [
      ...(missing.length ? [`missing: ${missing.join(", ")}`] : []),
      ...(invalid.length ? [`invalid: ${invalid.join("; ")}`] : []),
    ];
    super(`Environment is not valid (${parts.join(" | ")}). Compare .env with example.env.`);
    this.name = "EnvError";
  }
}

let cached: Env | undefined;

// Parses process.env once; throws EnvError naming every missing or malformed variable.
export function getEnv(): Env {
  if (cached) return cached;
  const result = schema.safeParse(process.env);
  if (!result.success) {
    const missing: string[] = [];
    const invalid: string[] = [];
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? "environment");
      const empty = !process.env[key]?.trim();
      if (empty) missing.push(issue.code === "custom" ? `${key} (${issue.message})` : key);
      else invalid.push(`${key} (${issue.message})`);
    }
    throw new EnvError(missing, invalid);
  }
  cached = result.data;
  return cached;
}
