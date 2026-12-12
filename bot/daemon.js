// What the daemon does with one accepted mention: 👀 at once, run the
// Curator (or, for a Craig link or a solo Episode, the intake), then exactly one reply, then
// (for a curated Essay) watch Discord build that reply's card. A new Episode's reply goes in
// a thread of its own, whose id the editor is sent (ADR 0023, decision 7). The journal makes
// a redelivered or crashed message converge instead of repeating.
import { setTimeout as delay } from 'node:timers/promises';
import { parseMention } from '../src/curation-command.js';
import { verifyDiscordCard } from './card.js';
import { MAX_REPLAY_AGE_MS } from './journal.js';
import { renderOutcome } from './outcome.js';

// Waits before each retry of a failed thread PUT; the editor holds an
// Episode's messages for 2 minutes before it falls back to the channel.
export const BIND_RETRY_MS = [5_000, 15_000, 30_000, 45_000];

// handle(mention) runs one mention; handle.close() stops starting new ones
// and resolves once every in-flight one has settled.
export function createMentionHandler({ curator, intake, discord, journal, log = () => {}, bindRetryMs = BIND_RETRY_MS }) {
  async function bind(outcome, threadId, attempt) {
    try {
      await intake.bindThread(outcome.episodeId, threadId);
      return true;
    } catch (err) {
      log(`${outcome.episodeId} thread ${threadId}: PUT attempt ${attempt} failed: ${err.message}`);
      return false;
    }
  }

  // Where an Outcome's reply goes. Only a new Episode gets a thread; without
  // one (no permission, a thread already on the message) the reply stays in
  // the channel and the editor, never sent a thread id, falls back to it too.
  // finish() runs after the reply: the PUT retries when the first try failed.
  async function placeReply(outcome, mention) {
    const here = { threadId: null, finish: async () => {} };
    if (outcome.kind !== 'episode' || outcome.change !== 'created') return here;
    let threadId;
    try {
      threadId = await discord.startThread(mention, outcome.title ?? 'New Episode');
    } catch (err) {
      log(`${mention.messageId}: no thread for ${outcome.episodeId}, replying in the channel: ${err.message}`);
      return here;
    }
    if (await bind(outcome, threadId, 1)) return { threadId, finish: here.finish };
    return {
      threadId,
      finish: async () => {
        for (const [i, wait] of bindRetryMs.entries()) {
          await delay(wait);
          if (await bind(outcome, threadId, i + 2)) return;
        }
        log(`${outcome.episodeId}: gave up sending thread ${threadId}; the editor posts in the channel`);
      },
    };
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
      journal.finish(mention, entry.outcome);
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
    const place = await placeReply(outcome, mention);
    const reply = await discord.reply(mention, renderOutcome(outcome), { threadId: place.threadId });
    journal.replied(mention, reply.id, outcome.kind);
    try {
      if (outcome.kind === 'curated') log(`${mention.messageId} card: ${await verifyDiscordCard(reply, outcome)}`);
      await place.finish();
    } catch (err) {
      log(`${mention.messageId} card check failed: ${err.message}`);
    } finally {
      journal.finish(mention, outcome.kind);
    }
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
    return Promise.allSettled([...inFlight]);
  };
  return handle;
}

// On boot, every entry a crash left unsettled. `dispatch(mention)` runs the
// handler; entries that already replied settle without it.
export async function replayPending({ journal, discord, dispatch, nowMs = Date.now(), log = () => {} }) {
  for (const entry of journal.pending()) {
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
