import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Employee, OfficeState } from '../shared/types.js';
import { folderFingerprint, moveWorkFolders } from '../server/workFolders.js';

/** Moving the employees' folders out of the data folder (0.4.1 and older). */

function world() {
  const root = mkdtempSync(join(tmpdir(), 'aq-folders-'));
  const from = join(root, 'data', 'workspaces');
  const to = join(root, 'home', 'Agent Quarter Files');
  const put = (path: string, words: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, words);
  };
  put(join(from, 'emp-1', 'report.md'), 'a week of work');
  put(join(from, 'emp-1', 'repo', '.git', 'HEAD'), 'ref: refs/heads/main');
  put(join(from, 'emp-2', '長 名字.txt'), '內容');
  const state = {
    employees: [
      { id: 'emp-1', workspace: '' },
      { id: 'emp-2', workspace: join(from, 'emp-2') },
      { id: 'emp-3', workspace: join(from, 'emp-1', 'repo') },
      { id: 'emp-4', workspace: '/somewhere/else' },
    ] as Employee[],
  } as OfficeState;
  return { root, from, to, state, put };
}

/** What the system says when old and new are on two disks. */
const otherDisk = () => {
  throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
};

for (const [name, rename] of [
  ['on one disk', renameSync],
  ['between two disks', otherDisk],
] as const) {
  test(`work folders move whole, and folder settings follow (${name})`, () => {
    const { from, to, state } = world();
    const before = folderFingerprint(join(from, 'emp-1'));
    const report = moveWorkFolders(from, to, state, { rename });
    assert.deepEqual(report.moved.sort(), ['emp-1', 'emp-2']);
    assert.deepEqual(report.stayed, []);
    assert.equal(folderFingerprint(join(to, 'emp-1')), before);
    assert.equal(readFileSync(join(to, 'emp-2', '長 名字.txt'), 'utf8'), '內容');
    assert.ok(!existsSync(join(from, 'emp-1')) && !existsSync(join(to, 'emp-1.moving')));
    assert.deepEqual(
      state.employees.map((e) => e.workspace),
      ['', '', join(to, 'emp-1', 'repo'), '/somewhere/else'],
    );
    assert.match(readFileSync(join(from, 'MOVED.txt'), 'utf8'), /Agent Quarter Files/);
    // The next start finds nothing to do.
    assert.deepEqual(moveWorkFolders(from, to, state, { rename }), { moved: [], stayed: [] });
  });
}

test('a start that was cut off half way loses nothing', () => {
  const { from, to, state, put } = world();
  // Copied and compared, but the old one was not removed yet.
  put(join(to, 'emp-2', '長 名字.txt'), '內容');
  // Cut off in the middle of the copy.
  put(join(to, 'emp-1.moving', 'report.md'), 'a week');
  const report = moveWorkFolders(from, to, state, { rename: otherDisk });
  assert.deepEqual(report.moved.sort(), ['emp-1', 'emp-2']);
  assert.equal(readFileSync(join(to, 'emp-1', 'report.md'), 'utf8'), 'a week of work');
  assert.ok(!existsSync(join(to, 'emp-1.moving')));
});

test('a folder that cannot move stays, and its employee goes on there', () => {
  const { from, to, state, put } = world();
  put(join(to, 'emp-1', 'other.md'), 'something else');
  const report = moveWorkFolders(from, to, state);
  assert.deepEqual(report.moved, ['emp-2']);
  assert.equal(report.stayed[0]?.name, 'emp-1');
  assert.equal(readFileSync(join(from, 'emp-1', 'report.md'), 'utf8'), 'a week of work');
  assert.equal(readFileSync(join(to, 'emp-1', 'other.md'), 'utf8'), 'something else');
  assert.equal(state.employees[0].workspace, join(from, 'emp-1'));
  assert.equal(
    state.employees[2].workspace,
    join(from, 'emp-1', 'repo'),
    'a setting never points at an empty place',
  );
});

test('a folder that stays: the next starts change nothing', () => {
  const { from, to, state, put } = world();
  put(join(to, 'emp-1', 'other.md'), 'something else');
  moveWorkFolders(from, to, state);
  const settings = state.employees.map((e) => e.workspace);
  for (let start = 0; start < 2; start++) {
    assert.equal(moveWorkFolders(from, to, state).stayed[0]?.name, 'emp-1');
    assert.deepEqual(
      state.employees.map((e) => e.workspace),
      settings,
    );
  }
});

test('cut off between the two renames, or while the old one is removed', () => {
  const { from, to, state, put } = world();
  // The old one had stepped aside, and the copy had not taken its place.
  renameSync(join(from, 'emp-1'), join(from, '.moved-emp-1'));
  put(join(to, 'emp-1.moving', 'report.md'), 'a week of work');
  // The copy was in place, somebody worked on, and half of the old one was gone.
  renameSync(join(from, 'emp-2'), join(from, '.moved-emp-2'));
  put(join(to, 'emp-2', 'newer.txt'), 'later work');
  const report = moveWorkFolders(from, to, state, { rename: otherDisk });
  assert.deepEqual(report, { moved: ['emp-1'], stayed: [] });
  assert.equal(readFileSync(join(to, 'emp-1', 'report.md'), 'utf8'), 'a week of work');
  assert.ok(existsSync(join(to, 'emp-1', 'repo', '.git', 'HEAD')));
  assert.equal(readFileSync(join(to, 'emp-2', 'newer.txt'), 'utf8'), 'later work');
  assert.deepEqual(readdirSync(from), ['MOVED.txt']);
});

test('an employee folder that is a link: the link moves, the folder does not', () => {
  const { from, to, state, root, put } = world();
  put(join(root, 'projects', 'shop', 'a.txt'), 'mine');
  symlinkSync(join(root, 'projects', 'shop'), join(from, 'emp-5'), 'junction');
  assert.ok(moveWorkFolders(from, to, state, { rename: otherDisk }).moved.includes('emp-5'));
  assert.equal(readFileSync(join(to, 'emp-5', 'a.txt'), 'utf8'), 'mine');
  assert.equal(readFileSync(join(root, 'projects', 'shop', 'a.txt'), 'utf8'), 'mine');
  assert.ok(!existsSync(join(from, 'emp-5')));
});

test('the same place, or no old place: nothing happens', () => {
  const { from, to, state } = world();
  assert.deepEqual(moveWorkFolders(from, from, state), { moved: [], stayed: [] });
  assert.deepEqual(moveWorkFolders(join(to, 'none'), to, state), { moved: [], stayed: [] });
  assert.ok(existsSync(join(from, 'emp-1')));
});

test('a link is compared as a link and never followed', { skip: process.platform === 'win32' }, () => {
  const { from, to, state, root, put } = world();
  put(join(root, 'outside', 'big.txt'), 'not part of the folder');
  symlinkSync(join(root, 'outside'), join(from, 'emp-1', 'link'));
  assert.deepEqual(moveWorkFolders(from, to, state, { rename: otherDisk }).stayed, []);
  assert.ok(existsSync(join(root, 'outside', 'big.txt')));
});
