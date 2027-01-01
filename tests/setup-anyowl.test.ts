import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Setup is: connect to AnyOwl, see which AIs it has. The catalog of
// API keys / own endpoint / demo sits behind one "Other ways" link,
// and ready AnyOwl AIs join without ticking.
const wizard = readFileSync('src/Wizard.tsx', 'utf8');
const panel = readFileSync('src/AnyOwlPanel.tsx', 'utf8');
const en = readFileSync('ui/i18n.ts', 'utf8');
const zh = readFileSync('ui/i18n-zh.ts', 'utf8');

test('wizard step 2 leads with AnyOwl, catalog behind Other ways', () => {
  assert.match(wizard, /<AnyOwlPanel t=\{t\} needed onStatus=\{setOwl\} \/>/);
  assert.match(wizard, /t\.wizOtherWays/);
  assert.match(wizard, /\{showOther && \(/);
  assert.ok(wizard.indexOf('AnyOwlPanel') < wizard.indexOf('svc-search'));
  assert.match(en, /wizAddTitle: 'Connect to AnyOwl'/);
  assert.match(zh, /wizAddTitle: '連線到 AnyOwl'/);
});

test('ready AnyOwl AIs join by themselves; panel lists each AI honestly', () => {
  assert.match(wizard, /owlIds/);
  assert.match(wizard, /\.\.\.owlIds/);
  assert.match(panel, /owl\.ai\.map/);
  assert.match(panel, /t\.owlAiReady/);
  assert.match(panel, /t\.owlAiNotReady/);
});
