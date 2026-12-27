// What a maintained plugin asks, shows or does, and how a PiFi client reaches it.
//
// scanSurfaces() reads every package's runtime source with the TypeScript parser and
// reports each UI call, command and action. INVENTORY pairs every one of them with a
// remote path and a named end-to-end case in PiFi's host compatibility tests.
// checkInventory() fails on anything new, stale or unpaired; checkFixtures() fails when a
// named case is not in the PiFi checkout. Run by scripts/check-pifi.mjs.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import * as ast from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";

const BLOCKING = new Set(["custom", "select", "confirm", "input", "editor"]);
const GENERIC = ["select", "confirm", "input", "editor"];
// Member -> index of the content argument: `undefined` there removes a surface.
const RENDER = new Map([
  ["setWidget", 1], ["setFooter", 0], ["setHeader", 0], ["setEditorComponent", 0],
  ["addAutocompleteProvider", -1], ["onTerminalInput", -1],
]);
const SKIP_DIRS = new Set(["node_modules", "test", "tests", "__tests__", "eval", "evals", "scripts", "dist", "fixtures", "examples"]);
const SOURCE = /\.(?:ts|tsx|mts|js|mjs)$/;
const NOT_SOURCE = /\.(?:test|spec|config)\.[^.]+$|\.d\.m?ts$/;

function sourceFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) found.push(...sourceFiles(path));
    else if (entry.isFile() && SOURCE.test(entry.name) && !NOT_SOURCE.test(entry.name)) found.push(path);
  }
  return found.sort();
}

/** Parse files and hand each tree to `visit`; a file that does not parse is a problem. */
function parse(root, files, visit) {
  const config = join(root, ".pifi-surfaces.tsconfig.json"); // virtual, never written
  const contents = JSON.stringify({
    compilerOptions: { allowJs: true, noLib: true, noResolve: true, types: [], noEmit: true, allowImportingTsExtensions: true },
    files,
  });
  const api = new API({
    cwd: root,
    fs: {
      readFile: (path) => (path === config ? contents : undefined),
      fileExists: (path) => (path === config ? true : undefined),
    },
  });
  const problems = [];
  try {
    const project = api.updateSnapshot({ openProjects: [config] }).getProjects()[0];
    for (const file of files) {
      const tree = project?.program.getSourceFile(file);
      if (!tree || project.program.getSyntacticDiagnostics(file).length) problems.push(`cannot parse ${relative(root, file)}`);
      else visit(file, tree);
    }
  } finally {
    api.close();
  }
  return problems;
}

function each(node, visit) {
  visit(node);
  node.forEachChild((child) => { each(child, visit); });
}

function unwrap(node) {
  while (node && (ast.isParenthesizedExpression(node) || ast.isNonNullExpression(node) || ast.isAsExpression(node) || ast.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  return node;
}

const literal = (node) => (node && (ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined);
/** The fixed start of a string or template, or `{expression}` when nothing is fixed. */
function head(node, tree) {
  const whole = literal(node);
  if (whole !== undefined) return whole;
  if (ast.isTemplateExpression(node) && node.head.text) return node.head.text;
  if (ast.isCallExpression(node)) return `{${node.expression.getText(tree)}()}`;
  return `{${node.getText(tree)}}`;
}
const propertyName = (node) => (node && (ast.isIdentifier(node) || ast.isStringLiteral(node)) ? node.text : undefined);
function property(object, name) {
  for (const p of object.properties) {
    if (propertyName(p.name) !== name) continue;
    if (ast.isPropertyAssignment(p)) return p.initializer;
    if (ast.isShorthandPropertyAssignment(p)) return p.name;
  }
  return undefined;
}

/** Strings an expression can be: a literal, a `const`, or a loop over an array of them. */
function strings(node, constants) {
  node = unwrap(node);
  const one = literal(node);
  if (one !== undefined) return [one];
  if (ast.isArrayLiteralExpression(node)) {
    const all = node.elements.map((element) => strings(element, constants));
    return all.every(Boolean) ? all.flat() : undefined;
  }
  if (!ast.isIdentifier(node)) return undefined;
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (!ast.isForOfStatement(scope) || !ast.isVariableDeclarationList(scope.initializer)) continue;
    if (scope.initializer.declarations.some((d) => d.name.text === node.text)) return strings(scope.expression, constants);
  }
  const values = constants.get(node.text);
  return values?.size === 1 ? strings([...values][0], constants) : undefined;
}

function uiLike(node, aliases) {
  node = unwrap(node);
  if (ast.isIdentifier(node)) return node.text === "ui" || aliases.has(node.text);
  return ast.isPropertyAccessExpression(node) && node.name.text === "ui";
}

/** @returns {{ sites: Map<string, number>, webCommands: Set<string>, remoteAware: Set<string>, problems: string[] }} */
export function scanSurfaces(rootDir) {
  const root = realpathSync(rootDir);
  const packagesDir = join(root, "packages");
  const files = readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
    .flatMap((entry) => sourceFiles(join(packagesDir, entry.name)));
  const trees = [];
  const scan = { sites: new Map(), webCommands: new Set(), remoteAware: new Set(), problems: [] };
  const add = (key) => scan.sites.set(key, (scan.sites.get(key) ?? 0) + 1);

  scan.problems.push(...parse(root, files, (file, tree) => {
    const [name, ...rest] = relative(packagesDir, file).split(sep);
    trees.push({ name, path: rest.join("/"), tree });
  }));

  // Parsing is per file, but command names may be constants from a sibling module.
  const constants = new Map(); // package -> name -> initializers
  for (const { name, tree } of trees) {
    const own = constants.get(name) ?? constants.set(name, new Map()).get(name);
    each(tree, (node) => {
      if (!ast.isVariableDeclaration(node) || !ast.isIdentifier(node.name) || !node.initializer) return;
      const value = unwrap(node.initializer);
      if (literal(value) === undefined && !ast.isArrayLiteralExpression(value)) return;
      (own.get(node.name.text) ?? own.set(node.name.text, new Set()).get(node.name.text)).add(value);
    });
  }

  // parse() closed the server, but the trees it returned are plain local objects.
  for (const { name, path, tree } of trees) {
    const at = (suffix) => `${name}/${path}#${suffix}`;
    const known = constants.get(name);
    const names = (node) => strings(node, known) ?? [head(node, tree)];
    const adapter = /(?:^|\/)pifi\/adapter\.ts$/.test(path);
    const aliases = new Set();
    each(tree, (node) => {
      if (ast.isVariableDeclaration(node) && ast.isIdentifier(node.name) && node.initializer && uiLike(node.initializer, aliases)) aliases.add(node.name.text);
    });
    each(tree, (node) => {
      if (ast.isPropertyAccessExpression(node) || ast.isElementAccessExpression(node)) {
        if (!uiLike(node.expression, aliases) || (node.parent && ast.isTypeOfExpression(node.parent))) return;
        const member = ast.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression);
        if (member === undefined) add(at("dynamic"));
        else if (BLOCKING.has(member)) add(at(member));
        else if (RENDER.has(member)) {
          const call = node.parent && ast.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
          const content = call?.arguments[RENDER.get(member)];
          if (!(content && ast.isIdentifier(content) && content.text === "undefined")) add(at(member));
        }
      } else if (ast.isVariableDeclaration(node) && ast.isObjectBindingPattern(node.name) && node.initializer && uiLike(node.initializer, aliases)) {
        for (const element of node.name.elements) {
          const member = propertyName(element.propertyName ?? element.name);
          if (BLOCKING.has(member) || RENDER.has(member)) add(at(member));
        }
      } else if (ast.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        const method = ast.isPropertyAccessExpression(callee) ? callee.name.text : ast.isIdentifier(callee) ? callee.text : "";
        const [first, second] = node.arguments;
        if (method === "registerCommand" && first) {
          for (const command of names(first)) add(`${name}:command:${command}`);
        } else if (method === "registerShortcut") {
          add(at("registerShortcut"));
        } else if (method === "onWebCommand" && second) {
          for (const command of names(second)) scan.webCommands.add(`${name}:${command}`);
        } else if (method === "remoteUi") {
          scan.remoteAware.add(`${name}/${path}`);
        } else if (method === "present" && second && ast.isObjectLiteralExpression(second) && property(second, "signal")) {
          // The typed dialog of `pifi.remote-ui.v1`: present(spec, { signal }).
          add(at("present"));
        }
      } else if (ast.isObjectLiteralExpression(node) && property(node, "label")) {
        const command = property(node, "command");
        if (command) {
          const value = head(command, tree);
          if (value.startsWith("/")) add(`${name}:web-action:${value.trim()}`);
        }
        const id = adapter && property(node, "id");
        if (id) add(`${name}:adapter-action:${head(id, tree)}`);
      }
    });
  }
  return scan;
}

// --- Inventory ---------------------------------------------------------------------------
// One entry per user workflow. `sites` maps scanSurfaces() keys, without the package, to the
// number of times each occurs. Paths:
//   generic     Pi's own dialogs carry it; a custom component needs a `chooser` file (default:
//               its own) that asks remoteUi() and picks those dialogs for remote clients
//   structured  a typed dialog through `present`
//   view        a `pifi.web-command.v1` view of the command named by `view`
//   action      a command or adapter action with no custom component
//   client      a component only a local key or click opens; `client` is what replaces it
//   pty         the shell handoff: the program itself runs in PiFi's authorized terminal
//   render      drawing and keys only, never a question; `client` says what a client has instead
// There is deliberately no terminal-only path, and `pty` is only the shell handoff's.

const inCase = (file) => (name) => `${file}.compat.test.ts#${name}`;
const questions = inCase("ask-user-question");
const gate = inCase("tool-gate");
const plan = inCase("plan-mode");
const bg = inCase("bg-panel");
const subagents = inCase("subagents");
const todo = inCase("todo-panel");
const footer = inCase("status-footer");
const surfaces = inCase("surfaces");

const entry = (pkg, workflow, path, fixture, sites, extra = {}) => ({ package: pkg, workflow, path, ...(fixture ? { fixture } : {}), sites, ...extra });
const render = (pkg, workflow, client, sites) => entry(pkg, workflow, "render", undefined, sites, { client });
const once = (...keys) => Object.fromEntries(keys.map((key) => [key, 1]));
const commands = (...names) => once(...names.map((name) => `command:${name}`));

const TERMINAL_ONLY_PROGRAM = "pi-interactive-shell";
const slash = surfaces("runs maintained slash commands from the composer without an unsupported wait");
const dialogs = surfaces("answers the generic dialogs of maintained commands");

export const INVENTORY = [
  // Questions, approvals and plans
  entry("pi-ask-user-question", "answer a questionnaire", "structured", questions("answers the whole questionnaire from one typed dialog in a terminal session"),
    once("src/index.ts#custom", "src/index.ts#present")),
  entry("pi-ask-user-question", "answer a questionnaire through Pi's dialogs", "generic", questions("claims the first dialog and answers the whole sequence from one form"),
    { "src/rpc.ts#select": 1, "src/rpc.ts#input": 2 }),
  entry("pi-tool-gate", "approve or block a held call", "structured", gate("answers a typed approval in a terminal session and runs only what was allowed"),
    { "src/prompt.ts#custom": 1, "src/prompt.ts#select": 2, "src/prompt.ts#input": 2, "src/prompt.ts#editor": 2, "src/portable.ts#present": 3, "adapter-action:{optionActionId()}": 1 }),
  entry("pi-tool-gate", "choose an offered mode", "generic", gate("answers the mode offer through a generic dialog"),
    once("src/index.ts#select")),
  entry("pi-tool-gate", "switch workflow and approvals", "action", gate("switches workflow and approvals from the composer"),
    { "command:mode": 1, "command:approvals": 1, "adapter-action:approvals:": 1, "adapter-action:workflow:": 1, "adapter-action:{actionId}": 1, "src/index.ts#registerShortcut": 2 }),
  entry("pi-tool-gate", "manage permission rules", "generic", gate("manages permission rules through generic dialogs"),
    { "command:gate": 1, "src/rules-command.ts#select": 5, "src/rules-command.ts#input": 1 }),
  entry("pi-plan-mode", "review and decide a plan", "structured", plan("shows the real plan approval and cancellation never implements (terminal)"),
    { "src/approval-picker.ts#custom": 1, "src/approval-picker.ts#select": 2, "src/approval-picker.ts#present": 1, "adapter-action:option-": 1 }),
  entry("pi-plan-mode", "edit a plan under review", "generic", plan("edits the plan in the editor dialog without starting implementation"),
    once("src/inline-plan.ts#editor", "src/external-editor.ts#custom"), { chooser: "src/inline-plan.ts" }),
  entry("pi-plan-mode", "name the saved plan", "structured", plan("names the saved plan from a typed dialog"),
    once("src/plan-name-input.ts#custom", "src/plan-name-input.ts#select", "src/plan-name-input.ts#input", "src/plan-name-input.ts#present")),
  entry("pi-plan-mode", "change planner settings", "structured", plan("changes planner settings from typed controls"),
    once("command:planners", "src/app/frame.ts#custom", "src/remote-view.ts#present")),
  entry("pi-plan-mode", "start planning", "action", plan("starts planning from the composer"),
    once("command:plan", "src/plan.ts#registerShortcut")),
  entry("pi-compact-plan", "choose and review a compaction plan", "generic", surfaces("plans a compaction through generic dialogs"),
    { "command:compact-plan": 1, "src/index.ts#select": 3, "src/text-input.ts#custom": 1, "src/text-input.ts#editor": 1, "src/text-input.ts#input": 1 }),

  // Active work
  entry("pi-bg", "list, read, stop and clear background jobs", "view", bg("lists jobs, reads output and confirms a stop from the web view"),
    { "command:tasks": 1, "command:bashes": 1, "command:ps": 1, "command:bg": 1, "command:stop": 1, "src/index.ts#custom": 2, "src/index.ts#confirm": 2,
      "web-action:/tasks": 2, "web-action:/tasks output": 2, "web-action:/tasks kill": 2, "web-action:/tasks clear --ask": 1, "adapter-action:show:": 2, "adapter-action:stop:": 2 }, { view: "tasks" }),
  entry("pi-subagents", "list, inspect and stop child runs", "view", subagents("lists runs and stops one from the web view"),
    { "command:subagents": 1, "src/index.ts#select": 1, "src/index.ts#input": 1, "src/index.ts#confirm": 1,
      "web-action:/subagents": 3, "web-action:/subagents show": 2, "web-action:/subagents steer": 1, "web-action:/subagents resume": 1, "web-action:/subagents stop": 2,
      "web-action:/subagents stats": 1, "web-action:/subagents stats all": 1,
      "adapter-action:steer:": 1, "adapter-action:resume:": 1, "adapter-action:stop:": 1 }, { view: "subagents" }),
  entry("pi-todo", "view and update todos", "view", todo("views and updates todos from the web view"),
    { "command:todos": 1, "todo.ts#editor": 1, "todo.ts#confirm": 1, "todo.ts#input": 1, "web-action:/todos": 2, "web-action:/todos show": 1, "index.ts#registerShortcut": 1 }, { view: "todos" }),
  entry("pi-herdr", "list child sessions", "view", surfaces("lists Herdr children from the web view"),
    { "command:children": 1, "src/children-activity.ts#custom": 1, "web-action:/children": 3 }, { view: "children" }),

  // Project and review
  entry("pi-herdr", "fork from a tree entry", "structured", surfaces("forks from a picked tree entry"),
    { "command:tree-fork": 1, "command:fork-here": 1, "src/tree-fork.ts#custom": 2, "src/tree-fork.ts#select": 1, "src/tree-fork.ts#present": 1 }),
  entry("pi-herdr", "manage a crew", "action", slash, once("command:crew")),
  entry("pi-issues", "pick and start an issue", "view", surfaces("picks an issue and starts it once"),
    once("command:issue", "src/index.ts#select", "src/index.ts#input", "web-action:/issue"), { view: "issue" }),
  entry("pi-diff-review", "review a diff", "view", surfaces("opens diff scopes from the web view"),
    once("command:diff", "src/index.ts#custom", "web-action:/diff", "web-action:/diff turn"), { view: "diff" }),
  entry("pi-context", "inspect context usage", "view", surfaces("opens context detail from the web view"),
    { "command:context": 1, "src/index.ts#custom": 2, "web-action:/context": 2 }, { view: "context" }),
  entry("pi-trends", "inspect usage trends", "view", surfaces("opens trends from the web view"),
    { "command:trends": 1, "src/index.ts#custom": 1, "web-action:/trends": 2, "web-action:/trends widget on": 1, "web-action:/trends widget off": 1, "src/index.ts#registerShortcut": 1 }, { view: "trends" }),

  // Editor and utility surfaces
  entry("pi-history-search", "search history into the draft", "structured", surfaces("searches history and inserts the picked prompt into the draft"),
    { "command:history-search": 1, "src/index.ts#custom": 1, "src/remote.ts#present": 3 }),
  entry("pi-copy", "copy from the transcript", "structured", surfaces("copies a piece of the transcript without touching the host clipboard"),
    // Both /copy-mode and /yank expose the same search, selection and preview controls.
    { "command:yank": 1, "command:copy-mode": 1, "src/index.ts#custom": 2, "src/remote.ts#present": 3, "src/index.ts#registerShortcut": 2 }),
  entry("pi-copy", "unwrap pasted text", "generic", surfaces("unwraps pasted text through editor dialogs"),
    { "command:paste-unwrap": 1, "src/index.ts#editor": 2 }),
  entry("pi-cc-render", "change display settings", "structured", surfaces("changes display settings from typed controls"),
    { "command:ccstyle": 1, "src/config/panel.ts#custom": 1, "src/config/remote.ts#present": 2 }),
  entry("pi-cc-render", "read a truncated result", "client", surfaces("shows a truncated result in full in the transcript"),
    once("src/renderer/text-preview.ts#custom"), { client: "expandable transcript result" }),
  entry("pi-cc-render", "replay the splash", "action", slash, once("command:splash")),
  entry("pi-vim", "insert a file mention", "structured", surfaces("completes a file mention from the composer"),
    { "command:insert-file": 1, "src/index.ts#custom": 2, "src/remote.ts#present": 2 }),
  entry("pi-stash", "stash and restore a draft", "action", surfaces("stashes and restores a draft"),
    { "command:stash": 1, "adapter-action:push": 2, "adapter-action:load:": 1 }),
  entry(TERMINAL_ONLY_PROGRAM, "run an interactive program", "pty", surfaces("reviews a shell handoff and runs it only from the terminal"),
    once("command:interactive-shell", "src/index.ts#custom", "src/remote.ts#present")),
  entry("pi-mcp-device-login", "sign in with a device code", "structured", surfaces("signs in to an MCP server with a mock device authorization"),
    { "command:mcp-code": 1, "src/index.ts#custom": 1, "src/remote.ts#present": 2 }),

  // Commands and their generic dialogs
  entry("pi-sidebar", "ask in the sidebar and post", "generic", dialogs,
    once("command:sidebar", "src/child.ts#confirm", "src/controller.ts#confirm", "src/controller.ts#select", "src/headsup/headsup.ts#editor", "src/index.ts#registerShortcut")),
  entry("pi-cache-guard", "act on a cache warning", "generic", dialogs,
    { "command:cache-guard": 1, "src/index.ts#select": 6, "src/index.ts#input": 1, "adapter-action:cache:status": 1 }),
  entry("pi-model-families", "choose model families", "generic", dialogs, { "command:families": 1, "src/index.ts#select": 3 }),
  entry("pi-system1", "order System 1 providers", "generic", dialogs, { "command:system1": 1, "src/index.ts#select": 1, "src/ui.ts#select": 3 }),
  entry("pi-rewind", "restore files", "generic", dialogs, once("command:rewind-undo", "src/index.ts#select")),
  entry("pi-ship", "confirm and publish", "generic", dialogs, once("command:ship", "src/ship.ts#confirm")),
  entry("pi-clear-screen", "clear or exit", "action", slash, once("command:clear", "command:exit", "src/index.ts#registerShortcut")),
  entry("pi-mermaid", "inspect a diagram", "action", slash, once("command:mermaid")),
  entry("pi-model-waterfall", "inspect the model waterfall", "action", slash, once("command:waterfall")),
  entry("pi-next-prompt", "control suggestions", "action", slash, once("command:next-prompt")),
  entry("pi-pressure", "inspect usage pressure", "action", slash, once("command:pressure")),
  entry("pi-prose-width", "set prose width", "action", slash, once("command:prose-width")),
  entry("pi-recap", "request a recap", "action", slash, once("command:recap")),
  entry("pi-reload-all", "reload sessions", "action", slash, once("command:reload-all", "command:reload-when-idle")),
  entry("pi-status-footer", "configure the footer", "action", footer("runs the status command from the composer"),
    once("command:status", "src/index.ts#registerShortcut")),

  // Drawing, keys and terminal layout
  render("pi-appearance-resync", "follow the terminal theme", "the client's own theme", once("src/index.ts#setWidget")),
  render("pi-bg", "show the background pill", "Background tracker", { "src/index.ts#onTerminalInput": 1, "src/pill.ts#onTerminalInput": 1, "src/pill.ts#setWidget": 2 }),
  render("pi-cc-render", "draw the terminal transcript", "the web transcript", once(
    "src/feature/compact-thinking.ts#setWidget", "src/feature/shell/startup-header.ts#setHeader",
    "src/renderer/mouse/interaction.ts#setWidget", "src/renderer/mouse/interaction.ts#onTerminalInput")),
  render("pi-clear-screen", "measure and clear the terminal", "none: terminal layout only", once("src/index.ts#setWidget", "src/index.ts#onTerminalInput")),
  render("pi-compact-plan", "show planning progress", "working indicator and Stop", once("src/index.ts#setWidget", "src/index.ts#onTerminalInput")),
  render("pi-copy", "select with the mouse", "browser selection and copy", once("src/fullscreen-selection.ts#setWidget")),
  render("pi-herdr", "watch pane keys", "none: Herdr pane only", once("src/index.ts#onTerminalInput")),
  render("pi-history-search", "open search by key", "Tools: search history", once("src/index.ts#setWidget", "src/index.ts#onTerminalInput")),
  render("pi-interactive-shell", "measure the terminal", "PiFi terminal view", once("src/index.ts#setWidget")),
  render("pi-mermaid", "draw diagrams", "web Markdown diagrams", once("src/index.ts#setWidget", "src/index.ts#onTerminalInput")),
  render("pi-next-prompt", "offer a suggestion", "composer suggestion", { "src/index.ts#setWidget": 2, "src/index.ts#onTerminalInput": 1 }),
  render("pi-plan-mode", "draw the review and composer", "plan card and composer", once(
    "src/plan-review-viewport.ts#setWidget", "src/plan-review-viewport.ts#onTerminalInput",
    "src/settings-cycle-input.ts#setEditorComponent", "src/settings-cycle-input.ts#onTerminalInput")),
  render("pi-recap", "show the recap", "recap in the transcript", { "src/index.ts#setWidget": 2, "src/index.ts#onTerminalInput": 1 }),
  render("pi-reload-all", "show reload progress", "Reload tracker", { "src/index.ts#setWidget": 2, "src/index.ts#onTerminalInput": 1, "src/progress.ts#setWidget": 1 }),
  render("pi-select-nav", "move in terminal menus", "touch and keyboard menus", once("src/index.ts#setWidget", "src/index.ts#onTerminalInput")),
  render("pi-sidebar", "show the panel and heads-up", "Sidebar tracker", once(
    "src/controller.ts#setWidget", "src/controller.ts#onTerminalInput", "src/headsup/headsup.ts#setWidget")),
  render("pi-stash", "hold the draft in the editor", "composer draft and Stash tracker", { "src/index.ts#setEditorComponent": 2 }),
  render("pi-status-footer", "draw the footer", "composer trackers", {
    "src/index.ts#setFooter": 1, "src/index.ts#setEditorComponent": 2,
    "src/settings-cycle-input.ts#setEditorComponent": 1, "src/settings-cycle-input.ts#onTerminalInput": 1 }),
  render("pi-sticky-last-prompt", "pin the last prompt", "the web transcript", once("src/index.ts#setWidget")),
  render("pi-subagents", "show and complete runs", "Subagents tracker and composer mentions", {
    "src/index.ts#addAutocompleteProvider": 1, "src/index.ts#onTerminalInput": 1, "src/ui/fleet.ts#setWidget": 2,
    "src/ui/fleet.ts#onTerminalInput": 1, "src/ui/viewer-overlay.ts#setWidget": 1, "src/ui/widget.ts#setWidget": 1 }),
  render("pi-tool-gate", "cycle modes from the editor", "mode picker", once(
    "src/settings-cycle-input.ts#setEditorComponent", "src/settings-cycle-input.ts#onTerminalInput")),
  render("pi-trends", "show the trend widget", "trends view", once("src/index.ts#setWidget")),
  render("pi-vim", "edit with vim keys", "the composer", once("src/index.ts#setEditorComponent")),
];

export function checkInventory(scan, inventory = INVENTORY) {
  const problems = [...scan.problems];
  const claimed = new Set();
  for (const item of inventory) {
    const label = `${item.package} "${item.workflow}"`;
    const keys = [];
    for (const [site, count] of Object.entries(item.sites ?? {})) {
      const key = /^(?:command|web-action|adapter-action):/.test(site) ? `${item.package}:${site}` : `${item.package}/${site}`;
      keys.push(key);
      if (claimed.has(key)) problems.push(`${label}: ${key} is declared twice`);
      claimed.add(key);
      const found = scan.sites.get(key) ?? 0;
      if (found !== count) problems.push(`${label}: stale declaration ${key}: declared ${count}, found ${found}`);
    }
    if (!keys.length) problems.push(`${label}: names no call site`);
    const member = (key) => (/:(?:command|web-action|adapter-action):/.test(key) ? "" : key.slice(key.lastIndexOf("#") + 1));
    const custom = keys.filter((key) => member(key) === "custom");
    if (item.path !== "render" && !/^[\w.-]+\.compat\.test\.ts#\S.*$/.test(item.fixture ?? "")) {
      problems.push(`${label}: missing fixture (name it as <file>.compat.test.ts#<case>)`);
    }
    switch (item.path) {
      case "structured":
        if (!keys.some((key) => member(key) === "present")) problems.push(`${label}: silent fallback, declared structured with no present() producer`);
        break;
      case "generic":
        if (!keys.some((key) => GENERIC.includes(member(key)))) problems.push(`${label}: silent fallback, declared generic with no Pi dialog call`);
        for (const key of custom) {
          const file = item.chooser ? `${item.package}/${item.chooser}` : key.slice(0, key.lastIndexOf("#"));
          if (!scan.remoteAware.has(file)) problems.push(`${label}: silent fallback, ${key} is a custom component and ${file} never checks remoteUi()`);
        }
        break;
      case "client":
        if (!item.client) problems.push(`${label}: name the client counterpart`);
        if (keys.some((key) => key.startsWith(`${item.package}:command:`))) {
          problems.push(`${label}: silent fallback, a command a client can run needs a remote form`);
        }
        break;
      case "pty":
        if (item.package !== TERMINAL_ONLY_PROGRAM) problems.push(`${label}: pty is only the shell handoff of ${TERMINAL_ONLY_PROGRAM}`);
        break;
      case "view":
        if (!scan.webCommands.has(`${item.package}:${item.view}`)) problems.push(`${label}: silent fallback, /${item.view} registers no web view`);
        if (!scan.sites.has(`${item.package}:command:${item.view}`)) problems.push(`${label}: /${item.view} is not a registered command`);
        break;
      case "action":
        if (custom.length) problems.push(`${label}: an action cannot answer a custom component (${custom.join(", ")})`);
        break;
      case "render":
        for (const key of keys) {
          if (!RENDER.has(member(key)) && member(key) !== "registerShortcut") problems.push(`${label}: ${key} can block or act and cannot be rendering only`);
        }
        if (!item.client) problems.push(`${label}: name the client counterpart`);
        break;
      default:
        problems.push(`${label}: unsupported path ${JSON.stringify(item.path)}; terminal-only is not a pass`);
    }
  }
  for (const [key, count] of [...scan.sites].sort()) {
    if (!claimed.has(key)) problems.push(`uncovered workflow: ${key} (${count}); add it to INVENTORY in scripts/pifi-surfaces.mjs`);
  }
  return problems;
}

// --- Fixtures ----------------------------------------------------------------------------

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `it`/`test` titles that run. `.skip` and `.todo` do not count; `skipIf` does. */
function cases(tree) {
  const titles = [];
  each(tree, (node) => {
    if (!ast.isCallExpression(node) || !node.arguments[0]) return;
    let callee = node.expression;
    const modifiers = [];
    while (ast.isCallExpression(callee) || ast.isPropertyAccessExpression(callee)) {
      if (ast.isPropertyAccessExpression(callee)) modifiers.push(callee.name.text);
      callee = callee.expression;
    }
    if (!ast.isIdentifier(callee) || !["it", "test"].includes(callee.text)) return;
    if (modifiers.some((m) => m === "skip" || m === "todo")) return;
    const title = node.arguments[0];
    const whole = literal(title);
    if (whole !== undefined) titles.push(new RegExp(`^${escape(whole)}$`));
    else if (ast.isTemplateExpression(title) && title.head.text) {
      titles.push(new RegExp(`^${[title.head.text, ...title.templateSpans.map((s) => s.literal.text)].map(escape).join(".*")}$`));
    }
  });
  return titles;
}

export function checkFixtures(coreDir, inventory = INVENTORY) {
  const root = realpathSync(coreDir);
  const dir = join(root, "packages/host-agent/test/compat");
  const wanted = new Map(); // file -> case names
  for (const { fixture } of inventory) {
    if (!fixture) continue;
    const split = fixture.indexOf("#");
    const file = fixture.slice(0, split);
    (wanted.get(file) ?? wanted.set(file, new Set()).get(file)).add(fixture.slice(split + 1));
  }
  const problems = [];
  const present = [...wanted.keys()].filter((file) => {
    const ok = basename(file) === file && existsSync(join(dir, file));
    if (!ok) problems.push(`missing fixture file ${file} (cases: ${[...wanted.get(file)].join("; ")})`);
    return ok;
  });
  if (!present.length) return problems;
  problems.push(...parse(root, present.map((file) => join(dir, file)), (path, tree) => {
    const titles = cases(tree);
    for (const name of wanted.get(basename(path))) {
      if (!titles.some((title) => title.test(name))) problems.push(`missing fixture case ${basename(path)}#${name}`);
    }
  }));
  return problems;
}
