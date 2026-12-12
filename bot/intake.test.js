import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createPlainServer } from 'node:net';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIntake, normalizeFingerprint } from './intake.js';
import { renderOutcome } from './outcome.js';

const SECRET = 'a'.repeat(64);
const COMMAND = { kind: 'intake', craig: { id: '6JPyMh5Jcb5X', key: 'Kq7dummy' }, title: 'Spider-Man Noir S1E9' };
const MENTION = { messageId: 'm1', channelId: 'c', guildId: 'g', authorId: 'u' };
const EPISODE_URL = 'https://edit.cinemaslime.com/ep_1';

// A throwaway self-signed certificate with no name or IP, like the editor's.
function selfSigned(name) {
  const dir = mkdtempSync(join(tmpdir(), `intake-${name}-`));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', `/O=${name}`, '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
  ], { stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'cert.pem'));
  return { key: readFileSync(join(dir, 'key.pem')), cert, sha256: new X509Certificate(cert).fingerprint256 };
}

const PINNED = selfSigned('editor');
const OTHER = selfSigned('impostor');

// An editor on 127.0.0.1 that answers every request with respond(req, body),
// and records what it was sent.
async function editor(respond, cert = PINNED) {
  const received = [];
  const server = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const body = text ? JSON.parse(text) : undefined;
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      const answer = respond(req, body);
      if (!answer) return;
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `https://127.0.0.1:${server.address().port}/api/intake`;
  return { url, received, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

async function runAgainst(answer, { cert, config = {}, timeoutMs, command = COMMAND, mention = MENTION } = {}) {
  const server = await editor(() => answer, cert);
  try {
    const intake = createIntake({ url: server.url, certSha256: PINNED.sha256, secret: SECRET, ...config }, { timeoutMs });
    const outcome = await intake.run(command, mention);
    assert.doesNotThrow(() => renderOutcome(outcome), `no reply for ${JSON.stringify(outcome)}`);
    return { outcome, received: server.received };
  } finally {
    await server.close();
  }
}

test('201 is a new Episode; the request carries the secret, the recording and the mention, and nothing else', async () => {
  const { outcome, received } = await runAgainst({ status: 201, body: { episodeId: 'ep_1', url: EPISODE_URL, created: true } });
  assert.deepEqual(outcome, { kind: 'episode', change: 'created', episodeId: 'ep_1', url: EPISODE_URL, title: COMMAND.title });
  assert.equal(received.length, 1);
  assert.equal(received[0].method, 'POST');
  assert.equal(received[0].url, '/api/intake');
  assert.equal(received[0].headers.authorization, `Bearer ${SECRET}`);
  assert.deepEqual(received[0].body, {
    craig: { id: '6JPyMh5Jcb5X', key: 'Kq7dummy' },
    discord: { guildId: 'g', channelId: 'c', messageId: 'm1', authorId: 'u', thread: true },
    title: 'Spider-Man Noir S1E9',
  });
});

test("the editor's title names the Episode, so one started without a title still gets one", async () => {
  const { outcome } = await runAgainst({ status: 201, body: { episodeId: 'ep_1', url: EPISODE_URL, title: 'Recording 2026-10-01', created: true } });
  assert.equal(outcome.title, 'Recording 2026-10-01');
});

test('200 is an Episode that already exists for that recording', async () => {
  const { outcome } = await runAgainst({ status: 200, body: { episodeId: 'ep_1', url: EPISODE_URL, created: false } });
  assert.deepEqual(outcome, { kind: 'episode', change: 'exists', episodeId: 'ep_1', url: EPISODE_URL, title: COMMAND.title });
});

test('a 2xx without an episodeId and url is not reported as an Episode', async () => {
  const { outcome } = await runAgainst({ status: 201, body: { created: true } });
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.step, 'editor-response');
});

test('each Craig code in a 422 becomes its own refusal, and an unlisted code is named', async () => {
  for (const [code, reason] of [
    ['invalid_key', 'craig-invalid-key'],
    ['no_rec', 'craig-no-rec'],
    ['recording_deleted', 'craig-recording-deleted'],
    ['rec_no_data', 'craig-rec-no-data'],
    ['invalid_rec', 'craig-invalid-rec'],
  ]) {
    const { outcome } = await runAgainst({ status: 422, body: { error: 'x', code } });
    assert.deepEqual(outcome, { kind: 'refused', reason }, code);
  }
  assert.deepEqual((await runAgainst({ status: 422, body: { error: 'x', code: 'rec_haunted' } })).outcome, { kind: 'refused', reason: 'craig-other', code: 'rec_haunted' });
  assert.deepEqual((await runAgainst({ status: 422, body: { error: 'x', code: 'craig_unreachable' } })).outcome, { kind: 'failed', step: 'craig' });
});

test('400 and 401 are the editor refusing the request, not Craig', async () => {
  assert.deepEqual((await runAgainst({ status: 400, body: { error: 'craig.id missing' } })).outcome, { kind: 'failed', step: 'editor-response', detail: 'HTTP 400: craig.id missing' });
  assert.deepEqual((await runAgainst({ status: 401, body: { error: 'unauthorized' } })).outcome, { kind: 'failed', step: 'editor-auth' });
});

test('a 5xx, a closed port, or no answer in time is the editor being unreachable', async () => {
  assert.deepEqual((await runAgainst({ status: 503, body: {} })).outcome, { kind: 'failed', step: 'editor', detail: 'HTTP 503' });

  const closed = createPlainServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const refused = await createIntake({ url: `https://127.0.0.1:${port}/api/intake`, certSha256: PINNED.sha256, secret: SECRET }).run(COMMAND, MENTION);
  assert.deepEqual(refused, { kind: 'failed', step: 'editor', detail: 'ECONNREFUSED' });

  const silent = await runAgainst(null, { timeoutMs: 300 });
  assert.deepEqual(silent.outcome, { kind: 'failed', step: 'editor', detail: 'no answer within 0.3s' });
});

test('only the pinned certificate is accepted: another self-signed one never receives the request', async () => {
  const impostor = await runAgainst({ status: 201, body: { episodeId: 'ep_1', url: EPISODE_URL } }, { cert: OTHER });
  assert.equal(impostor.outcome.kind, 'failed');
  assert.equal(impostor.outcome.step, 'editor-cert');
  assert.deepEqual(impostor.received, [], 'the secret was never sent');

  const pinned = await runAgainst({ status: 201, body: { episodeId: 'ep_1', url: EPISODE_URL } }, { cert: PINNED });
  assert.equal(pinned.outcome.kind, 'episode');
});

test('the pin may be written with or without colons, in either case', async () => {
  const bare = PINNED.sha256.replace(/:/g, '').toLowerCase();
  assert.equal(normalizeFingerprint(bare), PINNED.sha256);
  const { outcome } = await runAgainst({ status: 200, body: { episodeId: 'ep_1', url: EPISODE_URL } }, { config: { certSha256: bare } });
  assert.equal(outcome.change, 'exists');
});

test('a missing URL, pin or secret answers intake-off without touching the network', async () => {
  for (const config of [
    undefined,
    { certSha256: PINNED.sha256, secret: SECRET },
    { url: 'https://127.0.0.1:1/api/intake', secret: SECRET },
    { url: 'https://127.0.0.1:1/api/intake', certSha256: 'not-a-fingerprint', secret: SECRET },
    { url: 'https://127.0.0.1:1/api/intake', certSha256: PINNED.sha256, secret: '' },
    { url: 'http://127.0.0.1:1/api/intake', certSha256: PINNED.sha256, secret: SECRET },
  ]) {
    const intake = createIntake(config);
    assert.equal(intake.configured, false, JSON.stringify(config));
    assert.deepEqual(await intake.run(COMMAND, MENTION), { kind: 'failed', step: 'intake-off' }, JSON.stringify(config));
  }
});

const SOLO = { kind: 'intake', solo: { userId: null }, title: 'Ponette' };
const SOLO_MENTION = {
  ...MENTION,
  users: { u: { username: 'scott', globalName: 'Scott' }, r: { username: 'renn', globalName: null } },
};
const SOLO_ANSWER = { status: 201, body: { episodeId: 'ep_2', url: EPISODE_URL, title: 'Ponette', created: true } };
const solo = (answer, command = SOLO) => runAgainst(answer, { command, mention: SOLO_MENTION });

test('a solo Episode posts the person, the mention and the title, and no craig key', async () => {
  const { outcome, received } = await solo(SOLO_ANSWER);
  assert.deepEqual(received[0].body, {
    solo: { id: 'u', username: 'scott', globalName: 'Scott' },
    discord: { guildId: 'g', channelId: 'c', messageId: 'm1', authorId: 'u', thread: true },
    title: 'Ponette',
  });
  assert.equal(received[0].headers.authorization, `Bearer ${SECRET}`);
  assert.deepEqual(outcome, { kind: 'episode', change: 'created', episodeId: 'ep_2', url: EPISODE_URL, title: 'Ponette', solo: { forName: null } });
});

test('a solo Episode for another user posts them, and the reply names them', async () => {
  const { outcome, received } = await solo(SOLO_ANSWER, { ...SOLO, solo: { userId: 'r' } });
  assert.deepEqual(received[0].body.solo, { id: 'r', username: 'renn', globalName: null });
  assert.equal(received[0].body.discord.authorId, 'u');
  assert.deepEqual(outcome.solo, { forName: 'renn' });
});

test('a solo 200 is the Episode this message already started', async () => {
  const { outcome } = await solo({ status: 200, body: { episodeId: 'ep_2', url: EPISODE_URL, title: 'Ponette', created: true } });
  assert.deepEqual(outcome, { kind: 'episode', change: 'exists', episodeId: 'ep_2', url: EPISODE_URL, title: 'Ponette', solo: { forName: null } });
});

test('a solo 400 is the editor refusing the body, and a 422 is off the solo contract', async () => {
  assert.deepEqual((await solo({ status: 400, body: { error: 'solo.username missing' } })).outcome, { kind: 'failed', step: 'editor-response', detail: 'HTTP 400: solo.username missing' });
  assert.deepEqual((await solo({ status: 422, body: { error: 'x', code: 'invalid_key' } })).outcome, { kind: 'failed', step: 'editor-response', detail: 'HTTP 422: x' });
});

test('a solo Episode for a user the message carries no name for sends nothing', async () => {
  const { outcome, received } = await solo(SOLO_ANSWER, { ...SOLO, solo: { userId: 'nobody' } });
  assert.deepEqual(outcome, { kind: 'unknown', reason: 'solo-unknown-user' });
  assert.deepEqual(received, []);
});

const THREAD = '1450000000000000001';

test("a 200 carries the Episode's thread when it has one", async () => {
  const exists = await runAgainst({ status: 200, body: { episodeId: 'ep_1', url: EPISODE_URL, threadId: THREAD } });
  assert.equal(exists.outcome.threadId, THREAD);
  assert.match(renderOutcome(exists.outcome), new RegExp(`<#${THREAD}>`));
  const older = await runAgainst({ status: 200, body: { episodeId: 'ep_1', url: EPISODE_URL, threadId: null } });
  assert.equal('threadId' in older.outcome, false);
  const soloExists = await solo({ status: 200, body: { episodeId: 'ep_2', url: EPISODE_URL, title: 'Ponette', threadId: THREAD } });
  assert.equal(soloExists.outcome.threadId, THREAD);
});

// An editor that answers each request by method and path.
async function withEditor(routes, use) {
  const server = await editor((req) => routes[`${req.method} ${req.url}`] ?? { status: 404, body: { error: 'not found' } });
  try {
    return await use(createIntake({ url: server.url, certSha256: PINNED.sha256, secret: SECRET }), server.received);
  } finally {
    await server.close();
  }
}

test("bindThread PUTs the thread id to the Episode's thread route on the intake URL's origin", async () => {
  await withEditor({ 'PUT /api/intake/ep_1/thread': { status: 200, body: { episodeId: 'ep_1', threadId: THREAD } } }, async (intake, received) => {
    await intake.bindThread('ep_1', THREAD);
    assert.equal(received.length, 1);
    assert.equal(received[0].headers.authorization, `Bearer ${SECRET}`);
    assert.deepEqual(received[0].body, { threadId: THREAD });
  });
  await withEditor({}, async (intake) => {
    await assert.rejects(intake.bindThread('ep_1', THREAD), /HTTP 404: not found/);
  });
});

test('listThreads reads the editor list and drops entries off the contract; a 404 throws', async () => {
  const threads = [
    { episodeId: 'ep_1', threadId: THREAD, title: 'Dark City' },
    { episodeId: 'ep_2', threadId: null, title: 'Ponette' },
    { episodeId: 'ep_3', threadId: '1450000000000000003', title: '' },
  ];
  await withEditor({ 'GET /api/intake/threads': { status: 200, body: { threads } } }, async (intake, received) => {
    assert.deepEqual(await intake.listThreads(), [{ episodeId: 'ep_1', threadId: THREAD, title: 'Dark City' }]);
    assert.equal(received[0].headers.authorization, `Bearer ${SECRET}`);
    assert.equal(received[0].body, undefined);
  });
  await withEditor({}, async (intake) => {
    await assert.rejects(intake.listThreads(), /HTTP 404 without a threads list/);
  });
});

test('the thread routes send nothing to an unpinned certificate', async () => {
  const server = await editor(() => ({ status: 200, body: { threads: [] } }), OTHER);
  try {
    const intake = createIntake({ url: server.url, certSha256: PINNED.sha256, secret: SECRET });
    await assert.rejects(intake.listThreads(), /certificate/);
    await assert.rejects(intake.bindThread('ep_1', THREAD), /certificate/);
    assert.deepEqual(server.received, []);
  } finally {
    await server.close();
  }
});

// An editor from before threads: `discord` is a strict object there.
const oldEditor = (answer) => (req, body) => (body.discord?.thread !== undefined ? { status: 400, body: { error: 'Unrecognized key: "thread"' } } : answer);

test('an editor without threads answers 400 to `thread`; the same POST goes once more without it and the Episode is threadless', async () => {
  const server = await editor(oldEditor({ status: 201, body: { episodeId: 'ep_1', url: EPISODE_URL } }));
  try {
    const logs = [];
    const intake = createIntake({ url: server.url, certSha256: PINNED.sha256, secret: SECRET }, { log: (l) => logs.push(l) });
    const outcome = await intake.run(COMMAND, MENTION);
    assert.deepEqual(outcome, { kind: 'episode', change: 'created', episodeId: 'ep_1', url: EPISODE_URL, title: COMMAND.title, threadless: true });
    assert.deepEqual(server.received.map((r) => r.body.discord), [
      { guildId: 'g', channelId: 'c', messageId: 'm1', authorId: 'u', thread: true },
      { guildId: 'g', channelId: 'c', messageId: 'm1', authorId: 'u' },
    ]);
    assert.deepEqual(server.received[1].body.craig, COMMAND.craig);
    const soloOutcome = await intake.run(SOLO, SOLO_MENTION);
    assert.equal(soloOutcome.threadless, true);
    assert.equal(server.received.length, 4);
    assert.equal(logs.filter((l) => /doesn't know Episode threads/.test(l)).length, 1, 'logged once, not per Intake');
  } finally {
    await server.close();
  }
});

test('a 400 to the POST without `thread` is reported as before, and an editor with threads gets one POST', async () => {
  const twice = await runAgainst({ status: 400, body: { error: 'bad body' } });
  assert.deepEqual(twice.outcome, { kind: 'failed', step: 'editor-response', detail: 'HTTP 400: bad body' });
  assert.equal(twice.received.length, 2);
  assert.equal(twice.received[1].body.discord.thread, undefined);

  const once = await runAgainst({ status: 201, body: { episodeId: 'ep_1', url: EPISODE_URL } });
  assert.equal(once.received.length, 1);
  assert.equal('threadless' in once.outcome, false);
});

test('a refused PUT carries its HTTP status, and an attempt is cut at the timeout it is given', async () => {
  await withEditor({}, async (intake) => {
    await assert.rejects(intake.bindThread('ep_1', THREAD), (err) => err.status === 404);
  });
  const server = await editor(() => null);
  try {
    const intake = createIntake({ url: server.url, certSha256: PINNED.sha256, secret: SECRET });
    const started = Date.now();
    await assert.rejects(intake.bindThread('ep_1', THREAD, { timeoutMs: 50 }), /no answer within 0.05s/);
    assert.ok(Date.now() - started < 2_000);
  } finally {
    await server.close();
  }
});
