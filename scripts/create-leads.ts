// Usage: npm run create-leads -- [<folder>] [<name> ...] [--confirm] [--notify]. Creates CRM leads from <folder>/results.json
// (default examples/), as written by try-examples; no AI call. Only lists them without --confirm; salespeople are notified only with --notify.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLead } from "../src/crm.js";
import { getEnv } from "../src/env.js";
import type { Draft } from "../src/process.js";

const args = process.argv.slice(2);
const confirm = args.includes("--confirm");
const notify = args.includes("--notify");
const rest = args.filter((a) => !a.startsWith("--"));
const hasDir = !!rest[0] && existsSync(rest[0]) && statSync(rest[0]).isDirectory();
const dir = hasDir && rest[0] ? rest[0] : join(process.cwd(), "examples");
const only = hasDir ? rest.slice(1) : rest;

const results: Record<string, Draft | { error: string }> = JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
const unknown = only.filter((name) => !(name in results));
if (unknown.length) {
  console.error(`Not in results.json: ${unknown.join(", ")}`);
  process.exit(1);
}

console.log(`CRM: ${getEnv().CRM_URL}${confirm ? "" : "  (preview only; add --confirm to create)"}`);
let failed = 0;
for (const [name, result] of Object.entries(results)) {
  if (only.length && !only.includes(name)) continue;
  if (!("ok" in result) || !result.ok) {
    console.log(`SKIP     ${name}: ${"error" in result ? result.error : result.reason}`);
    continue;
  }
  const { payload } = result;
  const summary = `${payload.companyName} · ${payload.source} · ${payload.channel ?? "no channel"} · ${payload.salesPersonEmails.join(", ")}`;
  if (!confirm) {
    console.log(`PREVIEW  ${name}: ${summary}`);
    continue;
  }
  try {
    const created = await createLead({ ...payload, notificationService: notify });
    if (created.kind === "created") console.log(`${created.existing ? "EXISTS " : "CREATED"}  #${created.leadId} ${summary} · client ${created.client}`);
    else {
      failed++;
      console.log(`REFUSED  ${name}: ${created.code ?? created.status} ${created.error}`);
    }
  } catch (err) {
    failed++;
    console.log(`FAILED   ${name}: ${(err as Error).message}`);
  }
}
process.exit(failed ? 1 : 0);
