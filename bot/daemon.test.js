import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMentionHandler, replayPending } from './daemon.js';
import { isAuthorized, toMention } from './discord.js';
import { MAX_REPLAY_AGE_MS, createJournal } from './journal.js';

const BOT = '1400000000000000001';
const CONFIG = { guildId: 'g', channelId: 'c', allowedUserIds: [] };
const MENTION = {
  messageId: 'm1', channelId: 'c', guildId: 'g', authorId: 'u', authorIsBot: false,
  content: `<@${BOT}> help`, mentionsBot: true,
};

function fakeDiscord({ replyFails = false, threadFails = null, waitForCard = async () => null, messages = { m1: MENTION } } = {}) {
  const events = [];
  return {
    events,
    botUserId: BOT,
    async react(m, emoji) { events.push(['react', m.messageId, emoji]); },
    async reply(m, text, { threadId = null } = {}) {
      if (replyFails) throw new Error('Discord 503');
      events.push(['reply', m.messageId, text, threadId]);
      return { id: `reply-${m.messageId}`, text, edit: async () => {}, waitForCard };
    },
    async startThread(m, title) {
      if (threadFails) throw new Error(threadFails);
      events.push(['thread', m.messageId, title]);
      return `thread-${m.messageId}`;
    },
    async fetchMention(channelId, messageId) {
      events.push(['fetch', messageId]);
      if (!messages[messageId]) throw new Error('Unknown Message');
      return messages[messageId];
    },
  };
}

const newJournal = (nowMs) => createJournal(join(mkdtempSync(join(tmpdir(), 'daemon-')), 'journal'), nowMs && { nowMs });
const replies = (discord) => discord.events.filter(([kind]) => kind === 'reply').length;
const CURATED = {
  kind: 'curated', change: 'added', entry: { coordinate: 'c', slug: 'birth-date' }, title: 'Birth Date',
  url: 'https://cinemaslime.com/essay/birth-date', meta: { url: 'https://cinemaslime.com/essay/birth-date', title: 'Birth Date' },
  total: 2, createdAt: 1,
};

test('an accepted mention gets 👀 first, then exactly one reply, then is journaled done', async () => {
  const discord = fakeDiscord();
  const journal = createJournal(join(mkdtempSync(join(tmpdir(), 'daemon-')), 'journal'));
  const curator = { run: async (command) => command };
  const handle = createMentionHandler({ curator, discord, journal });
  await handle(MENTION);
  assert.deepEqual(discord.events.map(([kind]) => kind), ['react', 'reply']);
  assert.equal(discord.events[0][2], '👀');
  assert.equal(journal.isSettled('m1'), true);
  assert.equal(journal.get('m1').replyId, 'reply-m1');

  await handle(MENTION);
  assert.equal(discord.events.length, 2, 'a redelivered message is not handled twice');
});

test('a Curator crash still gets one reply naming the failure', async () => {
  const discord = fakeDiscord();
  const journal = createJournal(join(mkdtempSync(join(tmpdir(), 'daemon-')), 'journal'));
  const handle = createMentionHandler({ curator: { run: async () => { throw new Error('boom'); } }, discord, journal });
  await handle(MENTION);
  assert.match(discord.events.at(-1)[2], /^❌ Something broke \(boom\)/);
});

test('a card check that throws after the reply still settles the message: no second reply on replay', async () => {
  const discord = fakeDiscord({ waitForCard: async () => { throw new Error('gateway closed'); } });
  const journal = newJournal();
  const handle = createMentionHandler({ curator: { run: async () => CURATED }, discord, journal });
  await handle(MENTION);
  assert.deepEqual(journal.pending(), []);
  await replayPending({ journal, discord, dispatch: handle });
  await handle(MENTION);
  assert.equal(replies(discord), 1);
});

test('a crash after the reply is recorded replays to done without replying again', async () => {
  const journal = newJournal();
  const crashed = fakeDiscord({ waitForCard: () => new Promise(() => {}) });
  createMentionHandler({ curator: { run: async () => CURATED }, discord: crashed, journal })(MENTION);
  while (replies(crashed) === 0) await new Promise(setImmediate);
  await new Promise(setImmediate);

  // The process dies here, mid card check; the next boot replays the journal.
  const discord = fakeDiscord();
  const dispatched = [];
  await replayPending({ journal, discord, dispatch: (m) => dispatched.push(m) });
  assert.deepEqual(dispatched, []);
  assert.deepEqual(discord.events, []);
  assert.equal(journal.get('m1').state, 'done');

  const redelivered = { ...MENTION, messageId: 'm2' };
  journal.begin(redelivered);
  journal.replied(redelivered, 'reply-m2', 'curated');
  await createMentionHandler({ curator: { run: async () => CURATED }, discord, journal })(redelivered);
  assert.deepEqual(discord.events, [], 'a redelivery after the reply neither reacts nor replies');
  assert.equal(journal.get('m2').state, 'done');
});

test('a reply that throws leaves the message pending, and the replay replies exactly once', async () => {
  const journal = newJournal();
  const curator = { run: async (command) => command };
  await assert.rejects(createMentionHandler({ curator, discord: fakeDiscord({ replyFails: true }), journal })(MENTION), /503/);
  assert.deepEqual(journal.pending().map((e) => [e.messageId, e.state]), [['m1', 'started']]);

  const discord = fakeDiscord();
  const handle = createMentionHandler({ curator, discord, journal });
  const runs = [];
  await replayPending({ journal, discord, dispatch: (m) => runs.push(handle(m)) });
  await Promise.all(runs);
  assert.equal(replies(discord), 1);
  assert.equal(journal.get('m1').state, 'done');
});

test('a pending message that vanished, or is older than 24h, is abandoned without a reply', async () => {
  let now = 1_000_000_000_000;
  const journal = newJournal(() => now);
  journal.begin({ messageId: 'm1', channelId: 'c' });
  now += MAX_REPLAY_AGE_MS + 1;
  journal.begin({ messageId: 'gone', channelId: 'c' });
  journal.begin({ messageId: 'fresh', channelId: 'c' });
  const discord = fakeDiscord({ messages: { fresh: { ...MENTION, messageId: 'fresh' } } });
  const dispatched = [];
  await replayPending({ journal, discord, dispatch: (m) => dispatched.push(m.messageId), nowMs: now });
  assert.deepEqual(dispatched, ['fresh']);
  assert.equal(journal.get('m1').state, 'abandoned');
  assert.equal(journal.get('gone').state, 'abandoned');
  assert.deepEqual(journal.pending().map((e) => e.messageId), ['fresh']);
  assert.ok(!discord.events.some(([kind, id]) => kind === 'fetch' && id === 'm1'), 'an old entry is not even fetched');
});

test('close() waits for an in-flight mention to reply, and defers a later one to the next start', async () => {
  const discord = fakeDiscord();
  const journal = newJournal();
  let finishRun;
  const curator = { run: () => new Promise((resolve) => { finishRun = () => resolve({ kind: 'help' }); }) };
  const handle = createMentionHandler({ curator, discord, journal });
  const running = handle(MENTION);
  while (!finishRun) await new Promise(setImmediate);
  let drained = false;
  const closing = handle.close().then(() => { drained = true; });
  await handle({ ...MENTION, messageId: 'late' });
  await new Promise(setImmediate);
  assert.equal(drained, false, 'still waiting on the in-flight run');
  finishRun();
  await closing;
  await running;
  assert.equal(replies(discord), 1);
  assert.equal(journal.get('m1').state, 'done');
  assert.deepEqual(journal.pending().map((e) => e.messageId), ['late']);
  assert.ok(!discord.events.some(([, id]) => id === 'late'), 'the late mention is neither reacted to nor replied to');
});

test('isAuthorized admits only an explicit mention by a human in the configured channel or a thread of it', () => {
  assert.equal(isAuthorized(MENTION, CONFIG), true);
  assert.equal(isAuthorized({ ...MENTION, channelId: 't', parentChannelId: 'c' }, CONFIG), true);
  assert.equal(isAuthorized({ ...MENTION, channelId: 't', parentChannelId: 'other' }, CONFIG), false);
  assert.equal(isAuthorized({ ...MENTION, channelId: 'other' }, CONFIG), false);
  assert.equal(isAuthorized({ ...MENTION, guildId: 'other' }, CONFIG), false);
  assert.equal(isAuthorized({ ...MENTION, authorIsBot: true }, CONFIG), false);
  assert.equal(isAuthorized({ ...MENTION, mentionsBot: false }, CONFIG), false);
  assert.equal(isAuthorized(MENTION, { ...CONFIG, allowedUserIds: ['someone-else'] }), false);
  assert.equal(isAuthorized(MENTION, { ...CONFIG, allowedUserIds: ['u'] }), true);
});

test('a Craig link goes to the intake, never the Curator, and gets one reply', async () => {
  const discord = fakeDiscord();
  const journal = newJournal();
  const seen = [];
  const curator = { run: async () => { throw new Error('the Curator must not see an intake'); } };
  const intake = {
    run: async (command, mention) => {
      seen.push([command, mention.messageId]);
      return { kind: 'episode', change: 'created', episodeId: 'ep_1', url: 'https://edit.cinemaslime.com/ep_1' };
    },
    bindThread: async () => {},
  };
  const craig = { ...MENTION, content: `<@${BOT}> https://craig.horse/rec/6JPyMh5Jcb5X?key=Kq7dummy&delete=xyz` };
  const handle = createMentionHandler({ curator, intake, discord, journal });
  await handle(craig);
  await handle(craig);
  assert.deepEqual(seen, [[{ kind: 'intake', craig: { id: '6JPyMh5Jcb5X', key: 'Kq7dummy' } }, 'm1']]);
  assert.equal(replies(discord), 1);
  assert.match(discord.events.at(-1)[2], /^Got the Craig audio for a new Episode\. Don't upload any video yet\./);
  assert.equal(journal.get('m1').outcome, 'episode');
});

test('a solo mention goes to the intake, never the Curator, and gets one reply', async () => {
  const discord = fakeDiscord();
  const journal = newJournal();
  const seen = [];
  const curator = { run: async () => { throw new Error('the Curator must not see an intake'); } };
  const intake = {
    run: async (command, mention) => {
      seen.push([command, mention.messageId]);
      return { kind: 'episode', change: 'created', episodeId: 'ep_2', url: 'https://edit.cinemaslime.com/ep_2', title: command.title, solo: { forName: null } };
    },
    bindThread: async () => {},
  };
  const solo = { ...MENTION, content: `<@${BOT}> solo name: "Ponette"` };
  const handle = createMentionHandler({ curator, intake, discord, journal });
  await handle(solo);
  await handle(solo);
  assert.deepEqual(seen, [[{ kind: 'intake', solo: { userId: null }, title: 'name: "Ponette"' }, 'm1']]);
  assert.equal(replies(discord), 1);
  assert.match(discord.events.at(-1)[2], /^Started the solo Episode \*\*name: "Ponette"\*\*\. Don't upload anything yet\./);
});

test('a Mention carries the names of its author and every user it mentions', () => {
  const user = (id, username, globalName) => ({ id, username, globalName, bot: false });
  const message = {
    id: 'm1', channelId: 'c', guildId: 'g', content: `<@${BOT}> solo <@r> Ponette`,
    author: user('u', 'scott', 'Scott'),
    mentions: { users: new Map([[BOT, { ...user(BOT, 'curator', null), bot: true }], ['r', user('r', 'renn', undefined)]]) },
  };
  assert.equal(toMention(message, BOT, null).parentChannelId, null);
  const inThread = toMention({ ...message, channelId: 't', channel: { isThread: () => true, parentId: 'c' } }, BOT, null);
  assert.deepEqual([inThread.channelId, inThread.parentChannelId], ['t', 'c']);
  assert.deepEqual(toMention(message, BOT, null).users, {
    u: { username: 'scott', globalName: 'Scott' },
    [BOT]: { username: 'curator', globalName: null },
    r: { username: 'renn', globalName: null },
  });
});

const CRAIG = { ...MENTION, content: `<@${BOT}> https://craig.horse/rec/6JPyMh5Jcb5X?key=Kq7dummy` };
const NO_CURATOR = { run: async () => { throw new Error('the Curator must not see an intake'); } };
const EPISODE = { kind: 'episode', episodeId: 'ep_1', url: 'https://edit.cinemaslime.com/ep_1' };

// An intake that answers `outcome` and records each thread PUT, also into
// `events` so its order against Discord's calls shows; the first
// `putFailures` PUTs fail with `putStatus`.
function fakeIntake(outcome, { putFailures = 0, putStatus = 503, events = [] } = {}) {
  const calls = [];
  return {
    calls,
    async run(command, mention) { calls.push(['run', mention.messageId]); return outcome; },
    async bindThread(episodeId, threadId) {
      calls.push(['put', episodeId, threadId]);
      events.push(['put', episodeId, threadId]);
      if (calls.filter(([kind]) => kind === 'put').length <= putFailures) throw Object.assign(new Error(`HTTP ${putStatus}`), { status: putStatus });
    },
  };
}

async function intakeRun(outcome, { discordOptions, intakeOptions, mention = CRAIG, journal = newJournal() } = {}) {
  const discord = fakeDiscord(discordOptions);
  const intake = fakeIntake(outcome, { ...intakeOptions, events: discord.events });
  const logs = [];
  const handle = createMentionHandler({ curator: NO_CURATOR, intake, discord, journal, log: (l) => logs.push(l), bindRetryMs: [0, 0, 0] });
  await handle(mention);
  return { events: discord.events.filter(([kind]) => kind !== 'react' && kind !== 'put'), order: discord.events.map(([kind]) => kind), calls: intake.calls, logs, journal };
}

test("a new Episode gets a thread named by the editor's title, the editor is sent its id, and the reply goes inside it", async () => {
  const { events, calls } = await intakeRun({ ...EPISODE, change: 'created', title: 'Recording 2026-12-11' });
  assert.deepEqual(events.map(([kind, , , threadId]) => [kind, threadId]), [['thread', undefined], ['reply', 'thread-m1']]);
  assert.equal(events[0][2], 'Recording 2026-12-11');
  assert.deepEqual(calls, [['run', 'm1'], ['put', 'ep_1', 'thread-m1']]);
  assert.match(events[1][2], /^Got the Craig audio for \*\*Recording 2026-12-11\*\*/);
});

test('when the thread cannot be created the reply goes to the channel and the editor is sent no thread', async () => {
  const { events, calls, logs } = await intakeRun({ ...EPISODE, change: 'created', title: 'Dark City' }, { discordOptions: { threadFails: 'Missing Permissions' } });
  assert.deepEqual(events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]]);
  assert.deepEqual(calls, [['run', 'm1']]);
  assert.ok(logs.some((l) => /no thread for ep_1, replying in the channel: Missing Permissions/.test(l)));
});

test('a failed PUT still replies in the thread and is retried until the editor takes it', async () => {
  const { events, calls } = await intakeRun({ ...EPISODE, change: 'created', title: 'Dark City' }, { intakeOptions: { putFailures: 2 } });
  assert.deepEqual(events.map(([kind, , , threadId]) => [kind, threadId]), [['thread', undefined], ['reply', 'thread-m1']]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'put').length, 3);

  const never = await intakeRun({ ...EPISODE, change: 'created', title: 'Dark City' }, { intakeOptions: { putFailures: 99 } });
  assert.equal(never.calls.filter(([kind]) => kind === 'put').length, 4, 'one try and three retries, then it gives up');
  assert.equal(never.journal.get('m1').state, 'done');
  assert.ok(never.logs.some((l) => /gave up sending thread thread-m1/.test(l)));
  assert.deepEqual(never.events.at(-1)[3], 'thread-m1');
});

test('an Episode that already exists is linked from the channel, by its thread when it has one, and gets no new thread', async () => {
  const linked = await intakeRun({ ...EPISODE, change: 'exists', threadId: '1450000000000000001' });
  assert.deepEqual(linked.events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]]);
  assert.match(linked.events[0][2], /<#1450000000000000001>/);
  assert.deepEqual(linked.calls, [['run', 'm1']]);

  const older = await intakeRun({ ...EPISODE, change: 'exists' });
  assert.deepEqual(older.events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]]);
  assert.equal(older.events[0][2], 'That Craig recording already has an Episode.\nhttps://edit.cinemaslime.com/ep_1');
});

test('a refusal or failure replies in the channel and opens no thread', async () => {
  for (const outcome of [{ kind: 'refused', reason: 'craig-no-rec' }, { kind: 'failed', step: 'editor', detail: 'ECONNREFUSED' }, { kind: 'failed', step: 'intake-off' }]) {
    const { events, calls } = await intakeRun(outcome);
    assert.deepEqual(events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]], JSON.stringify(outcome));
    assert.deepEqual(calls, [['run', 'm1']]);
  }
});

test('a Craig link or solo inside a thread is answered there and sent to the channel; curation there still runs', async () => {
  for (const content of [CRAIG.content, `<@${BOT}> solo Ponette`]) {
    const { events, calls } = await intakeRun({ ...EPISODE, change: 'created' }, { mention: { ...MENTION, channelId: 't', parentChannelId: 'c', content } });
    assert.deepEqual(calls, [], 'the editor is never asked');
    assert.deepEqual(events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]]);
    assert.equal(events[0][2], "Start each Episode in <#c>, not inside a thread: mention me there and I'll open its own thread.");
  }

  const discord = fakeDiscord();
  const curated = [];
  const handle = createMentionHandler({ curator: { run: async (command) => { curated.push(command.kind); return { kind: 'help' }; } }, intake: fakeIntake(null), discord, journal: newJournal() });
  await handle({ ...MENTION, channelId: 't', parentChannelId: 'c' });
  assert.deepEqual(curated, ['help']);
  assert.equal(replies(discord), 1);
});

test("the reply is in the thread before the editor is sent its id, so the editor's held messages come after it", async () => {
  const { order, journal } = await intakeRun({ ...EPISODE, change: 'created', title: 'Dark City' });
  assert.deepEqual(order, ['react', 'thread', 'reply', 'put']);
  assert.deepEqual(journal.get('m1').thread, { episodeId: 'ep_1', threadId: 'thread-m1', bound: true });
  assert.equal(journal.get('m1').state, 'done');
});

test('an Episode the editor took without `thread` replies in the channel, with no thread and no PUT', async () => {
  const { events, calls, journal } = await intakeRun({ ...EPISODE, change: 'created', title: 'Dark City', threadless: true });
  assert.deepEqual(events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]]);
  assert.match(events[0][2], /^Got the Craig audio for \*\*Dark City\*\*/);
  assert.deepEqual(calls, [['run', 'm1']]);
  assert.equal(journal.get('m1').thread, undefined);
});

test('a PUT the editor refuses with 400 or 404 is not retried', async () => {
  for (const putStatus of [400, 404]) {
    const { calls, logs, journal } = await intakeRun({ ...EPISODE, change: 'created', title: 'Dark City' }, { intakeOptions: { putFailures: 99, putStatus } });
    assert.equal(calls.filter(([kind]) => kind === 'put').length, 1, `HTTP ${putStatus}`);
    assert.ok(!logs.some((l) => /gave up/.test(l)));
    assert.equal(journal.get('m1').state, 'done');
  }
});

test('the whole thread PUT effort, attempt timeouts included, ends within the budget even when every attempt times out', async () => {
  let clock = 0;
  const attempts = [];
  const intake = {
    run: async () => ({ ...EPISODE, change: 'created', title: 'Dark City' }),
    async bindThread(episodeId, threadId, { timeoutMs }) {
      attempts.push({ at: clock, timeoutMs });
      clock += timeoutMs;
      throw new Error(`no answer within ${timeoutMs / 1000}s`);
    },
  };
  const logs = [];
  const handle = createMentionHandler({
    curator: NO_CURATOR, intake, discord: fakeDiscord(), journal: newJournal(), log: (l) => logs.push(l),
    now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  await handle(CRAIG);
  assert.ok(clock <= 100_000, `ended at ${clock} ms`);
  assert.ok(attempts.every(({ timeoutMs }) => timeoutMs <= 20_000));
  assert.ok(attempts.length >= 3, `${attempts.length} attempts`);
  assert.ok(logs.some((l) => /gave up sending thread/.test(l)));
});

test('close() abandons a waiting PUT retry at once; the next start sends the PUT and settles the entry', async () => {
  const journal = newJournal();
  const discord = fakeDiscord();
  const intake = fakeIntake({ ...EPISODE, change: 'created', title: 'Dark City' }, { putFailures: 1 });
  const handle = createMentionHandler({ curator: NO_CURATOR, intake, discord, journal, bindRetryMs: [60_000] });
  const running = handle(CRAIG);
  while (intake.calls.filter(([kind]) => kind === 'put').length === 0) await new Promise(setImmediate);
  const started = Date.now();
  await handle.close();
  await running;
  assert.ok(Date.now() - started < 1_000, 'not held up by the 60 s wait');
  assert.equal(journal.get('m1').state, 'replied');
  assert.equal(journal.get('m1').thread.bound, undefined);

  const next = fakeDiscord();
  const nextIntake = fakeIntake(null, { events: next.events });
  const restarted = createMentionHandler({ curator: NO_CURATOR, intake: nextIntake, discord: next, journal });
  const runs = [];
  await replayPending({ journal, discord: next, dispatch: (m) => runs.push(restarted(m)) });
  await Promise.all(runs);
  assert.deepEqual(nextIntake.calls, [['put', 'ep_1', 'thread-m1']]);
  assert.deepEqual(next.events, [['put', 'ep_1', 'thread-m1']], 'no fetch, no reaction, no second reply');
  assert.equal(journal.get('m1').state, 'done');
  assert.equal(journal.get('m1').thread.bound, true);
});

test('a crash after the thread is made but before the reply replays into that thread, as a new Episode, and sends the PUT', async () => {
  const journal = newJournal();
  journal.begin(CRAIG);
  journal.threaded(CRAIG, { episodeId: 'ep_1', threadId: 'thread-m1' });
  const { events, order, calls } = await intakeRun({ ...EPISODE, change: 'exists', title: 'Dark City' }, { journal });
  assert.deepEqual(order, ['react', 'reply', 'put'], 'no second thread');
  assert.equal(events[0][3], 'thread-m1');
  assert.match(events[0][2], /^Got the Craig audio for \*\*Dark City\*\*/);
  assert.deepEqual(calls.at(-1), ['put', 'ep_1', 'thread-m1']);
  assert.equal(journal.get('m1').thread.bound, true);

  const other = await intakeRun({ ...EPISODE, episodeId: 'ep_9', change: 'exists' }, { journal: (() => { const j = newJournal(); j.begin(CRAIG); j.threaded(CRAIG, { episodeId: 'ep_1', threadId: 'thread-m1' }); return j; })() });
  assert.deepEqual(other.events.map(([kind, , , threadId]) => [kind, threadId]), [['reply', null]], "another Episode's exists is not this thread's");
});
