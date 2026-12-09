# ep-lead-intake: context

Standalone Node 22 / TypeScript (ESM) service that turns inquiry emails to a configurable mailbox (`INTAKE_MAILBOX`) into EP CRM leads. Talks to the CRM only over HTTP. Original design: [lead-intake-service-plan.md](../lead-intake-service-plan.md). User-facing usage/setup spec: [docs/SPEC.md](../docs/SPEC.md). All env vars: [example.env](../example.env).

## Data flow

Gmail filters label `Lead-Intake` on allowed senders' and the lead generator's mail and on mail delivered to `SECRET_INTAKE_ADDRESS` (`deliveredto:`) → `users.watch` (that label) → Pub/Sub push → `POST /gmail/push` (OIDC verified, 204 immediately) → `sweep()` searches `label:Lead-Intake -label:CRM-Done -label:CRM-Review -label:CRM-Ignored` → `enqueue()` → single worker drains the FIFO queue one message at a time (`src/queue.ts`). Sweeps also run on boot and every `SWEEP_INTERVAL_MINUTES`; the Gmail watch is renewed daily.

Per message (`src/process.ts`): fetch + parse → skip if already outcome-labelled → sender check (`senderCheck`): Bcc to optional `SECRET_INTAKE_ADDRESS` (first `Delivered-To` header equals it, absent from To/Cc) passes from any sender with no auth check; otherwise allowlist + Gmail `Authentication-Results` (DMARC, or SPF+DKIM) → CRM reference (cached 5 min) → review-reply check → AI draft via the OpenAI API (`src/extract.ts`, `src/ai.ts`) → code validation → CRM create → (review: forward to `LEAD_GENERATOR_EMAIL`) → outcome label **last**. The service sends three kinds of mail: the review forward, replies to a reviewer, and error alerts. Never to the client or original sender; on success the CRM notifies assignees.

## Review replies (`src/process.ts` `reviewReply` / `processReviewReply`)

- The review forward carries header `X-EP-Review-Of: <original gmail id>`. A mail from `LEAD_GENERATOR_EMAIL` or an allowed sender (authenticated, not the Bcc-secret path) whose Gmail thread has a message with that header is a reviewer reply.
- Instructions = the reply's newest segment only (`reviewerText`: `splitMessages` first segment, quoted review mail cut off). The **original** inquiry is fetched and re-extracted with a `<reviewer_instructions>` block; the reply's own To/Cc never assign.
- Instructions may correct fields, add notes, name salespeople (they replace To: assignees; none named → original To: assignees), and are added to the text contacts must appear in.
- Success: reply + original labelled `CRM-Done`. Failure (validation, CRM 400/409): `replyInThread` to the reviewer with the reason, closest CRM users for an unknown salesperson, and the draft; reply labelled `CRM-Review`. The reviewer can reply again.

## AI (OpenAI, direct)

- System prompt is the editable file `prompts/system.md` (`{{COMPANY_NAME}}` placeholder), read once per process; restart after editing. It is a field guide written from real SmartLead reply threads: who is who, where each field is, what to ignore (our pitch prices, cross-sell lists, our phones, Meet dial-ins), a services vocabulary, and when review is allowed.
- Before the AI: `src/thread.ts` cleans the thread (quote markers, link fragments, our boilerplate, disclaimers, every repeated paragraph; head+tail fit to 14k chars) and computes `<hints>`: outside participants ranked, company guess from domain, our phone numbers, other phone lines. Who is ours is decided per thread: `splitMessages` cuts the thread at From:/"On … wrote:" headers and each author is ours if their domain is known (CRM users, sender, intake, optional `INTERNAL_DOMAINS`), contains the `COMPANY_NAME` stem, or their own message has our signature line/image, footer, or ≥2 sales-pitch phrases. Only the author's own words count: text after the first long rule line (`*****`, `-----`) is treated as quoted mail, since a client's reply often sits on top of our quoted pitch with no header between them. Their domain is then ours for the thread and all phones in our messages are ours.
- Every forwarded thread is a lead: the AI schema is only the lead fields (no decision/review code), and the prompt tells it never to judge. Notes are a brief ("Pitch:", "Client:", "Next:" lines) with no source/designation/city/budget (the CRM's `composeNotes` adds those); `toPayload` strips any "Source:" line. After validation an empty `contactName` is filled with the chosen email's display name from the headers (`<mailto:>` link forms included), and `contactsNote` appends "Other contacts: …" from `ThreadHints` (all other outside emails and client phone lines from the raw thread). If no usable answer survives repair, `fallbackLead` builds a minimal lead from hints.
- Review happens only when the CRM can't take the lead: no valid contact, no known salesperson (unknown ones are dropped while known ones stay), or CRM 400/409. Dropped contacts are logged ("details left out of the lead"), not written in notes; unknown services go to notes as "Also interested in: …".

- `src/ai.ts` is one `chat()` call on the official `openai` SDK, Responses API (`OPENAI_API_KEY`, lazy client, `maxRetries: 1`, 120 s timeout). Each call sends `instructions` (system), `input` (`ChatMessage[]` user/assistant turns), `text.format` strict `json_schema` from `z.toJSONSchema(LeadDraft)` (`$schema` dropped), `max_output_tokens` = `AI_MAX_OUTPUT_TOKENS`, `reasoning.effort` = `AI_REASONING` only for `gpt-5*`/`o*` models, `store: false` and a fixed `prompt_cache_key`. Response → `Answer`: `output_text`; incomplete `max_output_tokens` → `length`; `content_filter` or a refusal → `content-filter`; usage incl. `cached_tokens`.
- Own fallback: `AI_MODEL` then `AI_FALLBACK_MODELS` (all OpenAI ids, no `openai/` prefix). Any API error (429, 5xx, network/timeout, 400/404) moves to the next model with a warn log; 401/403 or `insufficient_quota` stops at once. Either way, no answer → `AiUnavailableError` (mail retried, alert sent). `AI_REPAIR_MODEL` is called alone, no fallback.
- `chat()` never validates the schema itself: the raw text goes to `readAnswer`. `src/extract.ts` then self-heals: `coerceExtraction` (free code fixes) → up to 2 `AI_REPAIR_MODEL` calls that see only the broken JSON + zod issues → else fallback/review. `draftLead` sends one fixable validation failure (unknown salesperson, contact not in mail, our own contact, no company) back to the model as a follow-up turn (`refine`).
- Prompt layout for caching: system message = prompt + `<services>` + `<users>` (same for every mail); user message = `<assignees>`, `<hints>`, `<reviewer_instructions>`, `<mail>`. `AI answered` logs `tokens {input, output, cached}`.

## Rules that hold everywhere

- No database: outcome labels are the state. Unlabelled mail is retried by the next sweep; a retry after a create gets a CRM 409 and lands in review.
- Transient failures (CRM 401/5xx/network, all AI models down, Gmail errors) throw, leave the mail unlabelled and trigger an alert. Content problems go to review.
- Alerts (`src/alert.ts`) go to `ALERT_EMAIL` via the intake mailbox, throttled per stage+error for `ALERT_THROTTLE_MINUTES`. AI alerts only when every model failed, or at once on a bad key or exhausted credit.
- Assignment: salespeople = To: recipients who are CRM users, minus sender, `INTAKE_MAILBOX` and `LEAD_GENERATOR_EMAIL` (`recipientAssignees`, in code). They are given to the AI as `<assignees>` and override its pick. If none, the AI maps owners named in the text. Cc never assigns.
- Reference cache refresh (`draftLead`): a To: address on one of our domains that the cached users list lacks (`unknownColleagues`) forces a fresh fetch before the AI call; an `Unknown salesperson/service` validation failure forces one fresh fetch and a re-check; only if it still fails does the AI get one feedback turn; a CRM 400 about salesperson/service/lead access clears the cache (`invalidateReference`). A copy fetched under 2 s ago is never re-fetched.
- Contacts: a bad/our-own email or mobile is dropped and noted when the other contact is valid; only no valid contact is a review. Unknown services trigger one reference refresh, then move to notes instead of bouncing.
- Mobiles: any country. Dial code taken from the `+code` written before the number in the mail, else the AI's, else +91; +91 numbers must be 10 digits starting 6-9, others must fit E.164 (≤ 15 digits).
- Startup (`src/server.ts`) runs named steps (environment → Gmail sign-in → labels → HTTP listen), printing `startup: <step> ok` to the console only (not Loki, no config values); any failure logs `startup failed at "<step>"` with a `hint` and exits 1. CRM reference and Gmail watch are non-fatal checks. `getEnv()` throws `EnvError` with separate `missing` / `invalid` lists (never values). Final `ep-lead-intake started on port …` console line has no config values.
- Boot asserts the Gmail token's account equals `INTAKE_MAILBOX`. `COMPANY_NAME` feeds the prompt. The intake mailbox and allowed senders' domains are treated as internal in validation.
- Single replica only (in-memory queue).
- `DEBUG_DUMP=true`: console dump of every Pub/Sub push (decoded `message.data`), and per-mail temp files `<tmpdir>/ep-lead-intake/<gmail-id>.txt` (mail, sender check, AI input, AI result, validation). Console/file only, never Loki.
- `DRY_RUN=true`: no CRM call, no labels, no replies/forwards; alerts still sent; processed ids remembered in memory.
- Logs: pino to stdout, plus Grafana Loki via pino-loki when `LOKI_URL` is set (same stack and label scheme as ep-crm: `app=ep-lead-intake`, `env`, `level`; 2 s batches; `flushLogs()` before exit). Errors go through `errInfo()` (name, message, status, stack only) and a redact list covers auth/token keys.

## Layout

- `src/mail.ts` pure parsing, sender-auth check, MIME building. `src/gmail.ts` Gmail API calls. `src/crm.ts` CRM contract. `src/extract.ts` prompt, answer parsing + repair. `src/ai.ts` OpenAI call + model fallback. `src/validate.ts` payload checks. `src/queue.ts` queue + sweeps. `src/alert.ts` alert emails. `src/server.ts` HTTP + timers. `src/env.ts` lazy zod env (`getEnv()`), so modules import without side effects.
- `scripts/authorize.ts` loopback OAuth (Desktop client). `scripts/dry-run.ts` one message, no side effects (AI alerts can still be sent).

## Commands

`npm run build` · `npm start` · `npm test` · `npx tsc --noEmit` · `npx eslint .` · `npm run dry-run -- <id>` · `npm run try-examples` (replays `examples/*.txt` DEBUG_DUMP files through the real AI and checks `examples/expected.json`; no CRM, mail or alerts) · `npm run parse-eml -- <file.eml> [out-dir]` (offline: writes `<name>.parsed.json` with headers, messages by author and hints, plus `<name>.ai-input.txt`, the per-mail AI input; our domains come from env + sender, not the CRM) · `npm run authorize`

## Known issues / open points

- CRM `users` field in the reference endpoint is a pending CRM change; until it ships, names are matched against email local parts.
- Intra-Workspace mail may arrive without a `mx.google.com` Authentication-Results header; if so every mail is `CRM-Ignored`. Confirm on real mail during the dry-run period.
- The review-reply thread lookup / in-thread replies have not been run against live Gmail yet. Live behaviour when OpenAI credit runs out (`insufficient_quota`) is unverified.
- `vitest` 5.0.5 fails every suite with `Cannot read properties of undefined (reading 'config')` when started from Git Bash (`C:/` path); `npm test` from PowerShell / the VS Code terminal (`c:\` path) runs.
