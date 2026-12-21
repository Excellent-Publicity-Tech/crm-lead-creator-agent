// Usage: npm run dry-run -- <gmailMessageId>. Fetches, extracts and validates one mail; no CRM call, no labels, no mail sent (alerts are printed, not emailed).
// A reviewer's reply to a review mail is run against the original inquiry with the reviewer's instructions.
import { muteAlerts } from "../src/alert.js";
import { getReference } from "../src/crm.js";
import { ensureLabels, getMail } from "../src/gmail.js";
import { draftLead, reviewReply, senderCheck } from "../src/process.js";

muteAlerts();

const id = process.argv[2];
if (!id) {
  console.error("Usage: npm run dry-run -- <gmailMessageId>");
  process.exit(1);
}

await ensureLabels();
const mail = await getMail(id);
console.log(`From: ${mail.from}\nSubject: ${mail.subject}`);
const reference = await getReference();
const rejected = senderCheck(mail, reference.channels);
if (rejected) console.log(`Sender check: would be ignored (${rejected})`);

const reply = await reviewReply(mail);
if (reply) console.log(`Reviewer reply about ${reply.originId}\nInstructions:\n${reply.instructions}\n`);
const result = reply ? await draftLead(reply.original, reference, reply.instructions) : await draftLead(mail, reference);
console.log(JSON.stringify(result, null, 2));
