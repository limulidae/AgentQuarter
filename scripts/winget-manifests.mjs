#!/usr/bin/env node
/**
 * Generate the winget manifests for one release.
 *
 *   node scripts/winget-manifests.mjs --version 0.3.1 --sha256 <hex>
 *   node scripts/winget-manifests.mjs --version 0.3.1 --zip release/AgentQuarter-0.3.1-win-x64.zip
 *
 * Writes packaging/winget/<version>/Limulidae.AgentQuarter*.yaml,
 * ready to copy into a fork of microsoft/winget-pkgs at
 * manifests/l/Limulidae/AgentQuarter/<version>/ and open a PR.
 * See packaging/winget/README.md for the submission steps and why
 * future bumps are not fully automatic (cross-repo PRs cannot be
 * made with this repo's GITHUB_TOKEN alone).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const version = (opt('--version') ?? '').replace(/^v/, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('Usage: node scripts/winget-manifests.mjs --version X.Y.Z (--sha256 <hex> | --zip <path>)');
  process.exit(1);
}
let sha256 = opt('--sha256');
if (!sha256 && opt('--zip')) {
  sha256 = createHash('sha256')
    .update(readFileSync(resolve(opt('--zip'))))
    .digest('hex');
}
if (!/^[0-9a-fA-F]{64}$/.test(sha256 ?? '')) {
  console.error('A 64-hex SHA256 of the Windows zip is required (--sha256 or --zip).');
  process.exit(1);
}
sha256 = sha256.toUpperCase();

const url = `https://github.com/limulidae/AgentQuarter/releases/download/v${version}/AgentQuarter-${version}-win-x64.zip`;
const schema = '1.28.0';
const outDir = join(root, 'packaging', 'winget', version);
mkdirSync(outDir, { recursive: true });

const files = {
  'Limulidae.AgentQuarter.yaml': `# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.${schema}.schema.json
PackageIdentifier: Limulidae.AgentQuarter
PackageVersion: "${version}"
DefaultLocale: en-US
ManifestType: version
ManifestVersion: ${schema}
`,
  'Limulidae.AgentQuarter.installer.yaml': `# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.${schema}.schema.json
PackageIdentifier: Limulidae.AgentQuarter
PackageVersion: "${version}"
InstallerType: zip
NestedInstallerType: portable
NestedInstallerFiles:
  - RelativeFilePath: 'Agent Quarter\\Agent Quarter.exe'
# The exe runs beside its runtime/ and app/ folders; without this,
# winget would link the exe alone into WinGet\\Links and it would
# not find them.
ArchiveBinariesDependOnPath: true
UpgradeBehavior: uninstallPrevious
Installers:
  - Architecture: x64
    InstallerUrl: "${url}"
    InstallerSha256: "${sha256}"
ManifestType: installer
ManifestVersion: ${schema}
`,
  'Limulidae.AgentQuarter.locale.en-US.yaml': `# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.${schema}.schema.json
PackageIdentifier: Limulidae.AgentQuarter
PackageVersion: "${version}"
PackageLocale: en-US
Publisher: Limulidae
PublisherUrl: https://github.com/limulidae
PublisherSupportUrl: https://github.com/limulidae/AgentQuarter/issues
PackageName: Agent Quarter
PackageUrl: https://github.com/limulidae/AgentQuarter
License: AGPL-3.0-only
LicenseUrl: https://github.com/limulidae/AgentQuarter/blob/main/LICENSE
ShortDescription: A pretty virtual office for your AI company — departments, a full org chart, and agents on any model, including your own.
Description: Agent Quarter is a local-first virtual office for AI agents. Build an organization chart of departments and employees, connect the AI subscriptions you already pay for (or API keys, or your own internal model), assign tasks, watch employees hand work to each other, and approve outward actions before they happen. Your subscriptions and keys stay on your computer.
Tags:
  - ai-agents
  - agent-office
  - automation
  - org-chart
ReleaseNotesUrl: https://github.com/limulidae/AgentQuarter/releases/tag/v${version}
ManifestType: defaultLocale
ManifestVersion: ${schema}
`,
};

for (const [name, content] of Object.entries(files)) {
  writeFileSync(join(outDir, name), content);
  console.log(`wrote packaging/winget/${version}/${name}`);
}
console.log(`InstallerUrl: ${url}`);
console.log(`InstallerSha256: ${sha256}`);
