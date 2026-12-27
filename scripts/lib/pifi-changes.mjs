// Compatibility depends on every package, including new and private ones, and these root inputs.
const rootInputs = new Set([
  'package.json', 'package-lock.json', '.nvmrc', '.github/compat-pifi.json',
  '.github/workflows/pifi.yml', 'scripts/check-pifi.mjs',
  'scripts/check-changed.mjs', 'scripts/check-changed.test.mjs',
  'scripts/lib/pifi-changes.mjs', 'scripts/test-contracts.mjs',
  'scripts/pifi-surfaces.mjs', 'scripts/pifi-surfaces.test.mjs',
]);

export const needsPiFi = (paths) => paths.some((path) => path.startsWith('packages/') || rootInputs.has(path));
