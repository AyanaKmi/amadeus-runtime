// Import smoke test for the self-contained migrated subset.
// No network, no config files, no credentials, no data/ reads.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');
const files = [];
const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
};
walk(srcRoot);
files.sort();
let failed = 0;
for (const file of files) {
  try {
    await import(pathToFileURL(file).href);
  } catch (error) {
    failed += 1;
    console.error('IMPORT_FAIL', path.relative(srcRoot, file), error?.message ?? error);
  }
}
if (failed) {
  console.error(JSON.stringify({ status: 'FAIL', suite: 'import', files: files.length, failed }));
  process.exit(1);
}
console.log(JSON.stringify({ status: 'PASS', suite: 'import', files: files.length, failed: 0 }));
