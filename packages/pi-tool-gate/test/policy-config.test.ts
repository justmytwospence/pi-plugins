import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfig, loadConfigReport, policyErrors, policyFiles } from "../src/policy-config.ts";
import { projectPolicyFile, type ProjectContext } from "../src/project.ts";
import { editDirectoryGrant } from "../src/permissions.ts";

const defaults: Record<string, unknown> = { flag: true, denyInsteadOfPrompting: false, nested: { model: "default", timeoutMs: 1500 }, list: ["a"] };

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Fresh temp dirs for the user and project locations, with the env pointed at them. */
function setup() {
  const root = mkdtempSync("/tmp/config-");
  dirs.push(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
  const cwd = path.join(root, "project");
  mkdirSync(cwd);
  return { cwd, root };
}

/** This project's central policy file for a checkout directory. */
function central(cwd: string, name = "tool-gate.json") {
  return projectPolicyFile({ cwd, root: cwd, main: cwd, isGit: false }, name);
}

function write(file: string, content: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

test("the main checkout's central policy overrides users; a worktree and its subdirectories share it, and repository files are ignored", () => {
  const { cwd: root, root: dir } = setup();
  const main = path.join(dir, "main");
  const project: ProjectContext = { cwd: path.join(root, "components"), root, main, isGit: true };
  write(path.join(dir, "pi/tool-gate.json"), { source: "user", nested: { model: "user" } });
  write(path.join(root, ".agents/tool-gate.json"), { source: "repo-agents", flag: false });
  write(path.join(root, ".pi/tool-gate.json"), { source: "repo-pi", flag: false });
  write(path.join(root, ".pi/tool-gate.local.json"), { source: "repo-local", flag: false });
  write(path.join(main, ".pi/tool-gate.json"), { source: "repo-main", flag: false });
  expect(loadConfig("tool-gate", defaults, project)).toEqual({ ...defaults, source: "user", nested: { model: "user", timeoutMs: 1500 } });
  write(projectPolicyFile(project), { source: "central", nested: { timeoutMs: 10 } });
  expect(loadConfig("tool-gate", defaults, project)).toEqual({ ...defaults, source: "central", nested: { model: "user", timeoutMs: 10 } });
  expect(projectPolicyFile({ ...project, cwd: root })).toBe(projectPolicyFile(project));
});

test("prompting defaults to false, user true wins over a project false, and a project may set it true", () => {
  const { cwd, root } = setup();
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual(defaults);
  write(path.join(root, "pi/tool-gate.json"), { denyInsteadOfPrompting: true, nested: { timeoutMs: 42 } });
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual({ ...defaults, denyInsteadOfPrompting: true, nested: { model: "default", timeoutMs: 42 } });
  // A project may not turn prompting back on.
  write(central(cwd), { denyInsteadOfPrompting: false });
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual({ ...defaults, denyInsteadOfPrompting: true, nested: { model: "default", timeoutMs: 42 } });
  // It may turn it off (tighten).
  write(path.join(root, "pi/tool-gate.json"), { denyInsteadOfPrompting: false });
  write(central(cwd), { denyInsteadOfPrompting: true });
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual({ ...defaults, denyInsteadOfPrompting: true });
});

test.each(["true", "false", 0, 1, null, [], {}])("wrong-typed prompting %j preserves the earlier boolean and unrelated fields", invalid => {
  const { cwd, root } = setup();
  const user = path.join(root, "pi/tool-gate.json");
  write(user, { denyInsteadOfPrompting: invalid });
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual(defaults);
  write(user, { denyInsteadOfPrompting: true });
  write(central(cwd), { denyInsteadOfPrompting: invalid, flag: false, list: ["project"] });
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual({ ...defaults, denyInsteadOfPrompting: true, flag: false, list: ["project"] });
});

test("directory read/write grants union and deduplicate defaults and every policy scope", () => {
  const { cwd: root, root: dir } = setup();
  const project: ProjectContext = { cwd: path.join(root, "nested"), root, main: path.join(dir, "main"), isGit: true };
  const base = { directories: { read: ["default-read", "default-read"], write: ["default-write", "default-write"] } };
  const expected = { directories: { read: ["default-read"], write: ["default-write"] } };
  expect(loadConfig("tool-gate", base, project)).toEqual(expected);
  for (const [i, file] of policyFiles(project).entries()) {
    const read = `scope-${i}-read`;
    const writeGrant = `scope-${i}-write`;
    write(file, { directories: { read: ["default-read", read, read], write: ["default-write", writeGrant, writeGrant] } });
    expected.directories.read.push(read);
    expected.directories.write.push(writeGrant);
    expect(loadConfig("tool-gate", base, project)).toEqual(expected);
    write(file, { directories: { read: [], write: [] } });
    expect(loadConfig("tool-gate", base, project)).toEqual({ directories: {
      read: expected.directories.read.slice(0, -1), write: expected.directories.write.slice(0, -1),
    } });
    write(file, { directories: { read: [read], write: [writeGrant] } });
  }
  expect(base.directories.read).toEqual(["default-read", "default-read"]);
});

test("directory unions work without defaults and reject non-string lists", () => {
  const { cwd, root } = setup();
  write(path.join(root, "pi/tool-gate.json"), { directories: { read: ["A", "A"], write: ["B", "B"] } });
  write(central(cwd), { directories: { read: ["C", 42], write: [false] } });
  expect(loadConfig("tool-gate", {}, cwd)).toEqual({ directories: { read: ["A"], write: ["B"] } });
});

test("arrays other than top-level directory read/write retain replacement precedence", () => {
  const { cwd } = setup();
  const base = { list: ["default"], directories: { exclude: ["default"] }, nested: { directories: { read: ["default"], write: ["default"] } } };
  for (const [i, file] of policyFiles(cwd).entries()) {
    const list = [`scope-${i}`, `scope-${i}`];
    const value = { list, directories: { exclude: list }, nested: { directories: { read: list, write: list } } };
    write(file, value);
    expect(loadConfig("tool-gate", base, cwd)).toEqual(value);
  }
});

test.each(["read", "write"] as const)("saving project directory %s grant B keeps user grant A", async access => {
  const { cwd: root, root: dir } = setup();
  const project: ProjectContext = { cwd: path.join(root, "nested"), root, main: path.join(dir, "main"), isGit: true };
  write(path.join(dir, "pi/tool-gate.json"), { directories: { [access]: ["/user/A"] } });
  const file = projectPolicyFile(project);
  await editDirectoryGrant(file, "add", access, "/project/B");
  expect(loadConfig("tool-gate", {}, project)).toEqual({ directories: { [access]: ["/user/A", "/project/B"] } });
  await editDirectoryGrant(file, "remove", access, "/project/B");
  expect(loadConfig("tool-gate", {}, project)).toEqual({ directories: { [access]: ["/user/A"] } });
});

test("persistence is user-owned: the project file cannot change it, and says so; an old project key is dropped", () => {
  const { cwd, root } = setup();
  const base = { persistence: { userWritable: true } };
  write(path.join(root, "pi/tool-gate.json"), { persistence: { project: "shared", userWritable: false } });
  write(central(cwd), { persistence: { userWritable: true } });
  const report = loadConfigReport("tool-gate", base, cwd);
  expect(report.config).toEqual({ persistence: { userWritable: false } });
  expect(report.ignored.map(i => [path.basename(i.file), i.key])).toEqual([["tool-gate.json", "persistence"]]);
});

test("a project cannot disable user result redaction", () => {
  const { cwd, root } = setup();
  write(path.join(root, "pi/tool-gate.json"), { redactToolResults: true });
  write(central(cwd), { redactToolResults: false });
  const report = loadConfigReport("tool-gate", { redactToolResults: false }, cwd);
  expect(report.config.redactToolResults).toBe(true);
  expect(report.ignored.map(i => i.key)).toContain("redactToolResults");
});

test("project files cannot supply persistence when no user value exists", () => {
  const { cwd } = setup();
  write(central(cwd), { persistence: { userWritable: false } });
  expect(loadConfig("tool-gate", {}, cwd)).toEqual({});
});

const LOOSENING: Array<[string, unknown, string]> = [
  ["enabled", false, "enabled"],
  ["redactToolResults", false, "redactToolResults"],
  ["allowTools", ["bash"], "allowTools"],
  ["readOnlyCommands", ["make"], "readOnlyCommands"],
  ["thresholds", { irreversible: 1 }, "thresholds"],
  ["jev", { enabled: false }, "jev"],
  ["modes", ["auto"], "modes"],
  ["defaultApproval", "yolo", "defaultApproval"],
  ["defaultMode", "bypass", "defaultMode"],
  ["denyInsteadOfPrompting", false, "denyInsteadOfPrompting"],
  ["planShell", "scoped", "planShell"],
];

test.each(LOOSENING)("a project file cannot loosen %s; user files can", (key, value, reported) => {
  const { cwd, root } = setup();
  write(central(cwd), { [key]: value });
  const report = loadConfigReport("tool-gate", {}, cwd);
  expect(report.config).toEqual({});
  expect(report.ignored.map(i => i.key)).toEqual([reported]);
  rmSync(central(cwd));
  write(path.join(root, "pi/tool-gate.json"), { [key]: value });
  expect(loadConfigReport("tool-gate", {}, cwd)).toEqual({ config: { [key]: value }, ignored: [] });
});

test("a project file may tighten: manual approvals, prompting off, read-only plan shell", () => {
  const { cwd } = setup();
  write(central(cwd), { defaultApproval: "manual", denyInsteadOfPrompting: true, planShell: "read-only" });
  expect(loadConfigReport("tool-gate", {}, cwd)).toEqual({ config: { defaultApproval: "manual", denyInsteadOfPrompting: true, planShell: "read-only" }, ignored: [] });
});

test("project directories keep private and derived roots, add to them, and cannot loosen the rest", () => {
  const { cwd, root } = setup();
  write(path.join(root, "pi/tool-gate.json"), { directories: { private: ["~/A"], derived: [{ path: "~/.config" }], alwaysWrite: ["/tmp"], enabled: true } });
  write(central(cwd), {
    directories: { private: ["~/B", "~/A"], derived: [{ path: "~/.config" }, { path: "~/.x" }], alwaysWrite: ["/"], exemptCommands: ["make"], enabled: false },
  });
  const report = loadConfigReport("tool-gate", { directories: { enabled: true, private: [], derived: [], alwaysWrite: [] } }, cwd);
  expect(report.config).toEqual({ directories: { enabled: true, private: ["~/A", "~/B"], derived: [{ path: "~/.config" }, { path: "~/.x" }], alwaysWrite: ["/tmp"] } });
  expect(report.ignored.map(i => i.key).sort()).toEqual(["directories.alwaysWrite", "directories.enabled", "directories.exemptCommands"]);
});

test.each([false, true, "managed", null, [], 42])("project persistence scalar %j cannot bypass managed globals", persistence => {
  const { cwd, root } = setup();
  const base = { persistence: { userWritable: true } };
  write(path.join(root, "pi/tool-gate.json"), { persistence: { userWritable: false } });
  write(central(cwd), { persistence });
  expect(loadConfig("tool-gate", base, cwd)).toEqual({ persistence: { userWritable: false } });
  expect(loadConfig("tool-gate", {}, cwd)).toEqual({ persistence: { userWritable: false } });
});

test("policy diagnostics cover both files, distinguish malformed/nonobject/unreadable, and ignore missing files", () => {
  const { cwd: root, root: dir } = setup();
  const project: ProjectContext = { cwd: path.join(root, "nested"), root, main: path.join(dir, "main"), isGit: true };
  const files = policyFiles(project);
  expect(files).toEqual([path.join(dir, "pi/tool-gate.json"), projectPolicyFile(project)]);
  expect(policyErrors(project)).toEqual([]);
  write(files[0]!, "{");
  mkdirSync(files[1]!, { recursive: true });
  let errors = policyErrors(project);
  expect(errors).toHaveLength(2);
  expect(errors[0]).toContain("Invalid policy JSON");
  expect(errors[1]).toContain("Could not read policy file");
  write(files[0]!, "null");
  rmSync(files[1]!, { recursive: true });
  write(files[1]!, "true");
  errors = policyErrors(project);
  expect(errors).toHaveLength(2);
  for (const [i, file] of files.entries()) expect(errors[i]).toContain(file);
  expect(errors[0]).toContain("must be an object");
  expect(errors[1]).toContain("must be an object");
  expect(loadConfig("tool-gate", defaults, project)).toEqual(defaults);
  for (const file of files) write(file, {});
  expect(policyErrors(project)).toEqual([]);
});

test("a repository's .pi/tool-gate.json, .pi/tool-gate.local.json and .agents/tool-gate.json are ignored", () => {
  const { cwd } = setup();
  for (const file of [".agents/tool-gate.json", ".pi/tool-gate.json", ".pi/tool-gate.local.json"]) write(path.join(cwd, file), { flag: false, directories: { write: ["~"] } });
  expect(loadConfig("tool-gate", defaults, cwd)).toEqual(defaults);
  expect(policyFiles(cwd).some(file => file.startsWith(cwd))).toBe(false);
});
