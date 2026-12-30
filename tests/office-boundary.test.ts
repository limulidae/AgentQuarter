import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';

/**
 * The office must stay a client like any other: it knows the company
 * through the protocol only. This fails as soon as something in office/
 * (or in what it uses) reaches for the backend's code or its /api.
 */

const root = process.cwd();

function filesIn(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return filesIn(path);
    return /\.(ts|tsx|js|mjs|css)$/.test(entry.name) ? [path] : [];
  });
}

/** Everything a text pulls in: import, export from, import(), require, new URL, CSS @import. */
function importsIn(text: string): string[] {
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"`]([^'"`]+)['"`]/g,
    /\bimport\s*['"`]([^'"`]+)['"`]/g,
    /\b(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]/g,
    /\bnew URL\(\s*['"`](\.[^'"`]+)['"`]/g,
    /@import\s+(?:url\()?['"]([^'"]+)['"]/g,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[1]));
}

const importsOf = (file: string): string[] => importsIn(readFileSync(join(root, file), 'utf8'));

const MAY_USE: Record<string, { folders: string[]; packages: string[] }> = {
  office: {
    folders: ['office', 'protocol', 'ui'],
    packages: ['react', 'react-dom', 'react-dom/client', 'three'],
  },
  ui: { folders: ['ui', 'protocol'], packages: ['react', 'react-dom', 'react-dom/client'] },
  protocol: { folders: ['protocol'], packages: [] },
};

function wrongImports(folder: string, file: string): string[] {
  const { folders, packages } = MAY_USE[folder];
  return importsOf(file).filter((name) => {
    if (!name.startsWith('.')) return !packages.includes(name);
    const target = relative(root, resolve(root, dirname(file), name));
    return !folders.includes(target.split(/[\\/]/)[0]);
  });
}

for (const folder of Object.keys(MAY_USE)) {
  test(`${folder}/ uses nothing of the backend`, () => {
    const files = filesIn(folder);
    assert.ok(files.length > 0, `${folder}/ exists`);
    const wrong = files.flatMap((file) => wrongImports(folder, file).map((name) => `${file} uses ${name}`));
    assert.deepEqual(wrong, [], 'An office may only use the protocol. See protocol/SPEC.md.');
  });
}

test('the office never calls /api, not even as text', () => {
  const wrong = [...filesIn('office'), ...filesIn('ui'), ...filesIn('protocol')].filter((file) =>
    /['"`/]api\/|\bfetch\(\s*['"`]\/(?!office\/)/.test(readFileSync(join(root, file), 'utf8')),
  );
  assert.deepEqual(wrong, []);
});

test('the check itself notices every way in', () => {
  const samples = [
    ["import { x } from '../server/store.js';", '../server/store.js'],
    ["import type { Task } from '../shared/types';", '../shared/types'],
    ["export * from '../src/api';", '../src/api'],
    ["const a = import('../server/index.js');", '../server/index.js'],
    ["import '../src/styles.css';", '../src/styles.css'],
    ["import {\n  a,\n  b,\n} from '../shared/budget';", '../shared/budget'],
  ];
  for (const [code, expected] of samples) {
    assert.ok(importsIn(code).includes(expected), code);
  }
});
