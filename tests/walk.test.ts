import assert from 'node:assert/strict';
import test from 'node:test';
import type { Department, Employee, OfficeState, Task } from '../shared/types.js';
import { buildOffice } from '../server/office/snapshot.js';
import {
  clampWalkPosition,
  deriveScreenContent,
  nearestSeat,
  resolveSeatCollision,
  walkStep,
  WALK_BOUNDS,
} from '../office/walk.js';

const dept = (over: Partial<Department> = {}): Department => ({
  id: 'eng',
  name: 'Engineering',
  floor: 2,
  color: '#58a05c',
  description: '',
  confidentialOnlyInternal: false,
  allowedAdapters: [],
  ...over,
});
const employee = (over: Partial<Employee> = {}): Employee => ({
  id: 'kevin',
  name: 'Kevin',
  title: 'Engineer',
  departmentId: 'eng',
  managerId: null,
  isLead: false,
  defaultModelId: 'claude',
  allowedModelIds: [],
  fallbackModelIds: [],
  workspace: '',
  status: 'working',
  currentTaskId: 't1',
  color: '#58a05c',
  ...over,
});
const task = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  title: 'Fix the login bug',
  prompt: 'SECRET PROMPT TEXT',
  employeeId: 'kevin',
  departmentId: 'eng',
  status: 'running',
  outward: false,
  confidential: false,
  modelOverrideId: null,
  modelUsedId: 'claude',
  phase: 'execute',
  draft: null,
  draftModelUsedId: null,
  draftIsMock: false,
  result: null,
  resultIsMock: false,
  error: null,
  source: 'manual',
  routineId: null,
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
  ...over,
});

/** The employee as the office protocol tells it: all that a monitor knows. */
const seen = (who: Employee, where: Department, what?: Task, brainName = 'Claude Code') => {
  const state = {
    departments: [where],
    employees: [who],
    tasks: what ? [what] : [],
    models: [{ id: 'claude', name: brainName, adapter: 'claude-code', model: '', internal: false }],
    approvals: [],
    routines: [],
    audit: [],
  } as OfficeState;
  return buildOffice(state, { ready: true, demo: false }, ['see', 'direct']).employees[0];
};

test('monitor shows task title, phase and brain while working — never the prompt', () => {
  const screen = deriveScreenContent({
    employee: seen(employee(), dept(), task()),
    locale: 'en',
  });
  assert.equal(screen.kind, 'working');
  assert.equal(screen.headline, 'Fix the login bug');
  assert.match(screen.subline, /Claude Code/);
  assert.equal(screen.animated, true);
  assert.ok(!JSON.stringify(screen).includes('SECRET PROMPT'));
});

test('draft phase and waiting-for-boss are distinct monitor states', () => {
  const drafting = deriveScreenContent({
    employee: seen(employee(), dept(), task({ phase: 'draft', outward: true }), 'Cursor'),
    locale: 'zh-TW',
  });
  assert.match(drafting.subline, /寫草稿中/);
  const waiting = deriveScreenContent({
    employee: seen(
      employee({ status: 'waiting' }),
      dept(),
      task({ status: 'awaiting_approval', phase: 'draft', outward: true }),
      'Cursor',
    ),
    locale: 'en',
  });
  assert.equal(waiting.kind, 'waiting');
  assert.match(waiting.headline, /Waiting for boss/);
  assert.equal(waiting.animated, false);
});

test('confidential work is masked on the monitor: no title, no prompt', () => {
  for (const input of [
    { task: task({ confidential: true, title: 'Acquire Rival Corp' }), department: dept() },
    { task: task({ title: 'Acquire Rival Corp' }), department: dept({ confidentialOnlyInternal: true }) },
  ]) {
    const screen = deriveScreenContent({
      employee: seen(employee(), input.department, input.task, 'Internal model'),
      locale: 'en',
    });
    assert.equal(screen.kind, 'confidential');
    assert.ok(!JSON.stringify(screen).includes('Acquire'));
    assert.ok(!JSON.stringify(screen).includes('SECRET PROMPT'));
  }
  const zh = deriveScreenContent({
    employee: seen(employee(), dept(), task({ confidential: true })),
    locale: 'zh-TW',
  });
  assert.match(zh.headline, /機密/);
});

test('idle and error monitors are calm and honest', () => {
  const idle = deriveScreenContent({
    employee: seen(employee({ status: 'idle', currentTaskId: null }), dept()),
    locale: 'en',
  });
  assert.equal(idle.kind, 'idle');
  assert.equal(idle.animated, false);
  const finished = deriveScreenContent({
    employee: seen(employee({ status: 'idle', currentTaskId: null }), dept(), task({ status: 'done' })),
    locale: 'en',
  });
  assert.equal(finished.kind, 'idle', 'a finished task does not haunt the monitor');
  const error = deriveScreenContent({
    employee: seen(employee({ status: 'error', currentTaskId: null }), dept()),
    locale: 'zh-TW',
  });
  assert.equal(error.kind, 'error');
});

test('walk movement respects floor bounds in every direction', () => {
  let pos = { x: 0, z: 4.55 };
  for (let i = 0; i < 200; i++) pos = walkStep(pos, 0, 1, 0, 0.1);
  assert.equal(pos.z, WALK_BOUNDS.minZ);
  for (let i = 0; i < 400; i++) pos = walkStep(pos, Math.PI, 1, 1, 0.1, true);
  assert.ok(pos.x <= WALK_BOUNDS.maxX && pos.z <= WALK_BOUNDS.maxZ);
  assert.deepEqual(clampWalkPosition(99, -99), { x: WALK_BOUNDS.maxX, z: WALK_BOUNDS.minZ });
});

test('walk direction follows yaw; diagonal is not faster', () => {
  const start = { x: 0, z: 0 };
  const north = walkStep(start, 0, 1, 0, 0.1);
  assert.ok(north.z < 0 && Math.abs(north.x) < 1e-9, 'yaw 0 walks into the office (-Z)');
  const east = walkStep(start, -Math.PI / 2, 1, 0, 0.1);
  assert.ok(east.x > 0, 'turned right walks +X');
  const straight = walkStep(start, 0, 1, 0, 0.1);
  const diagonal = walkStep(start, 0, 1, 1, 0.1);
  const dStraight = Math.hypot(straight.x, straight.z);
  const dDiagonal = Math.hypot(diagonal.x, diagonal.z);
  assert.ok(Math.abs(dStraight - dDiagonal) < 1e-9);
});

test('nearest seat prompt picks the closest employee within reach only', () => {
  const seats = [
    { id: 'a', x: 1, z: 0 },
    { id: 'b', x: -3, z: 0 },
  ];
  assert.equal(nearestSeat({ x: 0.4, z: 0 }, seats)?.id, 'a');
  assert.equal(nearestSeat({ x: 0, z: 4.5 }, seats), null);
});

test('walker is pushed out of seats instead of standing inside a desk', () => {
  const seats = [{ x: 0, z: 0 }];
  const pushed = resolveSeatCollision({ x: 0.2, z: 0 }, seats);
  assert.ok(Math.abs(Math.hypot(pushed.x, pushed.z) - 0.85) < 1e-9);
  assert.deepEqual(resolveSeatCollision({ x: 3, z: 3 }, seats), { x: 3, z: 3 });
});
