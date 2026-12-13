// Keeps each Episode thread named after its Episode (ADR 0023, decision 7). An
// Unnamed Episode's thread starts as "Recording <date>" and takes its Movie's
// title once the editor has one, so the editor's list is polled and a thread
// whose title changed is renamed.
//
//   createThreadRenamer({ intake, discord, statePath, intervalMs, log }) -> { poll(), start(), stop() }
//
// The bot renames a thread only when its Episode's title changed since the
// bot last set or recorded it, so a name a person gave the thread stays until
// the title changes. Those titles live in `statePath`, { [threadId]: title },
// across restarts. A thread with no record is renamed only from the name the
// bot gives a new Unnamed Episode's thread; otherwise its title is recorded.
//
// Discord allows 2 renames per thread per 10 minutes. A thread is renamed at
// most once per poll, and an unchanged title costs no Discord call.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const THREAD_POLL_MS = 5 * 60_000;
export const STOP_WAIT_MS = 10_000;

// What startThread names a thread before the editor knows the film: the
// editor's title for an Unnamed Episode, or the bot's own when it gave none.
const PLACEHOLDER = /^(Recording \d{4}-\d{2}-\d{2}|New Episode)$/;

function load(path) {
  try {
    const titles = JSON.parse(readFileSync(path, 'utf8'));
    return new Map(Object.entries(titles).filter(([, title]) => typeof title === 'string'));
  } catch {
    return new Map();
  }
}

function save(path, titles) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(titles)));
  renameSync(tmp, path);
}

export function createThreadRenamer({ intake, discord, statePath, intervalMs = THREAD_POLL_MS, stopWaitMs = STOP_WAIT_MS, log = () => {} }) {
  const titles = load(statePath); // threadId -> the title the bot last set or recorded
  const failed = new Map(); // threadId -> a title whose rename failed; not retried until the title changes
  let failing = false;
  let stopped = false;
  let timer = null;
  let running = null;

  async function nameThread(threadId, title) {
    const known = titles.has(threadId);
    const result = await discord.renameThread(threadId, title, { from: known ? () => true : (name) => PLACEHOLDER.test(name) });
    if (result === 'renamed') log(`thread ${threadId} renamed to "${title}"`);
    if (result === 'kept') log(`thread ${threadId}: kept its name; renamed when its title next changes from "${title}"`);
  }

  async function pollOnce() {
    let threads;
    try {
      threads = await intake.listThreads();
    } catch (err) {
      if (!failing) log(`thread names: the editor's thread list failed (${err.message}); retrying every ${intervalMs / 60_000} min`);
      failing = true;
      return;
    }
    if (failing) log('thread names: the editor answers again');
    failing = false;
    const listed = new Set(threads.map(({ threadId }) => threadId));
    let changed = false;
    for (const threadId of titles.keys()) {
      if (listed.has(threadId)) continue;
      titles.delete(threadId);
      changed = true;
    }
    const seen = new Set();
    for (const { threadId, title } of threads) {
      if (stopped) break;
      if (seen.has(threadId) || titles.get(threadId) === title || failed.get(threadId) === title) continue;
      seen.add(threadId);
      try {
        await nameThread(threadId, title);
        titles.set(threadId, title);
        changed = true;
      } catch (err) {
        failed.set(threadId, title);
        log(`thread ${threadId}: rename to "${title}" failed, not retried until its title changes: ${err.message}`);
      }
    }
    if (changed) save(statePath, titles);
  }

  // A poll still running when the next is due is not doubled.
  function poll() {
    running ??= pollOnce().catch((err) => log(`thread names: poll failed: ${err.stack}`)).finally(() => { running = null; });
    return running;
  }

  return {
    poll,
    start() {
      timer ??= setInterval(poll, intervalMs);
      poll();
    },
    // Resolves once a poll in progress has finished, or after stopWaitMs. A
    // poll still running starts no further rename.
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
      if (!running) return Promise.resolve();
      const wait = new AbortController();
      const bound = delay(stopWaitMs, undefined, { signal: wait.signal }).catch(() => {});
      return Promise.race([running, bound]).finally(() => wait.abort());
    },
  };
}
