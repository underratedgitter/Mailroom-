import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, post, startServer } from './helpers/server.mjs';

/** A server whose own state folder is empty, as after a fresh npm install. */
async function startFresh(t) {
  const state = mkdtempSync(join(tmpdir(), 'mailroom-fresh-'));
  const server = await startServer({ env: { MAILROOM_STATE_DIR: state } });
  t.after(async () => { await server.stop(); rmSync(state, { recursive: true, force: true }); });
  return { server };
}

test('the example list can be added from an empty install, and used right away', async (t) => {
  const { server } = await startFresh(t);
  const before = await get(server.base, '/api/state');
  assert.deepEqual(before.data.csvs, []);

  const added = await post(server.base, '/api/csv/example', {});
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.path, 'data/recipients.example.csv');
  assert.equal(added.data.recipients, 2);

  const after = await get(server.base, '/api/state');
  assert.deepEqual(after.data.csvs.map((c) => c.path), ['data/recipients.example.csv']);
  const roster = await post(server.base, '/api/roster', { csv: added.data.path });
  assert.deepEqual(roster.data.recipients.map((r) => r.email), ['priya@example.com', 'raj@example.com']);
});
