# ep-lead-intake: how to use it

ep-lead-intake reads inquiry emails sent to one mailbox and creates the matching lead in the EP CRM. If it can't create a lead safely, it forwards the mail to the lead generator. If the service itself breaks, it emails an alert.

- [1. Day-to-day use](#1-day-to-day-use)
- [2. What happens to a mail](#2-what-happens-to-a-mail)
- [3. Setup](#3-setup)
- [4. Configuration reference](#4-configuration-reference)
- [5. AI models](#5-ai-models)
- [6. Queue and retries](#6-queue-and-retries)
- [7. Error alerts](#7-error-alerts)
- [8. Going live](#8-going-live)
- [9. Troubleshooting](#9-troubleshooting)
- [10. Logs in Grafana](#10-logs-in-grafana)

---

## 1. Day-to-day use

**Who sends:** three ways in, all working at the same time:

- the addresses in `ALLOWED_SENDERS` (for example the co-founder), as below;
- a sender that matches a **channel rule** in the CRM (§1a), if it passes DMARC (or SPF + DKIM); or
- anyone, from any address or domain (for example our outreach lookalike mailboxes), who puts the secret address `SECRET_INTAKE_ADDRESS` in **Bcc**. It must be Bcc: in To or Cc the mail is ignored. Keep the address private; if it leaks, change it in `.env` and in the Gmail filter.

```
To:   priya@excellentpublicity.com          ← salesperson to assign
Cc:   manager@excellentpublicity.com        ← copied, never assigned
Bcc:  <SECRET_INTAKE_ADDRESS>
```

**What to send:** forward the client's inquiry to the intake mailbox (`INTAKE_MAILBOX`), or Cc the mailbox on your reply. On top of the forward, write who should handle it.

### Example

```
To:      leads@excellentpublicity.com
Subject: Fwd: Radio campaign for Diwali

Priya to handle.

---------- Forwarded message ---------
From: Anita Rao <anita.rao@sunrisefoods.in>
Date: Mon, 26 Oct 2026 at 11:02
Subject: Radio campaign for Diwali

Hi, we are Sunrise Foods Pvt Ltd, Pune. We'd like to run a radio campaign
across Maharashtra in the first two weeks of November. Budget around 5 lakhs.
You can reach me at +91 98765 43210.

Anita Rao, Marketing Manager
```

Within a few seconds the lead is created in the CRM, and the mail gets the `CRM-Done` label. The service sends no confirmation mail; the CRM notifies the assigned salespeople itself. The lead created:

```json
{
  "companyName": "Sunrise Foods Pvt Ltd",
  "mobile": "9876543210",
  "mobileCountryCode": "+91",
  "contactName": "Anita Rao",
  "designation": "Marketing Manager",
  "city": "Pune",
  "budget": "5 lakhs",
  "notes": "Client: wants a radio campaign across Maharashtra, first two weeks of November (Diwali).",
  "source": "Inbound · Email marketing",
  "services": ["Radio"],
  "salesPersonEmails": ["priya@excellentpublicity.com"],
  "externalRef": "<gmail message id>"
}
```

The CRM notifies Priya through the bell and by email.

### 1a. Channels

CRM admins describe each enquiry channel (website portal, Insight Pages, GTM outreach, email marketing…) as a **channel rule** in the CRM (*Permissions → Sources & services → Channels*). The service fetches the rules with the CRM's other lists (cached 5 minutes) and applies the first rule, in the CRM's priority order, whose conditions all hold:

- the mail's **From** address equals the rule's sender email, and/or its domain equals the rule's sender domain (for a forward, From is the person who forwarded it);
- every phrase of the rule is in the subject as received, including `Fwd:`/`Re:`.

The matched rule sets the lead's **source** and **channel**. If the rule lists **salespeople**, they are assigned instead of the To: recipients (a reviewer's instructions can still override them). If it lists **services**, the lead gets exactly those, and other services the client mentioned go into the notes as "Also interested in: …". A mail that matches no rule gets source "Inbound · Email marketing" and no channel.

A platform that mails the intake mailbox directly (not with the secret address in Bcc) also needs a Gmail filter that applies `Lead-Intake` to its sender (§3).

A client on a personal address (gmail, yahoo, outlook…) who names no company gets company "Not given"; the CRM never matches that to an existing client.

### Rules for senders

| Do | Why |
|---|---|
| Put the salespeople who should own the lead in **To:** | Every To: recipient who is a CRM user is assigned (the sender, the intake mailbox and the lead generator are skipped). Cc never assigns |
| If nobody suitable is in To: (and the channel rule names no salespeople), name the owner in the text: "Priya to handle", "@Ravi" | The AI maps the name to a CRM user; without any owner the mail goes to review |
| Use a name that matches only one CRM user (use the full name if two share a first name) | A name that matches no CRM user is dropped; the lead goes to review only if no salesperson is left |
| Make sure the client's email or phone number is in the mail | The service never guesses contact details |

**Every forwarded thread becomes a lead.** The agent never judges whether a thread is worth a lead: a client who declined, has no budget now, or is only interested later is still created, with that written in the notes. The notes are a short brief of the conversation:

```
Pitch: IndiGo inflight magazine, from ₹2 lakhs.
Client: no budget this quarter, will revisit OOH in March.
Next: send rate card.
Other contacts: Anushree Merchant <anu@safeinvest.co.in>; (L) +91 261 2975089
```

The "Other contacts" line is added by code from the whole thread: every other client email and phone line, so nothing the client shared is lost. Designation, city, budget and source are fields of their own and never repeated in the brief by the agent.

A mail goes to the lead generator (`LEAD_GENERATOR_EMAIL`) only when the CRM cannot take it: no valid client contact, no CRM salesperson at all, or the CRM refused it. A refusal about an unknown channel, service or salesperson is first retried once with fresh CRM lists. A mail processed twice (for example after a crash) never makes a second lead: the CRM recognises it by its Gmail id and the mail is labelled `CRM-Done`. They receive the original mail with the reason and the AI's draft at the top. Nothing is ever dropped silently.

### Answering a review mail

The lead generator (or any allowed sender) can simply **reply to the review mail** with instructions instead of entering the lead by hand, for example:

> Make the lead anyway, they want OOH next year. Add in notes: follow up in March. Assign to Priya and Ravi.

The service links the reply to the original inquiry (through a hidden `X-EP-Review-Of` header on the review mail), reads only the reviewer's new text, and runs the original thread through the AI again with those instructions. Instructions can correct fields, add notes, and name the salespeople; if none are named, the original To: salespeople are used. The reply's own To/Cc never assign anyone.

- Lead created: the reply and the original inquiry are labelled `CRM-Done`.
- Not possible (unknown salesperson, no client contact, CRM refused it): the service **replies in the same thread** with the reason, the closest CRM salespeople when a name didn't match, and the draft. Reply again with corrected instructions.

The reply must come from `LEAD_GENERATOR_EMAIL` or an allowed sender and pass DMARC (or SPF + DKIM); the Gmail filter must label it `Lead-Intake` (§3).

The service sends mail in exactly three cases: the review forward, its replies to a reviewer, and error alerts to `ALERT_EMAIL` (§7). It never writes to the client or the original sender.

---

## 2. What happens to a mail

```
sender ──▶ INTAKE_MAILBOX ──Gmail filter──▶ label "Lead-Intake"
                                              │
             Gmail push (seconds) or sweep every SWEEP_INTERVAL_MINUTES
                                              ▼
                                    queue (oldest first, one at a time)
                                              ▼
  sender check (allowlist or channel rule + authentication, or Bcc to secret address) ─▶ AI drafts lead ─▶ checks in code ─▶ CRM create
```

Each mail ends with one Gmail label. The labels are the record of what happened; there is no database.

| Label | Meaning | Who is told |
|---|---|---|
| `CRM-Done` | Lead created | Nobody by this service; the CRM notifies the assigned salespeople |
| `CRM-Review` | Lead not created (no valid contact, no CRM salesperson, CRM refused it) | Lead generator gets the forward with the reason |
| `CRM-Ignored` | Not a Bcc to the secret address, and the sender isn't allowed, matches no channel rule, or failed authentication (DMARC/SPF/DKIM) | Nobody |
| *(no label yet)* | Not processed yet, or failed on our side (AI down, CRM down) and waiting for a retry | `ALERT_EMAIL`, if it's an error |

To have a mail processed again, remove its `CRM-…` label in Gmail. The next sweep picks it up.

**New CRM users and services.** The CRM's user and service lists are cached for 5 minutes. A salesperson or service added in the CRM inside that window still works: when a mail mentions one the cached list doesn't know, the service fetches the lists again before deciding. Only if the fresh lists don't have it either does the mail go to review.

**Checks the AI can't bypass.** Whatever the AI returns, the code refuses the lead unless:
- the client email or phone number literally appears in the mail;
- the contact isn't one of your own company's addresses;
- every salesperson is a user in the CRM;
- every service is in the CRM's service list.

---

## 3. Setup

Do this once. You need admin access to Google Workspace, a Google Cloud project, an OpenAI API account and Railway.

1. **Mailbox.** Pick the intake address, for example `leads@yourdomain.com`, and create it in Google Workspace. Put it in `INTAKE_MAILBOX`. Any address works; nothing else is hard-coded.
2. **Gmail filter.** In that mailbox: *Settings → Filters → Create filter*, set **From** to the allowed senders and the lead generator (`a@x.com OR b@x.com OR leadgen@x.com`, so replies to review mails are picked up), then choose *Apply the label* `Lead-Intake` (create the label if it doesn't exist). If you use `SECRET_INTAKE_ADDRESS`, create a second filter: leave **From**/**To** empty, put `deliveredto:<SECRET_INTAKE_ADDRESS>` in **Has the words**, and apply the same label (`deliveredto:` is what matches Bcc'd mail). The service creates `CRM-Done`, `CRM-Review` and `CRM-Ignored` itself.
3. **Google Cloud.**
   1. Enable the **Gmail API** and **Cloud Pub/Sub API**.
   2. Pub/Sub → create topic `gmail-leads`. In the topic's permissions, grant `gmail-api-push@system.gserviceaccount.com` the **Pub/Sub Publisher** role.
   3. IAM → create a service account, for example `gmail-push`.
   4. Pub/Sub → create a subscription on the topic: delivery type **Push**, endpoint `https://<your-railway-domain>/gmail/push`, **Enable authentication** with that service account, audience equal to the endpoint URL, ack deadline 30 s.
   5. OAuth consent screen: **Internal**. Credentials → create an OAuth client ID of type **Desktop app**.
4. **Refresh token.** On your machine: `cp example.env .env`, fill in `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `INTAKE_MAILBOX`, then run:
   ```
   npm install
   npm run authorize
   ```
   Open the printed URL, sign in **as the intake mailbox**, and copy the printed `GMAIL_REFRESH_TOKEN=…` line into `.env`.
5. **OpenAI.** At platform.openai.com: *API keys*, create a project key and put it in `OPENAI_API_KEY`. Under *Limits*, set a monthly usage limit and a usage alert for the project, and keep enough prepaid credit: when it runs out the service stops drafting (see §5).
6. **Railway.** Create a service from this repo with build command `npm run build`, start command `npm start`, **1 replica**, and a public domain. Paste every variable from your `.env` into *Variables* (leave out `PORT`). Start with `DRY_RUN=true`.

At startup the service checks that the Gmail token belongs to `INTAKE_MAILBOX` and creates any missing labels. It then starts watching the `Lead-Intake` label and runs a first sweep. `GET /health` returns `{"ok":true,"queue":{…}}`.

---

## 4. Configuration reference

All variables are in [example.env](../example.env), with comments.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | | `3000` | HTTP port (Railway sets it) |
| `LOG_LEVEL` | | `info` | Log verbosity |
| `INTAKE_MAILBOX` | ✓ | | Address that receives inquiries; must match the Gmail token |
| `COMPANY_NAME` | | `Excellent Publicity` | Your company, so the AI never treats it as the client |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | ✓ | | Desktop OAuth client |
| `GMAIL_REFRESH_TOKEN` | ✓ | | From `npm run authorize` |
| `GMAIL_INTAKE_LABEL` | | `Lead-Intake` | Label set by the Gmail filter |
| `GMAIL_PUBSUB_TOPIC` | ✓ | | `projects/<project>/topics/<topic>` |
| `PUBSUB_AUDIENCE` | ✓ | | Push endpoint URL |
| `PUBSUB_SERVICE_ACCOUNT` | ✓ | | Push subscription's service account email |
| `OPENAI_API_KEY` | ✓ | | OpenAI API key |
| `AI_MODEL` | | `gpt-5.4-mini` | Main model (OpenAI model id) |
| `AI_FALLBACK_MODELS` | | `gpt-5.4-nano` | Comma-separated OpenAI models, tried in order when the main model fails |
| `AI_REPAIR_MODEL` | | `gpt-5.4-nano` | Cheap model that fixes output that failed the JSON format |
| `AI_REASONING` | | `low` | Reasoning effort for reasoning models (`gpt-5*`, `o*`): `none`, `minimal`, `low`, `medium`, `high` |
| `AI_MAX_OUTPUT_TOKENS` | | `3000` | Output cap per call, reasoning included |
| `CRM_URL`, `LEAD_IMPORT_API_KEY` | ✓ | | CRM address and import key |
| `INTERNAL_DOMAINS` | | | Optional. Extra domains that are always ours. Usually left empty: see §5, "Who is us" |
| `ALLOWED_SENDERS` | ✓ | | Comma-separated senders allowed to submit inquiries |
| `SECRET_INTAKE_ADDRESS` | | | Optional, e.g. a plus address of `INTAKE_MAILBOX`. Mail that Bcc's it is accepted from any sender, without the allowlist or authentication check. Must differ from `INTAKE_MAILBOX` |
| `LEAD_GENERATOR_EMAIL` | ✓ | | Receives mail that needs a human |
| `ALERT_EMAIL` | ✓ | | Comma-separated addresses for error alerts |
| `ALERT_THROTTLE_MINUTES` | | `60` | Minimum gap between two alerts for the same error |
| `SWEEP_INTERVAL_MINUTES` | | `10` | How often the mailbox is searched for unprocessed mail |
| `DRY_RUN` | | `false` | `true`: no CRM call, labels, replies or forwards |
| `DEBUG_DUMP` | | `false` | `true`: prints each Pub/Sub push to the console and writes each fetched mail to `<temp>/ep-lead-intake/<gmail-id>.txt` (§8) |

---

## 5. AI models

The AI only reads the mail and drafts the lead. It can't create anything on its own, and every draft goes through the code checks in §2.

**The prompt is a file.** The AI's instructions are in [prompts/system.md](../prompts/system.md). It describes how a SmartLead reply thread looks, who is the client and who is us, where each field is found, what to ignore (our pitch prices, the cross-sell list, our phone numbers, Meet dial-ins), a services vocabulary (railway → Transit, cricket → Sports Marketing, …) and the notes brief format. It never asks the AI whether to create the lead. Edit it as you learn, then restart the service. `{{COMPANY_NAME}}` is filled in from the env.

**What the code does before and after the AI**, so every model gets the same help:
- **Before:** it removes duplicates and noise from the thread (repeated pitches, signatures, disclaimers, link fragments, dial-ins), usually halving it. It also adds a `<hints>` block: the outside participants (the likely client), a company guess from their domain, our phone numbers, and the client's phone lines with their labels.
- **After:** the AI returns only the lead fields (no decision), so every usable answer becomes a lead. If an email or mobile fails the checks but the other one is fine, the bad one is dropped (logged, not written in notes). A salesperson the CRM doesn't know is dropped while known ones stay. Unknown services go to notes as "Also interested in: …". Every other client email and phone line in the thread is added as "Other contacts: …". If every model returns unusable output, a minimal lead is built from the hints, with a note to complete it.

**Who is us, without a domain list.** The outreach team writes from many, changing domains, so nothing has to be listed. The code splits each thread into its messages and decides who wrote each one. An author counts as ours when:
- their domain is already known: a CRM user's domain, the sender's, or the intake mailbox's;
- their domain contains the company name (`excellentpublicityooh.com`, `…connect.com`, `…ind.in`, …); or
- their own message carries our signature line ("Excellent Publicity"), our footer ("Feel free to contact us…", "Member of BNI"), our signature image, or reads like our sales pitch.

Their domain is then treated as ours for that thread, and every phone number in their messages counts as ours. Anyone else who wrote in the thread is a client candidate. If one domain is ever misjudged, add it to `INTERNAL_DOMAINS`.

**Prompt caching.** The system prompt, the services list and the users list form the system message and are identical for every mail; the per-mail parts (assignees, hints, reviewer instructions, the thread) come after. OpenAI caches a repeated prefix of 1,024+ tokens automatically, and cached input costs a fraction of normal input. Check `tokens.cached` in the `AI answered` log line.

**Testing prompt changes:** save real threads as `.eml` files (Gmail: ⋮ → Download message) in `examples/` or any folder, optionally add the expected result to `expected.json` in that folder (key = file name without `.eml`), and run `npm run try-examples [-- <folder>]`. It runs every mail through parsing, signature images, the real AI and the checks, prints PASS/FAIL per mail and writes all results to `results.json` in the folder. It reads the CRM's users and services lists only; it creates no lead, sends no mail and applies no labels.

**OpenAI, direct.** All calls go to the OpenAI Responses API with the official `openai` SDK and `OPENAI_API_KEY`. Requests are sent with `store: false`, so OpenAI doesn't keep them, and a fixed `prompt_cache_key` for better cache hits. `AI_MODEL` is tried first, then `AI_FALLBACK_MODELS` in order:
- **Next model** on a rate limit (429), an OpenAI server error (5xx), a timeout or network error, or a 400/404 for that model (bad id, unsupported parameter). Each is logged as `AI model failed, trying the next one`.
- **Stop at once** on a bad key (401/403) or exhausted credit (429 `insufficient_quota`): another model on the same key can't succeed.

Either way, when no model answers the mail stays queued for the next sweep and an alert is sent. There is no non-OpenAI fallback: if the credit runs out, nothing is drafted until it is topped up. The SDK itself retries a failed request once with back-off before the next model is tried. `AI_REPAIR_MODEL` is called on its own, with no fallback. Model ids are listed at platform.openai.com under *Models*.

**Self-healing output.** The model is asked for strict JSON-schema output. If an answer still doesn't fit, it is fixed in steps, cheapest first:

1. **In code (free):** missing or `"null"` values, a comma string where a list is expected, unknown keys and odd casing are corrected.
2. **Repair call:** `AI_REPAIR_MODEL` gets only the broken JSON and the list of problems (not the mail), and returns corrected JSON. Up to two tries.
3. **Check feedback:** if the code checks reject a usable answer for something the model can fix (unknown salesperson, an email or phone that isn't in the mail, our own address picked as the client's), the problem is sent back as one more turn of the same conversation, which reuses the cached prefix.

If all of that fails, a minimal lead is built from the hints, or the mail goes to review.

**Privacy.** Each mail you send includes client names, emails and phone numbers. Requests go only to OpenAI, with `store: false`; check OpenAI's API data policy for your account.

---

## 6. Queue and retries

- Every Gmail push and every sweep (on startup, then every `SWEEP_INTERVAL_MINUTES`) searches the mailbox for `Lead-Intake` mail without a `CRM-…` label. The results are added to an in-memory queue.
- One worker takes mail off the queue **one at a time, oldest first**. If 20 mails arrive together, they're processed in arrival order, never in parallel.
- A mail already in the queue or being processed isn't queued twice.
- If processing fails on our side (AI down, CRM down, Gmail error), the mail stays unlabelled and the next sweep queues it again. So a failing mail is retried about every `SWEEP_INTERVAL_MINUTES`.
- The queue lives in memory. Losing it on a restart is harmless, because the startup sweep rebuilds it from Gmail.
- Run **one replica only**. Two instances would process the same mail twice.

---

## 7. Error alerts

When something fails, an email goes to every address in `ALERT_EMAIL`:

| Stage | When |
|---|---|
| `AI` | Every model failed for a mail, or a model fails for any reason other than a rate limit (bad key, model removed, provider error) |
| `CRM` | CRM unreachable, `401` (bad import key) or `5xx` |
| `Gmail` | Searching or reading the mailbox failed |
| `Watch` | Renewing the Gmail watch failed; new mail then only arrives through sweeps |
| `Boot` | The service couldn't start (for example, the token is for the wrong mailbox) |
| `Processing` / `Crash` | Any other unexpected error |

Example alert:

```
Subject: [ep-lead-intake] AI failure: a mail could not be processed

ep-lead-intake hit an error on leads@excellentpublicity.com.

What failed: AI
Summary:     a mail could not be processed
Error:       Error: Every AI model failed (gpt-5.4-mini, gpt-5.4-nano); last: ...
Gmail id:    18f3a2b4c5d6e7f8
Time:        2026-10-29T09:41:12.000Z
Dry run:     false

The mail is left unlabelled and will be retried automatically on the next sweep.
```

The same error is sent at most once per `ALERT_THROTTLE_MINUTES`; the next alert says how many repeats were held back. A failing model alone doesn't alert; the next model is tried, and an alert is sent only when every model failed, or at once when OpenAI rejects the key or the credit is exhausted.

Alerts are sent from the intake mailbox. If Gmail itself is down, the alert can't be sent and only appears in the logs. A bad environment at startup is also log-only, because the alert address is part of that environment.

---

## 8. Going live

1. **Try single mails.** With `.env` filled in locally, run `npm run dry-run -- <gmail-message-id>`. The id is the last part of the Gmail URL when the mail is open. This prints the draft and the checks, and sends nothing. Do this for 10–20 real inquiries. If drafts are wrong, adjust the prompt in `src/extract.ts`.
   To see exactly what arrives, set `DEBUG_DUMP=true` locally. Each Pub/Sub push prints to the console with its decoded `{ emailAddress, historyId }`. Each fetched mail gets a file in your temp folder (on Windows `%TEMP%ep-lead-intake<gmail-id>.txt`), with the parsed headers and body, the sender check, the exact AI input, the AI result and the validation. The console prints the file path. These files contain client data, so keep `DEBUG_DUMP=false` in production.
2. **Dry run in production.** Deploy with `DRY_RUN=true` for a few days. Compare the `dry run: lead not created` and `mail sent to review` log lines with what the lead generator entered by hand.
3. **Switch on.** Set `DRY_RUN=false`. Mail that arrived during the dry run has no labels, so the first sweep processes it for real.

---

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Startup fails with "GMAIL_REFRESH_TOKEN is for x, but INTAKE_MAILBOX is y" | Token created in the wrong Google account | Run `npm run authorize` again, signed in as `INTAKE_MAILBOX` |
| Startup fails with "Environment is not valid" | Missing or malformed variable | The log lists each one under `missing` and `invalid`; compare with `example.env` |
| Startup fails at "gmail sign-in as INTAKE_MAILBOX" with `invalid_grant` | Refresh token belongs to a different OAuth client, or was revoked | Run `npm run authorize` again signed in as `INTAKE_MAILBOX` |
| Every mail is labelled `CRM-Ignored` | Sender not in `ALLOWED_SENDERS` (and the secret address wasn't Bcc'd), or internal mail arriving without Gmail authentication results | Check the log reason. If it's "sender failed DMARC/SPF+DKIM" for internal mail, look at the mail's original headers and raise it with the developer |
| Nothing happens when mail arrives | Gmail filter didn't add `Lead-Intake`, or the Pub/Sub push isn't reaching the service | Check the label is on the mail; check the subscription's delivery errors. Sweeps still catch mail within `SWEEP_INTERVAL_MINUTES` |
| Push requests get `401` | `PUBSUB_AUDIENCE` or `PUBSUB_SERVICE_ACCOUNT` doesn't match the subscription | Make them identical to the subscription's settings |
| AI alerts saying a model returns `404` | Model was removed or the id is wrong | Fix it in `AI_MODEL` / `AI_FALLBACK_MODELS` |
| Mail in review with "Unknown salesperson" | No name matched a CRM user | Put the salesperson in To:, or use their full name |
| A mail needs to be processed again | | Remove its `CRM-…` label in Gmail |

---

## 10. Logs in Grafana

Logs go to the same Grafana Loki stack as ep-crm, under their own `app` label. Set `LOKI_URL`, `LOKI_USERNAME` and `LOKI_PASSWORD` to the same values ep-crm uses. With `LOKI_URL` empty, logs go to stdout only; a wrong URL or token never stops the service. Logs always go to stdout as well.

Routine start-up and shutdown progress (`starting`, `startup: <step> ok`, `started on port …`, `gmail watch renewed`, `shutting down`) is printed to the console only and never sent to Loki; it contains no configuration values.

Labels follow ep-crm's: `app="ep-lead-intake"`, `env` (from `NODE_ENV`) and `level`. Pino's `warn` appears in Loki as `warning`, and `fatal` as `critical`. Everything else is in the JSON line. Filter on the `level` label, never on the parsed field.

| `msg` | Level | When |
|---|---|---|
| `startup: crm reference failed; continuing` | warning | CRM not reachable at startup; the service still starts and retries per mail (`hint` says what to fix) |
| `startup failed: Environment is not valid (…)` | critical | Variables missing or malformed; lists them in `missing` / `invalid`; the service exits |
| `startup failed at "<step>": …` | critical | A startup step failed; `hint` says how to fix it; the service exits and an alert is attempted |
| `mail queued` | info | Mail added to the queue |
| `crm reference refreshed` | info | The cached CRM users/services list missed someone (a new colleague in To:, or an unknown salesperson/service), so it was fetched again |
| `AI answered` | info | Which model drafted a mail (e.g. `gpt-5.4-mini`, or a fallback), with `tokens` `{ input, output, cached }`; `cached` > 0 means the provider served part of the prompt from its cache |
| `AI model failed, trying the next one` | warn | One model failed (`status`, `code`, `error`); the next in `AI_FALLBACK_MODELS` is tried |
| `lead created` | info | Lead created (`leadId`, `messageId`) |
| `mail sent to review` / `CRM refused lead` | info | Mail forwarded to the lead generator, with `reason` |
| `details left out of the lead` | info | A contact that failed the checks or an unknown salesperson was dropped, with `dropped` / `unknownSalespeople` |
| `lead created from review` / `reviewer instructions could not be applied` / `CRM refused lead from review` | info | Outcome of a reviewer's reply, with `originId` (the inquiry) and `reason` |
| `AI answer failed the schema` / `repairing AI output` / `asking the AI to fix a failed check` | warn / info | Self-healing steps (§5) |
| `mail ignored` | info | Sender not allowed, failed authentication, or secret address not in Bcc, with `reason` |
| `dry run: lead not created` | info | `DRY_RUN` only, with the payload |
| `processing failed; will retry` | error | Mail left for the next sweep |
| `alert sent` / `alert email failed` | info / error | Alert email outcome |
| `gmail search failed` / `gmail watch failed` | error | Gmail problems |
| `unhandled rejection` | error | Stray promise rejection |
| `uncaught exception` | critical | Crash; the process exits and Railway restarts it |

```logql
{app="ep-lead-intake", level="error"}                                # everything broken
{app="ep-lead-intake"} | json | messageId = "18f3a2b4c5d6e7f8"        # one mail's whole story
{app="ep-lead-intake"} | json | msg = "lead created"                  # leads created
{app="ep-lead-intake"} | json | msg = "AI answered" | line_format "{{.model}} {{.tokens}}"          # model and tokens per mail
sum by (outcome) (count_over_time({app="ep-lead-intake"} | json | outcome != "" [1d]))
```

Secrets such as authorization headers, tokens and API keys are redacted. Client contact details do appear in review and dry-run lines, as they do in ep-crm's logs.
