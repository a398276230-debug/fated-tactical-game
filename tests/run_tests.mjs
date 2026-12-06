import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const requested = new Set(process.argv.slice(2).map(value => value.replace(/^--tier=/, '').toUpperCase()));
const include = requested.size ? requested : new Set(['L1', 'L2']);
const files = fs.readdirSync(root)
  .filter(name => name.endsWith('_tests.mjs') && name !== 'unit_tests.mjs' && name !== 'run_tests.mjs')
  .sort();
const selected = [];
const missing = [];
for (const name of files) {
  const first = fs.readFileSync(path.join(root, name), 'utf8').split(/\r?\n/, 1)[0];
  const match = /^\/\/ @tier (L[123])(?: |$)/.exec(first);
  if (!match) missing.push(name);
  else if (include.has(match[1])) selected.push({ name, tier: match[1] });
}
if (missing.length) {
  console.error(`Unclassified test files: ${missing.join(', ')}`);
  process.exit(1);
}
const started = performance.now();
for (const { name } of selected) await import(pathToFileURL(path.join(root, name)));
process.on('exit', code => {
  console.log(`TEST_RUNNER tier=${[...include].join('+')} files=${selected.length} failedFiles=${code ? 1 : 0} elapsedMs=${Math.round(performance.now() - started)}`);
});
