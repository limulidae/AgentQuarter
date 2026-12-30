import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Round 35 (can-it-be-better, GUI + functional completeness): a paired
 * phone saw a full row of dead buttons — Settings export/import/backup
 * restore, AI-service connect/disconnect/test, brains CRUD, the setup
 * wizard and session reset are all master-only on the server, but the
 * UI offered them anyway (and the backups card silently stayed empty
 * forever). TaskDetail's needs-verification buttons double-sent on
 * double-click and failed silently. Theme "copy to share" claimed
 * success even when the clipboard did not exist, and theme reset
 * wiped sign/shape with no confirmation.
 */

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

test('paired device: master-only surfaces are gated in the UI, not dead buttons', () => {
  const app = read('src/App.tsx');
  // paired reaches every panel that hosts master-only controls.
  assert.match(app, /<SettingsPanel state=\{state\} onChanged=\{refresh\} paired=\{paired\} \/>/);
  assert.match(app, /<AiServicePanel[\s\S]*?paired=\{paired\}/);
  assert.match(app, /<EmployeeCard[\s\S]*?paired=\{paired\}/);
  // AI service: connect/test/brains live inside a disabled fieldset,
  // with the plain-language reason shown, wizard button off too.
  assert.match(app, /<fieldset className="paired-fieldset" disabled=\{paired\}>/);
  assert.match(app, /t\.pairedMasterOnlyNote/);
  assert.match(app, /disabled=\{wizardOpening \|\| paired\}/);
  // Settings: export/import disabled, backups fetch skipped (no doomed
  // 403 + forever-empty card), note shown instead.
  assert.match(app, /if \(paired\) return;\s+let live = true;/);
  assert.match(app, /disabled=\{paired\}\s+title=\{paired \? t\.pairedMasterOnlyNote/);
  // Session reset (master-only) is not offered to a paired phone.
  assert.match(app, /session\.status !== 'unsupported' && !paired/);
  // Demo banner setup actions are setup writes: gated too.
  assert.match(app, /disabled=\{paired\}\s+title=\{paired \? t\.pairedMasterOnlyNote/);
});

test('TaskDetail needs-verification actions share the busy lock and error surface', () => {
  const app = read('src/App.tsx');
  for (const route of ['verified-done', 'retry-approval', 'close-without-doing']) {
    assert.match(
      app,
      new RegExp(
        `disabled=\\{busy\\}[\\s\\S]{0,120}act\\(\\(\\) => postJson\\(\\x60/api/tasks/\\$\\{task\\.id\\}/${route}`,
      ),
      `${route} must go through act() with disabled={busy}`,
    );
    assert.doesNotMatch(
      app,
      new RegExp(
        `postJson\\(\\x60/api/tasks/\\$\\{task\\.id\\}/${route}\\x60, \\{\\}\\)\\.then\\(onChanged\\)`,
      ),
      `${route} must not be a bare postJson().then(onChanged)`,
    );
  }
});

test('theme copy never claims success it did not achieve; reset confirms', () => {
  const wizard = read('office/LookStudio.tsx');
  assert.match(wizard, /const write = navigator\.clipboard\?\.writeText/);
  assert.match(wizard, /if \(!write\) \{\s*onNotice\(t\.themeCopyFailed\);/);
  assert.match(wizard, /\(\) => onNotice\(t\.themeCopied\),\s*\(\) => onNotice\(t\.themeCopyFailed\)/);
  assert.match(wizard, /window\.confirm\(t\.themeResetConfirm\)/);
});

test('round 35 strings exist in EN and zh-TW', () => {
  const en = read('ui/i18n.ts');
  const zh = read('ui/i18n-zh.ts');
  for (const key of ['pairedMasterOnlyNote', 'themeCopyFailed', 'themeResetConfirm']) {
    assert.match(en, new RegExp(`${key}:`), `EN missing ${key}`);
    assert.match(zh, new RegExp(`${key}:`), `zh missing ${key}`);
  }
});
