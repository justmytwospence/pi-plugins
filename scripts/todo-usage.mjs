#!/usr/bin/env node
import path from "node:path";
import { listSessionFiles, readSession, sessionsDir } from "../evals/shared/sessions.ts";
import { todoUsage } from "../evals/shared/todo-usage.ts";

const projectDir = `--${process.cwd().replace(/^\//, "").replaceAll("/", "-")}--`;
const files = listSessionFiles(path.join(sessionsDir(), projectDir)).slice(1, 51);
const sessions = files.flatMap(({ file }) => {
  const session = readSession(file);
  return session ? [session] : [];
});
process.stdout.write(`${JSON.stringify(todoUsage(sessions), null, 2)}\n`);
