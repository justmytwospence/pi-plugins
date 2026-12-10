import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { herdrSettings } from "../src/index.ts";
import { projectConfigFile } from "../src/project-config.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("pi-herdr.json: on by default, the global file, then the project's on top; invalid files ignored", () => {
  const agent = mkdtempSync(path.join(tmpdir(), "pi-herdr-config-"));
  dirs.push(agent);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-herdr-project-"));
  dirs.push(cwd);
  expect(herdrSettings(cwd)).toEqual({ orchestration: true });
  writeFileSync(path.join(agent, "pi-herdr.json"), JSON.stringify({ orchestration: false }));
  expect(herdrSettings(cwd).orchestration).toBe(false);
  const project = projectConfigFile(cwd, "pi-herdr.json", agent);
  mkdirSync(path.dirname(project), { recursive: true });
  writeFileSync(project, JSON.stringify({ orchestration: true }));
  expect(herdrSettings(cwd).orchestration).toBe(true);
  writeFileSync(project, "{ nope");
  expect(herdrSettings(cwd).orchestration).toBe(false);
  writeFileSync(project, JSON.stringify({ orchestration: "no" }));
  expect(herdrSettings(cwd).orchestration).toBe(false);
});
