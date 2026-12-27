#!/usr/bin/env node
// Bump Casks/agent-quarter.rb to a new release: version + the two
// arch sha256s. Run by the release workflow after the GitHub
// Release is published, so `brew upgrade` sees the new version
// without anyone hand-editing hashes.
//
// Usage: node scripts/update-cask.mjs <version> <arm64-sha256> <x64-sha256>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [version, armSha, intelSha] = process.argv.slice(2);
const shaRe = /^[0-9a-f]{64}$/;
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !shaRe.test(armSha ?? '') || !shaRe.test(intelSha ?? '')) {
  console.error('Usage: node scripts/update-cask.mjs <version> <arm64-sha256> <x64-sha256>');
  process.exit(1);
}

const path = join(root, 'Casks', 'agent-quarter.rb');
let cask = readFileSync(path, 'utf8');

function replaceOnce(pattern, replacement, label) {
  if (!pattern.test(cask)) {
    console.error(`update-cask: could not find ${label} in Casks/agent-quarter.rb`);
    process.exit(1);
  }
  cask = cask.replace(pattern, replacement);
}

replaceOnce(/version "[^"]+"/, `version "${version}"`, 'version');
replaceOnce(/(on_arm do\s*\n\s*sha256 ")[0-9a-f]{64}(")/, `$1${armSha}$2`, 'on_arm sha256');
replaceOnce(/(on_intel do\s*\n\s*sha256 ")[0-9a-f]{64}(")/, `$1${intelSha}$2`, 'on_intel sha256');

writeFileSync(path, cask);
console.log(
  `Casks/agent-quarter.rb -> ${version} (arm64 ${armSha.slice(0, 12)}…, x64 ${intelSha.slice(0, 12)}…)`,
);
