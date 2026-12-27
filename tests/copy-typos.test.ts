import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A user spotted "let' s" in the first-run wizard title. Pin the
// title and scan user-facing copy for apostrophe-space typos
// (let' s / don' t / it' s), straight or curly.
const root = process.cwd();
const read = (f: string) => readFileSync(join(root, f), 'utf8');

test('wizard welcome title has no apostrophe-space typo', () => {
  assert.ok(read('src/i18n.ts').includes("let's build your AI office"));
});

test('user-facing copy has no apostrophe-space typos', () => {
  const pattern = /[A-Za-z]['\u2019] [a-z]\b/;
  for (const f of ['src/i18n.ts', 'src/i18n-zh.ts', 'shared/services.ts', 'site/index.html', 'README.md']) {
    assert.ok(!pattern.test(read(f)), `${f} contains an apostrophe-space typo`);
    // Curly apostrophes render with a visible gap in the app font
    // (users read "OpenAI' s"); user copy uses ASCII apostrophes.
    assert.ok(!read(f).includes('\u2019'), `${f} contains a curly apostrophe`);
  }
});

test('homepage auto-detects language and remembers the choice', () => {
  const site = read('site/index.html');
  assert.match(site, /navigator\.language/);
  assert.match(site, /localStorage\.getItem\('aq-lang'\)/);
  assert.match(site, /localStorage\.setItem\('aq-lang'/);
  assert.match(site, /id="langBtn"/);
  assert.ok(read('README.md').includes('[繁體中文](README.zh-TW.md)'));
  assert.ok(read('README.zh-TW.md').includes('[English](README.md)'));
});
