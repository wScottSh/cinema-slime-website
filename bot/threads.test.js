import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createThreadRenamer as createRenamer } from './threads.js';
import { threadName } from './discord.js';

const statePath = () => join(mkdtempSync(join(tmpdir(), 'threads-')), 'thread-names.json');
const createThreadRenamer = (options) => createRenamer({ statePath: statePath(), ...options });

// A Discord with threads by id; renameThread acts like the adapter's.
function fakeDiscord(names) {
  const calls = [];
  return {
    calls,
    names,
    async renameThread(threadId, title, { from = () => true } = {}) {
      calls.push([threadId, title]);
      if (!(threadId in names)) return 'missing';
      if (names[threadId] === title) return 'unchanged';
      if (!from(names[threadId])) return 'kept';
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
  const discord = fakeDiscord({ t1: 'Recording 2026-12-11' });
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

test('a failing editor is logged once per outage, and a failed rename is logged once and not retried until the title changes', async () => {
  const logs = [];
  let fail = true;
  const discord = {
    calls: 0,
    async renameThread() { discord.calls += 1; if (fail) throw new Error('Missing Access'); return 'renamed'; },
  };
  const list = (title) => [{ episodeId: 'e', threadId: 't1', title }];
  const renamer = createThreadRenamer({
    intake: fakeIntake([new Error('ECONNREFUSED'), new Error('HTTP 404 without a threads list'), list('Dark City'), list('Dark City'), list('Dark City'), list('Dark City (1998)')]),
    discord,
    log: (l) => logs.push(l),
  });
  await renamer.poll();
  await renamer.poll();
  assert.equal(logs.filter((l) => /thread list failed/.test(l)).length, 1);
  await renamer.poll();
  await renamer.poll();
  fail = false;
  await renamer.poll();
  assert.equal(discord.calls, 1, 'a locked thread is not asked again for the same title');
  assert.equal(logs.filter((l) => /rename to "Dark City" failed/.test(l)).length, 1);
  assert.ok(logs.includes('thread names: the editor answers again'));
  await renamer.poll();
  assert.equal(discord.calls, 2, 'a new title is tried');
});

test('a failed rename is tried again after a restart', async () => {
  const path = statePath();
  const list = [{ episodeId: 'e', threadId: 't1', title: 'Dark City' }];
  const failing = { async renameThread() { throw new Error('Missing Access'); } };
  await createRenamer({ intake: fakeIntake([list]), discord: failing, statePath: path }).poll();
  const discord = fakeDiscord({ t1: 'Recording 2026-12-11' });
  await createRenamer({ intake: fakeIntake([list]), discord, statePath: path }).poll();
  assert.equal(discord.names.t1, 'Dark City');
});

test("a person's rename survives a restart and stays until the Episode's title changes", async () => {
  const path = statePath();
  const discord = fakeDiscord({ t1: 'Recording 2026-12-11' });
  const list = (title) => [{ episodeId: 'e', threadId: 't1', title }];
  await createRenamer({ intake: fakeIntake([list('Recording 2026-12-11'), list('Dark City')]), discord, statePath: path }).poll()
    .then(async () => createRenamer({ intake: fakeIntake([list('Dark City')]), discord, statePath: path }).poll());
  assert.equal(discord.names.t1, 'Dark City');

  discord.names.t1 = 'Movie night';
  const calls = discord.calls.length;
  const restarted = createRenamer({ intake: fakeIntake([list('Dark City'), list('Dark City (1998)')]), discord, statePath: path });
  await restarted.poll();
  assert.equal(discord.names.t1, 'Movie night');
  assert.equal(discord.calls.length, calls, 'an unchanged title costs no Discord call after a restart');
  await restarted.poll();
  assert.equal(discord.names.t1, 'Dark City (1998)');
});

test('a thread with no record is renamed only from the name the bot gives a new Unnamed Episode, else its title is recorded', async () => {
  const discord = fakeDiscord({ placeholder: 'Recording 2026-12-11', fallback: 'New Episode', human: 'Our movie', same: 'Ponette' });
  const list = (human) => [
    { episodeId: 'a', threadId: 'placeholder', title: 'Dark City' },
    { episodeId: 'b', threadId: 'fallback', title: 'Ponette' },
    { episodeId: 'c', threadId: 'human', title: human },
    { episodeId: 'd', threadId: 'same', title: 'Ponette' },
  ];
  const logs = [];
  const renamer = createThreadRenamer({ intake: fakeIntake([list('Dark City'), list('Dark City'), list('Dark City (1998)')]), discord, log: (l) => logs.push(l) });
  await renamer.poll();
  assert.deepEqual(discord.names, { placeholder: 'Dark City', fallback: 'Ponette', human: 'Our movie', same: 'Ponette' });
  assert.ok(logs.some((l) => /thread human: kept its name/.test(l)));
  await renamer.poll();
  assert.equal(discord.calls.length, 4, 'the kept title is recorded, so nothing is asked again');
  await renamer.poll();
  assert.equal(discord.names.human, 'Dark City (1998)');
});

test('the recorded titles are written atomically, drop threads the editor no longer lists, and a corrupt file starts empty', async () => {
  const path = statePath();
  const discord = fakeDiscord({ t1: 'a', t2: 'b' });
  await createRenamer({ intake: fakeIntake([[{ episodeId: 'e1', threadId: 't1', title: 'a' }, { episodeId: 'e2', threadId: 't2', title: 'b' }]]), discord, statePath: path }).poll();
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { t1: 'a', t2: 'b' });
  await createRenamer({ intake: fakeIntake([[{ episodeId: 'e2', threadId: 't2', title: 'b' }]]), discord, statePath: path }).poll();
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { t2: 'b' });
  assert.throws(() => readFileSync(`${path}.tmp`), /ENOENT/);

  writeFileSync(path, '{"t2":');
  discord.names.t2 = 'Recording 2026-12-11';
  await createRenamer({ intake: fakeIntake([[{ episodeId: 'e2', threadId: 't2', title: 'Dark City' }]]), discord, statePath: path }).poll();
  assert.equal(discord.names.t2, 'Dark City');
});

test('stop() returns within its bound while a poll hangs, and a poll it interrupts renames nothing more', async () => {
  const renamer = createThreadRenamer({ intake: { listThreads: () => new Promise(() => {}) }, discord: fakeDiscord({}), stopWaitMs: 50 });
  renamer.poll();
  const started = Date.now();
  await renamer.stop();
  assert.ok(Date.now() - started < 1_000);

  let release;
  const discord = fakeDiscord({ t1: 'Recording 2026-12-11', t2: 'Recording 2026-12-12' });
  const slow = {
    ...discord,
    async renameThread(...args) { await new Promise((resolve) => { release = resolve; }); return discord.renameThread(...args); },
  };
  const list = [{ episodeId: 'e1', threadId: 't1', title: 'Dark City' }, { episodeId: 'e2', threadId: 't2', title: 'Ponette' }];
  const interrupted = createThreadRenamer({ intake: fakeIntake([list]), discord: slow });
  const polling = interrupted.poll();
  while (!release) await new Promise(setImmediate);
  const stopping = interrupted.stop();
  release();
  await polling;
  await stopping;
  assert.deepEqual(discord.calls, [['t1', 'Dark City']]);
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
