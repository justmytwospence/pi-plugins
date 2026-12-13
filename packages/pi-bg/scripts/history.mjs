import path from "node:path";
import { prepareDirectory } from "../src/admission-files.ts";
import { readHistory, summarize } from "../src/scheduling-history.ts";

try {
  if (process.argv.length !== 2) throw new Error();
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error();
  let history = { outcomes: [], samples: [], skipped: 0 };
  try {
    const dir = prepareDirectory(undefined, uid, false);
    history = readHistory(path.join(dir, "activity-v1"), uid, Date.now());
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  process.stdout.write(`${JSON.stringify(summarize(history), null, 2)}\n`);
} catch {
  process.stderr.write("Host scheduling history unavailable\n");
  process.exitCode = 1;
}
