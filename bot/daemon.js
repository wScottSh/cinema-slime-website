// What the daemon does with one accepted mention: 👀 at once, run the
// Curator (or, for a Craig link or a solo Episode, the intake), then exactly one reply, then
// (for a curated Essay) watch Discord build that reply's card. A new Episode's reply goes in
// a thread of its own, whose id the editor is sent (ADR 0023, decision 7). The journal makes
// a redelivered or crashed message converge instead of repeating.
import { setTimeout as delay } from 'node:timers/promises';
import { parseMention } from '../src/curation-command.js';
import { verifyDiscordCard } from './card.js';
import { INTAKE_TIMEOUT_MS } from './intake.js';
import { MAX_REPLAY_AGE_MS } from './journal.js';
import { renderOutcome } from './outcome.js';

// The editor holds an Episode's messages for 2 minutes before it falls back
// to the channel. Every try at sending the thread id, waits and attempt
// timeouts included, ends within BIND_BUDGET_MS of the first.
export const BIND_RETRY_MS = [5_000, 15_000, 30_000];
export const BIND_BUDGET_MS = 100_000;

// The editor answers these the same however often it is asked.
const FINAL_STATUS = new Set([400, 404]);

// handle(mention) runs one mention; handle.close() stops starting new ones,
// abandons waits between thread PUT retries, and resolves once every
// in-flight one has settled or been left for the next start.
export function createMentionHandler({
  curator, intake, discord, journal, log = () => {},
  bindRetryMs = BIND_RETRY_MS, bindBudgetMs = BIND_BUDGET_MS, now = Date.now,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
}) {
  const stopping = new AbortController();

  // 'bound', 'refused', 'gave-up', or 'stopped' when close() came first.
  async function bindThread({ episodeId, threadId }) {
    const deadline = now() + bindBudgetMs;
    for (let attempt = 1; ; attempt += 1) {
      const left = deadline - now();
      if (left <= 0) return 'gave-up';
      try {
        await intake.bindThread(episodeId, threadId, { timeoutMs: Math.min(INTAKE_TIMEOUT_MS, left) });
        return 'bound';
      } catch (err) {
        log(`${episodeId} thread ${threadId}: PUT attempt ${attempt} failed: ${err.message}`);
        if (FINAL_STATUS.has(err.status)) return 'refused';
      }
      const wait = bindRetryMs[attempt - 1];
      if (wait === undefined || now() + wait >= deadline) return 'gave-up';
      try {
        await sleep(wait, stopping.signal);
      } catch {
        return 'stopped';
      }
    }
  }

  // Where an Outcome's reply goes, and the Outcome as shown. A new Episode
  // gets a thread, recorded before the reply so a replay finds it; without
  // one (no permission, a thread already on the message, an editor without
  // threads) the reply stays in the channel and the editor, never sent a
  // thread id, falls back to it too. A replay's `exists` for the Episode
  // this message already threaded is still this message's new Episode.
  async function placeReply(outcome, mention, journaled) {
    if (outcome.kind !== 'episode' || outcome.threadless) return { outcome, thread: null };
    if (journaled?.episodeId === outcome.episodeId) return { outcome: { ...outcome, change: 'created' }, thread: journaled };
    if (outcome.change !== 'created') return { outcome, thread: null };
    try {
      const thread = { episodeId: outcome.episodeId, threadId: await discord.startThread(mention, outcome.title ?? 'New Episode') };
      journal.threaded(mention, thread);
      return { outcome, thread };
    } catch (err) {
      log(`${mention.messageId}: no thread for ${outcome.episodeId}, replying in the channel: ${err.message}`);
      return { outcome, thread: null };
    }
  }

  // After the reply: the editor learns the thread, then the entry is done. A
  // stop leaves the entry replied, so the next start sends the PUT.
  async function settle(mention, outcomeKind, thread) {
    if (thread && !thread.bound) {
      const result = await bindThread(thread);
      if (result === 'stopped') {
        log(`${thread.episodeId}: stopping; thread ${thread.threadId} is sent to the editor on the next start`);
        return;
      }
      if (result === 'bound') journal.threaded(mention, { ...thread, bound: true });
      if (result === 'gave-up') log(`${thread.episodeId}: gave up sending thread ${thread.threadId}; the editor posts in the channel`);
    }
    journal.finish(mention, outcomeKind);
  }

  async function run(command, mention) {
    if (command.kind !== 'intake') return curator.run(command);
    // An Episode's thread starts from a message in the channel itself.
    if (mention.parentChannelId) return { kind: 'unknown', reason: 'intake-in-thread', channelId: mention.parentChannelId };
    return intake.run(command, mention);
  }

  async function handleMention(mention) {
    const entry = journal.get(mention.messageId);
    if (journal.isSettled(mention.messageId)) return;
    if (entry?.replyId) {
      await settle(mention, entry.outcome, entry.thread);
      return;
    }
    journal.begin(mention);
    const command = parseMention(mention.content, discord.botUserId, discord.botRoleId);
    log(`${mention.messageId} from ${mention.authorId}: ${command.kind}`);
    try {
      await discord.react(mention, '👀');
    } catch (err) {
      log(`react failed: ${err.message}`);
    }
    let outcome;
    try {
      outcome = await run(command, mention);
    } catch (err) {
      log(`${command.kind} threw: ${err.stack}`);
      outcome = { kind: 'failed', step: 'internal', detail: err.message, published: false };
    }
    const placed = await placeReply(outcome, mention, entry?.thread);
    const reply = await discord.reply(mention, renderOutcome(placed.outcome), { threadId: placed.thread?.threadId ?? null });
    journal.replied(mention, reply.id, outcome.kind);
    try {
      if (outcome.kind === 'curated') log(`${mention.messageId} card: ${await verifyDiscordCard(reply, outcome)}`);
    } catch (err) {
      log(`${mention.messageId} card check failed: ${err.message}`);
    }
    await settle(mention, outcome.kind, placed.thread);
  }

  const inFlight = new Set();
  let closed = false;

  function handle(mention) {
    if (closed) {
      // Journaled unsettled, so the next start replays it.
      if (!journal.isSettled(mention.messageId)) journal.begin(mention);
      log(`${mention.messageId}: arrived while stopping; deferred to the next start`);
      return Promise.resolve();
    }
    const run = handleMention(mention);
    inFlight.add(run);
    run.then(() => inFlight.delete(run), () => inFlight.delete(run));
    return run;
  }
  handle.close = () => {
    closed = true;
    stopping.abort();
    return Promise.allSettled([...inFlight]);
  };
  return handle;
}

// On boot, every entry a crash left unsettled. `dispatch(mention)` runs the
// handler; entries that already replied settle without it, except one whose
// thread the editor has not taken yet: the handler sends the PUT, and needs
// only the entry's ids for that.
export async function replayPending({ journal, discord, dispatch, nowMs = Date.now(), log = () => {} }) {
  for (const entry of journal.pending()) {
    if (entry.replyId && entry.thread && !entry.thread.bound) {
      log(`sending ${entry.messageId}'s thread to the editor after a restart`);
      dispatch(entry);
      continue;
    }
    if (entry.replyId) {
      journal.finish(entry, entry.outcome);
      continue;
    }
    if (!(nowMs - entry.startedAt < MAX_REPLAY_AGE_MS)) {
      journal.abandon(entry, 'older than 24h');
      log(`abandoned ${entry.messageId}: older than 24h`);
      continue;
    }
    let mention;
    try {
      mention = await discord.fetchMention(entry.channelId, entry.messageId);
    } catch (err) {
      journal.abandon(entry, `message not fetchable: ${err.message}`);
      log(`abandoned ${entry.messageId}: ${err.message}`);
      continue;
    }
    log(`replaying ${entry.messageId} after a restart`);
    dispatch(mention);
  }
}
