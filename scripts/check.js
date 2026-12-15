'use strict';

/**
 * Small pre-release check: every source file parses, the installer shell script
 * parses, and the packaged build keeps the security fuses that are easy to drop
 * by accident. This is not a test suite; it prints what it checked and exits
 * non-zero on the first failure.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function fail(message) {
  console.error(`check failed: ${message}`);
  process.exit(1);
}

function filesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const jsFiles = filesUnder(path.join(ROOT, 'src')).concat(filesUnder(path.join(ROOT, 'scripts')));
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    fail(`${path.relative(ROOT, file)} does not parse:\n${error.stderr || error.message}`);
  }
}

try {
  execFileSync('sh', ['-n', path.join(ROOT, 'install.sh')], { stdio: 'pipe' });
} catch (error) {
  fail(`install.sh does not parse:\n${error.stderr || error.message}`);
}

const fuses = pkg.build?.electronFuses ?? {};
const requiredFuses = {
  runAsNode: false,
  enableCookieEncryption: true,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
};
for (const [name, expected] of Object.entries(requiredFuses)) {
  if (fuses[name] !== expected) {
    fail(`build.electronFuses.${name} must stay ${expected} (found ${String(fuses[name])})`);
  }
}

console.log(`check ok: ${jsFiles.length} JS files, install.sh, ${Object.keys(requiredFuses).length} fuses`);
