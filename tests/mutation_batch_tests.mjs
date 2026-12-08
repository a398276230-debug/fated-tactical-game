// @tier L1 | module: mutation_batch
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMutationBatch } from '../src/tavern/mutation-batch.js';

test('mutation observer notifications coalesce into one scan per microtask and reschedule after flush', async () => {
  const queued = [];
  let scans = 0;
  const notify = createMutationBatch(() => scans++, callback => queued.push(callback));
  notify(); notify(); notify();
  assert.equal(scans, 0);
  assert.equal(queued.length, 1);
  queued.shift()();
  assert.equal(scans, 1);
  notify();
  assert.equal(queued.length, 1);
  queued.shift()();
  assert.equal(scans, 2);
});

test('initial battle_init fold remains synchronous; subsequent observer work batches only', async () => {
  const queued = [];
  const folded = [];
  const foldExisting = () => folded.push('initial');
  const notify = createMutationBatch(() => folded.push('observer'), callback => queued.push(callback));
  foldExisting();
  assert.deepEqual(folded, ['initial']);
  notify(); notify();
  assert.deepEqual(folded, ['initial']);
  queued.shift()();
  assert.deepEqual(folded, ['initial', 'observer']);
});
