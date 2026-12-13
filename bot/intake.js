// Starts a podcast Episode in the cs-pod-editor, from a Craig recording or as
// a solo Episode with no recording (ADR 0023). The editor runs on Unicron and
// is reached only over the cspod WireGuard tunnel; it answers once, and posts
// everything after that to the Episode's thread itself (decision 7).
//
//   intake = createIntake({ url, certSha256, secret }, { timeoutMs, log })
//   intake.run(command, mention) -> Outcome
//   intake.bindThread(episodeId, threadId, { timeoutMs })   PUT the Episode's thread id; throws IntakeFailure
//   intake.listThreads() -> [{ episodeId, threadId, title }]   throws IntakeFailure
//
// The editor's certificate is self-signed and names no host, so it is pinned
// by SHA-256 fingerprint in place of CA and hostname checks. Nothing, not even
// the request line, is written until the pin matches.
import { request } from 'node:http';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export const INTAKE_TIMEOUT_MS = 20_000;
const BODY_MAX = 64 * 1024;

// Craig's own codes, passed through by the editor in a 422.
const CRAIG_REFUSALS = {
  invalid_key: 'craig-invalid-key',
  no_rec: 'craig-no-rec',
  recording_deleted: 'craig-recording-deleted',
  rec_no_data: 'craig-rec-no-data',
  invalid_rec: 'craig-invalid-rec',
};

// `37:B7:...` or `37b7...` to the colon form getPeerCertificate() reports.
export function normalizeFingerprint(text) {
  const hex = String(text ?? '').replace(/:/g, '').toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex.match(/../g).join(':') : null;
}

function settingsFrom({ url, certSha256, secret } = {}) {
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    return null;
  }
  const pin = normalizeFingerprint(certSha256);
  return endpoint.protocol === 'https:' && pin && secret ? { endpoint, pin, secret } : null;
}

class IntakeFailure extends Error {
  constructor(step, detail, status = null) {
    super(detail);
    this.step = step;
    this.status = status;
  }
}

// One request over a socket whose certificate already matched the pin. `path`
// defaults to the intake URL's own; the thread routes sit on its origin.
function send({ endpoint, pin, secret }, { method, path = `${endpoint.pathname}${endpoint.search}`, body }, timeoutMs) {
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  const port = Number(endpoint.port || 443);
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    const fail = (step, detail) => finish(reject, new IntakeFailure(step, detail));
    const socket = tlsConnect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: false });
    const timer = setTimeout(() => fail('editor', `no answer within ${timeoutMs / 1000}s`), timeoutMs);
    socket.on('error', (err) => fail('editor', err.code ?? err.message));
    socket.once('secureConnect', () => {
      const seen = socket.getPeerCertificate()?.fingerprint256;
      if (seen !== pin) return fail('editor-cert', `certificate ${seen ?? 'missing'}`);
      const req = request({
        createConnection: () => socket,
        method,
        path,
        headers: {
          host: endpoint.host,
          authorization: `Bearer ${secret}`,
          ...(payload && { 'content-type': 'application/json' }),
          'content-length': Buffer.byteLength(payload),
        },
      });
      req.on('error', (err) => fail('editor', err.code ?? err.message));
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
          if (text.length > BODY_MAX) fail('editor-response', `HTTP ${res.statusCode} body over ${BODY_MAX} bytes`);
        });
        res.on('end', () => finish(resolve, { status: res.statusCode, text }));
        res.on('error', (err) => fail('editor', err.message));
      });
      req.end(payload);
    });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The editor's answer, read once against the contract. Anything off-contract
// is editor-response, so no reply claims more than the editor said.
function outcomeOf({ status, text }, command) {
  const body = parseJson(text) ?? {};
  if (status === 200 || status === 201) {
    if (typeof body.episodeId !== 'string' || !/^https:\/\//.test(body.url ?? '')) {
      return { kind: 'failed', step: 'editor-response', detail: `HTTP ${status} without an episodeId and url` };
    }
    const outcome = { kind: 'episode', change: status === 201 ? 'created' : 'exists', episodeId: body.episodeId, url: body.url };
    // null for an Episode started before threads, and always for a new one.
    if (isSnowflake(body.threadId)) outcome.threadId = body.threadId;
    const named = typeof body.title === 'string' && body.title ? body.title : command.title;
    if (named) outcome.title = named;
    return outcome;
  }
  if (status === 401) return { kind: 'failed', step: 'editor-auth' };
  if (status === 422 && command.craig && typeof body.code === 'string') {
    if (body.code === 'craig_unreachable') return { kind: 'failed', step: 'craig' };
    return CRAIG_REFUSALS[body.code]
      ? { kind: 'refused', reason: CRAIG_REFUSALS[body.code] }
      : { kind: 'refused', reason: 'craig-other', code: body.code };
  }
  if (status >= 500) return { kind: 'failed', step: 'editor', detail: `HTTP ${status}` };
  return { kind: 'failed', step: 'editor-response', detail: `HTTP ${status}${body.error ? `: ${body.error}` : ''}` };
}

// Who a solo Episode is for, from the names the Discord message carried. Null
// when the mentioned user is not among them.
function soloPerson(command, mention) {
  const id = command.solo.userId ?? mention.authorId;
  const user = mention.users?.[id];
  return user ? { id, username: user.username, globalName: user.globalName ?? null } : null;
}

const isSnowflake = (value) => typeof value === 'string' && /^\d{1,20}$/.test(value);

// The editor's list of Episode threads; an entry off the contract is dropped.
function threadsOf({ status, text }) {
  const threads = parseJson(text)?.threads;
  if (status !== 200 || !Array.isArray(threads)) throw new IntakeFailure('editor-response', `HTTP ${status} without a threads list`);
  return threads.filter((t) => typeof t?.episodeId === 'string' && isSnowflake(t.threadId) && typeof t.title === 'string' && t.title.trim())
    .map(({ episodeId, threadId, title }) => ({ episodeId, threadId, title }));
}

// thread: hold the Episode's messages until bindThread sends its thread id.
function bodyOf(command, mention, person, { thread }) {
  const discord = { guildId: mention.guildId, channelId: mention.channelId, messageId: mention.messageId, authorId: mention.authorId, ...(thread && { thread: true }) };
  if (command.solo) return { solo: person, discord, title: command.title };
  const body = { craig: { id: command.craig.id, key: command.craig.key }, discord };
  if (command.title) body.title = command.title;
  return body;
}

// Without a URL, a pin and a secret every intake gets the intake-off reply,
// and the Curator is unaffected.
export function createIntake(config, { timeoutMs = INTAKE_TIMEOUT_MS, log = () => {} } = {}) {
  const settings = settingsFrom(config);
  let saidNoThreads = false;

  // An editor from before threads validates `discord` strictly and answers
  // 400 to `thread`, having created nothing, so the same POST goes again
  // without it and that Episode has no thread.
  async function post(command, mention, person) {
    const first = await send(settings, { method: 'POST', body: bodyOf(command, mention, person, { thread: true }) }, timeoutMs);
    if (first.status !== 400) return { answer: first, thread: true };
    const answer = await send(settings, { method: 'POST', body: bodyOf(command, mention, person, { thread: false }) }, timeoutMs);
    if (answer.status !== 400 && !saidNoThreads) {
      saidNoThreads = true;
      log("intake: the editor refused `thread` and took the Intake without it, so it doesn't know Episode threads; its Episodes reply in the channel");
    }
    return { answer, thread: false };
  }

  return {
    configured: Boolean(settings),
    async run(command, mention) {
      if (!settings) return { kind: 'failed', step: 'intake-off' };
      const person = command.solo ? soloPerson(command, mention) : null;
      if (command.solo && !person) return { kind: 'unknown', reason: 'solo-unknown-user' };
      try {
        const { answer, thread } = await post(command, mention, person);
        const outcome = outcomeOf(answer, command);
        if (outcome.kind === 'episode' && !thread) outcome.threadless = true;
        if (outcome.kind === 'episode' && person) {
          outcome.solo = { forName: person.id === mention.authorId ? null : person.globalName ?? person.username };
        }
        return outcome;
      } catch (err) {
        if (err instanceof IntakeFailure) return { kind: 'failed', step: err.step, detail: err.message };
        throw err;
      }
    },
    async bindThread(episodeId, threadId, { timeoutMs: attemptMs = timeoutMs } = {}) {
      if (!settings) throw new IntakeFailure('intake-off', 'intake is not configured');
      const path = `/api/intake/${encodeURIComponent(episodeId)}/thread`;
      const { status, text } = await send(settings, { method: 'PUT', path, body: { threadId } }, attemptMs);
      if (status !== 200) {
        const detail = `HTTP ${status}${parseJson(text)?.error ? `: ${parseJson(text).error}` : ''}`;
        throw new IntakeFailure(status === 401 ? 'editor-auth' : 'editor-response', detail, status);
      }
    },
    async listThreads() {
      if (!settings) throw new IntakeFailure('intake-off', 'intake is not configured');
      return threadsOf(await send(settings, { method: 'GET', path: '/api/intake/threads' }, timeoutMs));
    },
  };
}
