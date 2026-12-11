import type { Transporter } from "nodemailer";
import { getEnv } from "./env.js";
import { isTokenRevoked, sendMail } from "./gmail.js";
import { errInfo, log } from "./log.js";

export type Stage = "AI" | "CRM" | "Gmail" | "Boot" | "Watch" | "Processing" | "Crash";

export type AlertDetails = {
  stage: Stage;
  summary: string;
  error?: unknown;
  messageId?: string;
  mailSubject?: string;
  extra?: Record<string, unknown>;
};

const lastSent = new Map<string, { at: number; suppressed: number }>();
let muted = false;
let smtp: Transporter | undefined;

// For local scripts (dry-run, try-examples): alerts are printed instead of emailed.
export function muteAlerts(): void {
  muted = true;
}

// Sends through Gmail SMTP with an app password, which keeps working when the OAuth refresh token does not.
async function sendSmtp(to: string[], subject: string, text: string): Promise<void> {
  const env = getEnv();
  if (!env.ALERT_SMTP_APP_PASSWORD) throw new Error("ALERT_SMTP_APP_PASSWORD is not set, so there is no way to send this alert");
  const user = env.ALERT_SMTP_EMAIL ?? env.INTAKE_MAILBOX;
  // Loaded on first use so the module graph stays light.
  smtp ??= (await import("nodemailer")).createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass: env.ALERT_SMTP_APP_PASSWORD },
  });
  await smtp.sendMail({ from: user, to, subject, text });
}

// Gmail first; SMTP when Gmail fails or its token is known to be dead.
async function deliver(to: string[], subject: string, text: string, gmailUsable: boolean): Promise<string> {
  if (gmailUsable) {
    try {
      await Promise.all(to.map((addr) => sendMail(addr, subject, text)));
      return "gmail";
    } catch (gmailErr) {
      log.warn({ err: errInfo(gmailErr) }, "alert via gmail failed; trying SMTP");
    }
  }
  await sendSmtp(to, subject, text);
  return "smtp";
}

function tokenRevokedText(mailbox: string, seenWhile: string): string[] {
  return [
    `Google rejected GMAIL_REFRESH_TOKEN for ${mailbox} (invalid_grant): it expired or was revoked.`,
    "No inquiry mail is processed until it is replaced.",
    "",
    `Seen while:  ${seenWhile}`,
    "",
    "To fix:",
    `  1. In the repo with a .env holding GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, run \`npm run authorize\` and sign in as ${mailbox}.`,
    "  2. Set the printed GMAIL_REFRESH_TOKEN in the deployment's environment and redeploy.",
    "  Unprocessed mail stays unlabelled and is picked up after the restart.",
  ];
}

// Emails ALERT_EMAIL about a failure; the same stage + error is sent at most once per ALERT_THROTTLE_MINUTES.
export async function alert(details: AlertDetails): Promise<void> {
  if (muted) {
    console.log(`[alert muted] ${details.stage}: ${details.summary}${details.error ? ` (${errInfo(details.error).message})` : ""}`);
    return;
  }
  const env = getEnv();
  const err = details.error === undefined ? undefined : errInfo(details.error);
  const tokenRevoked = isTokenRevoked(details.error);
  // A dead token fails every stage at once: one shared key keeps it to one alert.
  const key = tokenRevoked ? "gmail-token-revoked" : `${details.stage}|${details.summary}|${err?.message ?? ""}`.slice(0, 500);
  const now = Date.now();
  const prev = lastSent.get(key);
  if (prev && now - prev.at < env.ALERT_THROTTLE_MINUTES * 60_000) {
    prev.suppressed++;
    return;
  }
  lastSent.set(key, { at: now, suppressed: 0 });

  const subject = tokenRevoked
    ? "[ep-lead-intake] ACTION NEEDED: Gmail refresh token expired or revoked"
    : `[ep-lead-intake] ${details.stage} failure: ${details.summary}`;
  const body = tokenRevoked
    ? tokenRevokedText(env.INTAKE_MAILBOX, `${details.stage}: ${details.summary}`)
    : [
        `ep-lead-intake hit an error on ${env.INTAKE_MAILBOX}.`,
        "",
        `What failed: ${details.stage}`,
        `Summary:     ${details.summary}`,
        ...(err ? [`Error:       ${err.name}: ${err.message}`] : []),
        ...(err?.status !== undefined ? [`Status:      ${String(err.status)}`] : []),
        ...(details.messageId ? [`Gmail id:    ${details.messageId}`] : []),
        ...(details.mailSubject ? [`Mail:        ${details.mailSubject}`] : []),
        ...Object.entries(details.extra ?? {}).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`),
      ];
  const text = [
    ...body,
    ...(prev?.suppressed ? [`(${prev.suppressed} more of the same since the last alert)`] : []),
    `Time:        ${new Date(now).toISOString()}`,
    `Dry run:     ${env.DRY_RUN}`,
    "",
    tokenRevoked ? "" : details.messageId
      ? "The mail is left unlabelled and will be retried automatically on the next sweep."
      : "Check the service logs for details.",
  ].join("\n");

  try {
    const via = await deliver(env.ALERT_EMAIL, subject, text, !tokenRevoked);
    log.info({ stage: details.stage, summary: details.summary, via }, "alert sent");
  } catch (sendErr) {
    log.error({ err: errInfo(sendErr), stage: details.stage, summary: details.summary, tokenRevoked }, "alert email failed");
  }
}
