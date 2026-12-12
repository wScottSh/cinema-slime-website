// Keeps each Episode thread named after its Episode (ADR 0023, decision 7). An
// Unnamed Episode's thread starts as "Recording <date>" and takes its Movie's
// title once the editor has one, so the editor's list is polled and a thread
// whose title changed is renamed.
//
//   createThreadRenamer({ intake, discord, intervalMs, log }) -> { poll(), start(), stop() }
//
// Discord allows 2 renames per thread per 10 minutes. A thread is renamed at
// most once per poll, and only when its title differs from the last one seen,
// so an unchanged title costs no Discord call.
export const THREAD_POLL_MS = 5 * 60_000;

export function createThreadRenamer({ intake, discord, intervalMs = THREAD_POLL_MS, log = () => {} }) {
  const named = new Map(); // threadId -> the title it was last renamed to, or found with
  let failing = false;
  let timer = null;
  let running = null;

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
    const seen = new Set();
    for (const { threadId, title } of threads) {
      if (seen.has(threadId) || named.get(threadId) === title) continue;
      seen.add(threadId);
      try {
        const result = await discord.renameThread(threadId, title);
        named.set(threadId, title);
        if (result === 'renamed') log(`thread ${threadId} renamed to "${title}"`);
      } catch (err) {
        log(`thread ${threadId}: rename to "${title}" failed: ${err.message}`);
      }
    }
  }

  // A poll still running when the next is due is not doubled.
  function poll() {
    running ??= pollOnce().finally(() => { running = null; });
    return running;
  }

  return {
    poll,
    start() {
      timer ??= setInterval(poll, intervalMs);
      poll();
    },
    // Resolves once a poll in progress has finished.
    stop() {
      clearInterval(timer);
      timer = null;
      return running ?? Promise.resolve();
    },
  };
}
