// Usage: npm run try-examples [-- <folder>] [<name> ...]. Runs every <folder>/*.eml (default examples/) through parsing,
// hints, signature images, AI and validation, and checks it against <folder>/expected.json when listed there (key = file name
// without .eml). Writes every result to <folder>/results.json. Reads the CRM's users and services lists (read-only);
// creates no lead, sends no mail, applies no labels.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { muteAlerts } from "../src/alert.js";
import { getReference } from "../src/crm.js";
import { draftLead, type Draft } from "../src/process.js";
import { readEml } from "./eml.js";

muteAlerts();

type Expected = {
  company?: string;
  email?: string;
  mobile?: string | null;
  budget?: null;
  servicesInclude?: string[];
  servicesExclude?: string[];
};

const args = process.argv.slice(2);
const dir = args[0] && existsSync(args[0]) && statSync(args[0]).isDirectory() ? args[0] : join(process.cwd(), "examples");
const only = args.filter((a) => a !== dir);
const expectedFile = join(dir, "expected.json");
const expected: Record<string, Expected> = existsSync(expectedFile) ? JSON.parse(readFileSync(expectedFile, "utf8")) : {};
const names = readdirSync(dir)
  .filter((f) => f.toLowerCase().endsWith(".eml"))
  .map((f) => f.replace(/\.eml$/i, ""))
  .filter((name) => !only.length || only.includes(name));

const reference = await getReference();
const results: Record<string, Draft | { error: string }> = {};
let passed = 0;

for (const name of names) {
  const mail = readEml(join(dir, `${name}.eml`));
  let result: Draft;
  try {
    result = await draftLead(mail, reference);
  } catch (err) {
    results[name] = { error: (err as Error).message };
    console.log(`\nFAIL  ${name}  ${mail.subject}\n      - AI unavailable: ${(err as Error).message}`);
    continue;
  }
  results[name] = result;
  const want = expected[name];
  const problems: string[] = [];

  if (!result.ok) problems.push(`sent to review: ${result.reason}`);
  if (result.ok) {
    const notes = result.payload.notes ?? "";
    if (/^\s*(source|designation|city|budget)\s*:|Not used:/im.test(notes)) problems.push("notes repeat a field or carry a remark");
    if (!/^Client:/m.test(notes)) problems.push("notes have no Client: brief line");
  }
  const lead = result.ok ? result.payload : result.draft;
  if (want && lead) {
    if (want.company && !lead.companyName.toLowerCase().includes(want.company.toLowerCase())) problems.push(`company "${lead.companyName}" ≠ ${want.company}`);
    if (want.email && lead.email !== want.email) problems.push(`email ${lead.email ?? "(none)"} ≠ ${want.email}`);
    if (want.mobile !== undefined && (lead.mobile ?? null) !== want.mobile) problems.push(`mobile ${lead.mobile ?? "(none)"} ≠ ${want.mobile ?? "(none)"}`);
    if (want.budget === null && lead.budget) problems.push(`budget "${lead.budget}" should be empty`);
    for (const s of want.servicesInclude ?? []) if (!lead.services?.includes(s)) problems.push(`missing service ${s}`);
    for (const s of want.servicesExclude ?? []) if (lead.services?.includes(s)) problems.push(`unexpected service ${s}`);
  }

  if (!problems.length) passed++;
  console.log(`\n${problems.length ? "FAIL" : "PASS"}  ${name}  ${mail.subject}`);
  for (const p of problems) console.log(`      - ${p}`);
  console.log(JSON.stringify(lead ?? result, null, 2).replace(/^/gm, "      "));
}

writeFileSync(join(dir, "results.json"), JSON.stringify(results, null, 2));
console.log(`\n${passed}/${names.length} passed · results in ${join(dir, "results.json")}`);
process.exit(0);
