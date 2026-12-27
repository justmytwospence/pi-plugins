import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const components = manifest.pi.extensions.map(p => p.split('/')[2]);
const { transcriptHelpers } = await import('./sync-transcript-helpers.mjs');
for (const { source, copies } of transcriptHelpers) {
  const expected = readFileSync(resolve(root, source), 'utf8');
  for (const copy of copies) assert.equal(readFileSync(resolve(root, copy), 'utf8'), expected, `generated transcript helper drift: ${copy}`);
}
const identical = [
  ['pi-cc-render','pi-copy','pi-history-search','pi-interactive-shell','pi-mcp-device-login','pi-vim'].map(p => `packages/${p}/src/pifi-present.ts`),
  ['pi-ask-user-question','pi-plan-mode','pi-tool-gate','pi-compact-plan'].map(p => `packages/${p}/src/pifi-remote.ts`),
  ['pi-context','pi-cc-render'].map(p => `packages/${p}/src/context-metadata.ts`),
  ['pi-plan-mode','pi-status-footer','pi-sidebar','pi-compact-plan','pi-cache-guard','pi-subagents'].map(p => `packages/${p}/src/routed-model.ts`),
  ['pi-status-footer','pi-tool-gate','pi-plan-mode','pi-context','pi-cache-guard','pi-cc-render','pi-system1','pi-sidebar'].map(p => `packages/${p}/src/footer-actions.ts`),
  ['pi-sidebar','pi-subagents','pi-plan-mode'].map(p => `packages/${p}/src/family-contract.ts`),
  ['pi-status-footer','pi-tool-gate','pi-plan-mode'].map(p => `packages/${p}/src/workflow-ui.ts`),
  ['pi-tool-gate','pi-plan-mode','pi-status-footer'].map(p => `packages/${p}/src/settings-cycle.ts`),
  ['pi-tool-gate','pi-plan-mode','pi-status-footer'].map(p => `packages/${p}/src/settings-cycle-input.ts`),
  ['pi-bg','pi-subagents','pi-plan-mode','pi-herdr','pi-ship'].map(p => `packages/${p}/src/activity.ts`),
  ['pi-bg','pi-status-footer','pi-subagents'].map(p => `packages/${p}/src/working-message.ts`),
  ['packages/pi-plan-mode/src/app/pi-chat.ts','packages/pi-sidebar/src/pi-chat.ts','packages/pi-subagents/src/ui/pi-chat.ts'],
  ['pi-copy','pi-next-prompt','pi-subagents','pi-tool-gate'].map(p => `packages/${p}/src/jev.ts`),
  ['pi-system1','pi-copy','pi-next-prompt','pi-subagents','pi-tool-gate','pi-sidebar','pi-cache-guard','pi-plan-mode','pi-ship'].map(p => `packages/${p}/src/system1.ts`),
  ['pi-system1','pi-status-footer','pi-cc-render'].map(p => `packages/${p}/src/system1-contract.ts`),
  ['pi-model-families','pi-subagents','pi-plan-mode','pi-cc-render','pi-model-waterfall','pi-status-footer'].map(p => `packages/${p}/src/model-families.ts`),
  ['pi-model-waterfall','pi-status-footer','pi-cc-render','pi-subagents','pi-plan-mode'].map(p => `packages/${p}/src/waterfall-contract.ts`),
  ['pi-plan-mode','pi-status-footer'].map(p => `packages/${p}/src/plan-pair-contract.ts`),
  ['pi-copy','pi-next-prompt','pi-subagents'].map(p => `packages/${p}/src/transcript.ts`),
  ['pi-copy','pi-ship','pi-subagents','pi-next-prompt','pi-tool-gate','pi-mcp-json'].map(p => `packages/${p}/src/config.ts`),
  [...['pi-copy','pi-ship','pi-subagents','pi-next-prompt','pi-tool-gate','pi-mcp-json','pi-cache-guard','pi-model-waterfall','pi-pressure','pi-trends','pi-issues','pi-herdr'].map(p => `packages/${p}/src/project-config.ts`), 'packages/pi-todo/project-config.ts'],
  ['pi-subagents','pi-ship'].map(p => `packages/${p}/src/subagents-run-contract.ts`),
  ['pi-diff-review','pi-ship'].map(p => `packages/${p}/src/diff-review-contract.ts`),
  ['pi-ask-user-question','pi-copy','pi-tool-gate','pi-system1'].map(p => `packages/${p}/src/herdr.ts`),
  ['pi-plan-mode','pi-compact-plan'].map(p => `packages/${p}/src/editor-contract.ts`),
  ['pi-plan-mode','pi-compact-plan'].map(p => `packages/${p}/src/herdr-blocked.ts`),
  ['pi-plan-mode','pi-compact-plan'].map(p => `packages/${p}/src/review-card.ts`),
  ['packages/pi-cc-render/src/renderer/tool/bash-layout.ts','packages/pi-tool-gate/src/bash-layout.ts'],
  ['pi-tool-gate','pi-herdr','pi-subagents','pi-sidebar'].map(p => `packages/${p}/src/read-only-call.ts`),
  ['pi-tool-gate','pi-plan-mode','pi-sidebar'].map(p => `packages/${p}/src/shell-reads.ts`),
];
for (const group of identical) {
  const expected = readFileSync(resolve(root, group[0]), 'utf8');
  for (const file of group.slice(1)) assert.equal(readFileSync(resolve(root,file),'utf8'),expected, `intentional helper copy drift: ${file}`);
}
const shared = resolve(root,'evals','shared');
// The shared eval helpers are never loaded as an extension and no package can supply their
// dependencies, so they use Node built-ins and each other only.
for (const entry of readdirSync(shared)) {
  if (!entry.endsWith('.ts')) continue;
  for (const match of readFileSync(resolve(shared,entry),'utf8').matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
    assert(match[1].startsWith('node:') || match[1].startsWith('./'),`evals/shared/${entry} may import Node built-ins and its siblings only: ${match[1]}`);
  }
}
// The target list is explicit: evals/targets.ts imports the shared helpers and the packages' `eval/<id>.target.ts`
// files and nothing else, and every such file is listed there, named after the id it declares.
const targetsFile = readFileSync(resolve(root,'evals','targets.ts'),'utf8');
for (const match of targetsFile.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
  assert(/^\.\/shared\/[\w.-]+\.ts$/.test(match[1]) || /^\.\.\/packages\/pi-[\w-]+\/eval\/[\w-]+\.target\.ts$/.test(match[1]),`evals/targets.ts may import shared helpers and packages' eval targets only: ${match[1]}`);
}
for (const name of readdirSync(resolve(root,'packages'))) {
  const evalDir = resolve(root,'packages',name,'eval');
  if (!existsSync(evalDir)) continue;
  for (const entry of readdirSync(evalDir)) {
    if (!entry.endsWith('.target.ts')) continue;
    const stem = entry.slice(0,-'.target.ts'.length);
    assert(targetsFile.includes(`../packages/${name}/eval/${entry}`),`evals/targets.ts must import packages/${name}/eval/${entry}`);
    const code = readFileSync(resolve(evalDir,entry),'utf8');
    assert(/export\s+default\s+defineEval\s*\(/.test(code),`${name}/eval/${entry} must default-export defineEval({...})`);
    assert.equal(code.match(/^\s*id:\s*["']([^"']+)["']/m)?.[1],stem,`${name}/eval/${entry} must declare id: "${stem}"`);
    assert.equal(code.match(/^\s*package:\s*["']([^"']+)["']/m)?.[1],name,`${name}/eval/${entry} must declare package: "${name}"`);
  }
}
const hosts = new Set(['@earendil-works/pi-ai','@earendil-works/pi-agent-core','@earendil-works/pi-coding-agent','@earendil-works/pi-tui','typebox']);
function* files(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    const path = resolve(dir,entry.name);
    if (entry.isDirectory()) { if (!['node_modules','.git','test','tests'].includes(entry.name)) yield* files(path); }
    else if (/\.(?:ts|js|mjs)$/.test(entry.name)) yield path;
  }
}
for (const name of components) {
  const component = resolve(root,'packages',name);
  const pkg = JSON.parse(readFileSync(resolve(component,'package.json'),'utf8'));
  assert(existsSync(resolve(component,'LICENSE')),`${name} keeps its license`);
  assert.equal(pkg.version,manifest.version,`${name} must use the suite version`);
  assert.equal(pkg.repository?.url,manifest.repository.url,`${name} repository metadata`);
  assert.equal(pkg.repository?.directory,`packages/${name}`);
  for (const file of files(component)) {
    const code = readFileSync(file,'utf8');
    for (const match of code.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      const spec = match[1];
      if (spec.startsWith('.')) {
        const dest = resolve(dirname(file),spec);
        // Evals are dev-only and may use the shared eval helpers; nothing else may leave the component.
        const sharedEval = relative(component,file).startsWith(`eval${sep}`) && !relative(shared,dest).startsWith('..');
        assert(sharedEval || !relative(component,dest).startsWith('..'),`${name} imports a runtime sibling: ${relative(root,file)} -> ${spec}`);
      }
      const host = [...hosts].find(h => spec === h || spec.startsWith(h+'/'));
      if (host) assert.equal(pkg.peerDependencies?.[host],'*',`${name} must declare host peer ${host}`);
    }
  }
  const lockPath = resolve(component,'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath,'utf8'));
    assert.equal(lock.version,manifest.version,`${name} lock version`);
    assert.equal(lock.packages?.['']?.version,manifest.version,`${name} lock root version`);
  }
}
// Adapters ship with the independently selectable component, not a runtime sibling or host SDK.
// Each keeps an identical copy of PiFi's contract type file and the same feature guard.
const SUPPORTS = `const supports = (ctx: { readonly features?: readonly string[] }, feature: AdapterFeature): boolean =>
  ctx.features?.includes(feature) === true;`;
const contracts = [];
for (const entry of manifest.pifi.adapter) {
  const dir = resolve(root,entry);
  const componentName = relative(resolve(root,'packages'),dir).split(sep)[0];
  assert(components.includes(componentName),`adapter belongs to a selectable component: ${entry}`);
  const component = resolve(root,'packages',componentName);
  assert(!relative(component,dir).startsWith('..'),`adapter must stay inside its component: ${entry}`);
  const pkg = JSON.parse(readFileSync(resolve(component,'package.json'),'utf8'));
  const adapter = JSON.parse(readFileSync(resolve(dir,'pifi-adapter.json'),'utf8'));
  assert.equal(adapter.target.extension,pkg.name,`adapter targets its own component: ${entry}`);
  assert(adapter.target.entrypoints?.length,`adapter declares target entrypoints: ${entry}`);
  for (const target of adapter.target.entrypoints) {
    assert(!target.startsWith('/') && !relative(component,resolve(component,target)).startsWith('..'),`target entrypoint stays inside component: ${target}`);
    assert(existsSync(resolve(component,target)),`target entrypoint exists: ${target}`);
    assert(pkg.pi?.extensions ? pkg.pi.extensions.some(p => resolve(component,p) === resolve(component,target)) : target === 'index.ts',
      `target entrypoint is independently selectable: ${entry} -> ${target}`);
  }
  assert(existsSync(resolve(component,'test/pifi.test.ts')) || existsSync(resolve(dir,'pifi.test.ts')),
    `adapter has a package-owned test: ${entry}`);
  const server = resolve(dir,adapter.server);
  assert(!relative(dir,server).startsWith('..'),`adapter entry stays inside its directory: ${entry}`);
  // The only import an adapter may have is the type-only one of its own contract copy: Node erases
  // it, so the host still imports exactly one self-contained module.
  const code = readFileSync(server,'utf8').replace(/^import type \{[^}]*\} from "\.\/contract\.ts";$/gm,'');
  assert(!/^\s*(?:import\b|export\s+(?:type\s+)?(?:\*|\{))|\bimport\s*\(/m.test(code),`adapter is self-contained: ${entry}`);
  if (/\bfeatures\b/.test(code)) assert(code.includes(SUPPORTS),`adapter guards contract v2 features with the shared supports(): ${entry}`);
  contracts.push(relative(root,resolve(dir,'contract.ts')));
  const loaded = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',
    `const m = await import(${JSON.stringify(pathToFileURL(server).href)}); if (!m.default) process.exit(1);`],
    { cwd: component, encoding: 'utf8', timeout: 10000 });
  assert.equal(loaded.status,0,`adapter independently loads: ${entry}\n${loaded.stderr}`);
}
for (const file of contracts.slice(1)) {
  assert.equal(readFileSync(resolve(root,file),'utf8'),readFileSync(resolve(root,contracts[0]),'utf8'),`PiFi contract copy drift: ${file}`);
}
const skillCheck = spawnSync(process.execPath, [
  '.agents/skills/pifi-plugin-development/scripts/check.mjs',
  '--lock', 'skills-lock.json', '--mirror', '.claude/skills/pifi-plugin-development',
], { cwd: root, encoding: 'utf8' });
assert.equal(skillCheck.status, 0, `PiFi skill integrity: ${skillCheck.stdout}${skillCheck.stderr}`);
const { plugins } = await import('../site/src/data/plugins.mjs');
const names = plugins.map(p => p.id ?? p.name ?? p.slug);
assert.deepEqual(new Set(names),new Set(components),'public catalog matches selectable manifest');
console.log(`PASS ${components.length} component metadata, host peers, runtime independence, package-local adapters/entrypoints/tests, helper parity, shared eval helpers, eval target registry and public catalog`);
