import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
const skip = (f) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|skills-lock\.json)$/.test(f) || /(^|\/)CHANGELOG/.test(f) || /^\.(agents|claude)\/skills\//.test(f);
const rules = [[/switchyard-pi/g, "pifi"], [/Switchyard Pi\b/g, "PiFi"], [/SWITCHYARD/g, "PIFI"], [/Switchyard/g, "PiFi"], [/switchyard/g, "pifi"]];
let n = 0;
for (const f of files) {
  if (skip(f)) continue;
  let b; try { b = readFileSync(f); } catch { continue; }
  if (b.subarray(0, 8192).includes(0)) continue;
  let t = b.toString("utf8"); const o = t;
  for (const [re, to] of rules) t = t.replace(re, to);
  if (t !== o) { writeFileSync(f, t); n++; }
}
console.log(n, "files");
