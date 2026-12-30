import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as v1 from '../protocol/v1.js';
import { LIMITS } from '../server/office/protocol.js';

/**
 * People and their AIs build offices from protocol/SPEC.md alone, so
 * everything the types promise has to be written there, and the numbers
 * have to be the real ones.
 */
const spec = readFileSync('protocol/SPEC.md', 'utf8');
const types = readFileSync('protocol/v1.ts', 'utf8');

test('every request, error code, close code, ability and address is in the spec', () => {
  const words = [
    ...Object.keys(v1.REQUEST_NEEDS),
    ...v1.ERROR_CODES,
    ...new Set(Object.values(v1.REQUEST_NEEDS)),
    'see',
  ];
  for (const word of words) assert.ok(spec.includes(`\`${word}\``), word);
  for (const code of Object.values(v1.CLOSE)) assert.match(spec, new RegExp(`\\| ${code} +\\|`));
  for (const path of [v1.OFFICE_PATH, v1.SNAPSHOT_PATH, v1.SPEC_PATH]) assert.ok(spec.includes(path), path);
});

test('every field and every state is in the spec', () => {
  // Offices with a key never meet these two.
  const own = /export interface AssignChoices \{[\s\S]*?\n\}/;
  const fields = [...types.replace(own, '').matchAll(/^ {2,4}(\w+)\??: /gm)].map((m) => m[1]);
  assert.ok(fields.length > 60);
  for (const field of new Set(fields)) {
    assert.match(spec, new RegExp(`["\`.]${field}["\`]`), field);
  }
  const states = types.slice(types.indexOf('type WorkState'), types.indexOf('interface DayUse'));
  for (const [, state] of states.matchAll(/'(\w+)'/g)) assert.ok(spec.includes(`\`${state}\``), state);
});

test('the numbers in the spec are the numbers in the code', () => {
  const says = (text: string): void => assert.ok(spec.replace(/\s+/g, ' ').includes(text), text);
  says(`at most ${LIMITS.messageBytes / 1024} KB`);
  says(`within ${LIMITS.helloMs / 1000} seconds`);
  says(`${LIMITS.requestsPerSecond} requests a second`);
  says(`${LIMITS.connectionsPerKey} connections at a time`);
  says(
    `${LIMITS.openTasksPerKey} unfinished tasks at a time, and ${LIMITS.tasksPerHourPerKey} new tasks an hour`,
  );
});

test('the JSON examples are JSON', () => {
  const blocks = [...spec.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 7);
  for (const block of blocks) assert.doesNotThrow(() => JSON.parse(block), block);
});
