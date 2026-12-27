import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SERVICES } from '../shared/services.js';
import { enMessages } from '../src/i18n.js';
import { zh } from '../src/i18n-zh.js';

const MESSAGES = { en: enMessages, 'zh-TW': zh };

test('service badges are unique monograms, never emoji/glyphs', () => {
  const seen = new Set<string>();
  for (const def of SERVICES) {
    assert.match(def.monogram, /^[A-Za-z][A-Za-z+]$/, `${def.id} monogram`);
    assert.ok(!seen.has(def.monogram), `${def.id} monogram duplicates another service`);
    seen.add(def.monogram);
  }
});

test('EN and zh-TW message catalogs have identical keys', () => {
  assert.deepEqual(Object.keys(MESSAGES['zh-TW']).sort(), Object.keys(MESSAGES.en).sort());
});

test('employee counts pluralize instead of "employee(s)"', () => {
  assert.equal(MESSAGES.en.svcUsedBy(1), '1 employee uses this');
  assert.equal(MESSAGES.en.svcUsedBy(5), '5 employees use this');
  assert.equal(MESSAGES.en.modelUsedBy(1), 'Used by 1 employee');
  assert.equal(MESSAGES.en.modelUsedBy(3), 'Used by 3 employees');
  assert.ok(!JSON.stringify(MESSAGES.en).includes('employee(s)'));
});

test('bottom-nav short labels fit a phone tab bar', () => {
  const short = [
    MESSAGES.en.tabOfficeShort,
    MESSAGES.en.tabOrgShort,
    MESSAGES.en.tabTasksShort,
    MESSAGES.en.tabApprovalsShort,
    MESSAGES.en.tabModelsShort,
    MESSAGES.en.tabRoutinesShort,
    MESSAGES.en.tabSettingsShort,
  ];
  for (const label of short) assert.ok(label.length <= 7, `"${label}" is too long for 7 phone tabs`);
});

test('index.html starts in English with a favicon (UI default is EN)', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('rel="icon"'));
  assert.ok(html.includes(MESSAGES.en.docTitle));
});
