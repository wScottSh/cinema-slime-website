import test from 'node:test';
import assert from 'node:assert/strict';
import { createThreadRenamer } from './threads.js';
import { threadName } from './discord.js';

// A Discord with threads by id; renameThread acts like the adapter's.
function fakeDiscord(names) {
  const calls = [];
  return {
    calls,
    names,
    async renameThread(threadId, title) {
      calls.push([threadId, title]);
      if (!(threadId in names)) return 'missing';
      if (names[threadId] === title) return 'unchanged';
      names[threadId] = title;
      return 'renamed';
    },
  };
}

const fakeIntake = (answers) => ({ listThreads: async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next; } });

test('a thread is renamed when its title changes, and an unchanged title costs no Discord call', async () => {
  const discord = fakeDiscord({ t1: 'Recording 2026-12-11', t2: 'Ponette' });
  const list = (t1) => [{ episodeId: 'ep_1', threadId: 't1', title: t1 }, { episodeId: 'ep_2', threadId: 't2', title: 'Ponette' }];
  const renamer = createThreadRenamer({ intake: fakeIntake([list('Recording 2026-12-11'), list('Dark City'), list('Dark City')]), discord });
  await renamer.poll();
  assert.deepEqual(discord.calls, [['t1', 'Recording 2026-12-11'], ['t2', 'Ponette']]);
  await renamer.poll();
  assert.deepEqual(discord.calls.slice(2), [['t1', 'Dark City']]);
  assert.equal(discord.names.t1, 'Dark City');
  await renamer.poll();
  assert.equal(discord.calls.length, 3, 'nothing changed, so nothing was called');
});

test('a thread is renamed at most once per poll, and a deleted one is skipped quietly', async () => {
  const discord = fakeDiscord({ t1: 'a' });
  const logs = [];
  const renamer = createThreadRenamer({
    intake: fakeIntake([[{ episodeId: 'e', threadId: 't1', title: 'b' }, { episodeId: 'e', threadId: 't1', title: 'c' }, { episodeId: 'x', threadId: 'gone', title: 'y' }], [{ episodeId: 'x', threadId: 'gone', title: 'y' }]]),
    discord,
    log: (l) => logs.push(l),
  });
  await renamer.poll();
  assert.deepEqual(discord.calls, [['t1', 'b'], ['gone', 'y']]);
  await renamer.poll();
  assert.equal(discord.calls.length, 2, 'a missing thread is not looked up again for the same title');
  assert.deepEqual(logs, ['thread t1 renamed to "b"']);
});

test('a failing editor is logged once per outage, and a failed rename is retried next poll', async () => {
  const logs = [];
  let fail = true;
  const discord = {
    calls: 0,
    async renameThread() { discord.calls += 1; if (fail) throw new Error('Discord 500'); return 'renamed'; },
  };
  const list = [{ episodeId: 'e', threadId: 't1', title: 'Dark City' }];
  const renamer = createThreadRenamer({
    intake: fakeIntake([new Error('ECONNREFUSED'), new Error('HTTP 404 without a threads list'), list, list]),
    discord,
    log: (l) => logs.push(l),
  });
  await renamer.poll();
  await renamer.poll();
  assert.equal(logs.filter((l) => /thread list failed/.test(l)).length, 1);
  await renamer.poll();
  fail = false;
  await renamer.poll();
  assert.equal(discord.calls, 2);
  assert.ok(logs.includes('thread names: the editor answers again'));
  assert.ok(logs.some((l) => /rename to "Dark City" failed: Discord 500/.test(l)));
});

test('start polls on a timer, and stop ends it and waits for a poll in progress', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let polls = 0;
  let release;
  const intake = { listThreads: () => { polls += 1; return new Promise((resolve) => { release = () => resolve([]); }); } };
  const renamer = createThreadRenamer({ intake, discord: fakeDiscord({}), intervalMs: 1000 });
  renamer.start();
  assert.equal(polls, 1);
  t.mock.timers.tick(1000);
  assert.equal(polls, 1, 'a poll still running is not doubled');
  release();
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.equal(polls, 2);
  let stopped = false;
  const stopping = renamer.stop().then(() => { stopped = true; });
  await new Promise(setImmediate);
  assert.equal(stopped, false);
  release();
  await stopping;
  t.mock.timers.tick(5000);
  assert.equal(polls, 2, 'no poll after stop');
});

test('a thread name is cut to Discord\'s 100 characters without splitting an emoji', () => {
  assert.equal(threadName('  Dark City  '), 'Dark City');
  assert.equal(threadName('x'.repeat(150)).length, 100);
  const name = threadName(`${'x'.repeat(99)}🎬`);
  assert.equal(name, 'x'.repeat(99));
});
