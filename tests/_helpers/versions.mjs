import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_WORLDBOOK_VERSION } from '../../src/tavern/version-check.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const projectVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
export const builtinWorldbookVersion = BUILTIN_WORLDBOOK_VERSION;
export const semverText = /^v\d+\.\d+\.\d+$/;
export const fixtureWorldbookVersion = 'v0.5.0';
