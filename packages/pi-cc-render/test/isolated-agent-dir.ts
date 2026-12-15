// Tests must never read the developer's live ~/.pi/agent (model-families.json, for one).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "cc-render-agent-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
