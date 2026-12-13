# The Curator forwards Craig links to the editor over the WireGuard tunnel

**Date**: 2026-10-07
**Status**: accepted
**Amends**: ADR 0021 (the Curator)
**Amended**: 2026-12-10, decision 6 (solo Episodes); 2026-12-11, decision 7 (Episode threads)
**Context**: A podcast session is recorded in Discord by Craig, which DMs a link like `https://craig.horse/rec/<id>?key=<key>`. The cs-pod-editor, which turns a Craig recording into an Episode, runs on Unicron, not on the droplet. The ask: @mention the Curator with the Craig link in #admin-convos, the way an Essay link is curated, and have the editor start the Episode.

---

## Decisions

### 1. A Craig link is its own command, parsed with the others

`parseMention` (`src/curation-command.js`) yields `{ kind: 'intake', craig: { id, key }, title? }` for a message with one Craig link on `craig.horse` or `craig.chat`. The title is the rest of the message, with the bot mention and the link removed.

- Only `id` and `key` leave the parser. A Craig link can also carry `delete=`, the key that deletes the recording, and it is never stored, logged, or sent.
- A Craig link with no usable `key` is `unknown` (`craig-needs-key`), not an intake, so the reply says what is missing.
- A message with a Craig link and any second link (a Nostr link or another Craig link) is `unknown` (`two-links`). The Curator refuses rather than guesses, and the unused link would otherwise become part of the title.
- The break-glass CLI has no intake verb. The editor has its own tools.

### 2. The daemon routes intake to `bot/intake.js`; the journal and the reply are shared

`createMentionHandler` sends an intake (a Craig link, or a solo Episode per decision 6) to `intake.run(command, mention)` and every other command to `curator.run`. The 👀 reaction, the per-message journal, and the one reply work the same for both, so a redelivered mention is not handled twice. The editor is also idempotent on the Craig id: a replay after a crash gets `200` and the `exists` reply.

`bot/intake.js` makes one `POST https://10.77.0.2:8790/api/intake` with `{ craig, discord: { guildId, channelId, messageId, authorId, thread: true }, title? }` and a bearer secret, and maps the answer to an Outcome (`thread` is decision 7). Each variant has its own template in `bot/outcome.js`:

| Editor answer | Outcome |
|---|---|
| `201` | `episode` `created` (solo: `solo-created`, decision 6): the Episode's title (the editor's, else the mention's), and not to upload video until the editor posts the upload folder |
| `200` | `episode` `exists` (solo: `solo-exists`): the link, and the Episode's thread when the answer's `threadId` names one (decision 7) |
| `422` with `invalid_key`, `no_rec`, `recording_deleted`, `rec_no_data`, `invalid_rec` | `refused` `craig-<code>`, one message per code |
| `422` with another code | `refused` `craig-other`, naming the code |
| `422` with `craig_unreachable` | `failed` `craig` |
| `401` | `failed` `editor-auth` |
| `400`, or any answer off the contract | `failed` `editor-response` |
| `5xx`, refused connection, no answer in 20 s | `failed` `editor` |
| a certificate other than the pinned one | `failed` `editor-cert` |
| no `intake` config or an empty secret | `failed` `intake-off` |

The bot's job ends with that reply, plus the thread of decision 7. The editor posts everything later (the upload folder, the ingested message, failures) through its own webhook, into the Episode's thread.

### 3. The editor's certificate is pinned by fingerprint

The editor's certificate is self-signed and names no host or IP, so neither CA nor hostname verification can pass. `bot/intake.js` opens the TLS socket with chain verification off, compares the leaf certificate's SHA-256 fingerprint with `intake.certSha256` from `config.json`, and destroys the socket on any mismatch. The HTTP request is created only after the fingerprint matches, so the secret is never written to an unpinned connection. `bot/intake.test.js` runs a local HTTPS server with a second throwaway certificate and checks that it receives nothing.

When the editor's certificate is replaced, `intake.certSha256` must change with it; until then every intake gets the `editor-cert` reply.

### 4. Configuration is optional; curation never depends on it

- `config.json` gains `intake: { url, certSha256 }`.
- The secret is a systemd credential, `cspod-intake-secret`, loaded like the others. It is the editor's `CSPOD_INTAKE_SECRET`. The deploy workflow ships it from the optional GitHub secret `CSPOD_INTAKE_SECRET`; when that is unset, the droplet keeps the copy it has.
- `LoadCredential=` fails the unit when the file is missing, so the installer creates the credential empty when nothing was shipped. An empty secret, a missing or malformed `intake` block, or a non-`https` URL makes every intake answer `intake-off`, and Essay curation keeps working.

### 5. The tunnel is the only path

The droplet is `10.77.0.1` on the `cspod` WireGuard tunnel and may open TCP to `10.77.0.2:8790` and nothing else. The bot still opens no listening socket (ADR 0021): it is a client of the editor, as it is of Discord and the relays.

### 6. A solo Episode is the same intake with a person in place of a recording

*Amended 2026-12-10.* Some Episodes have one person and no Craig recording: they record camera and mic themselves. `@Curator solo <Episode title>` starts one.

- `parseMention` reads `solo` right after a Craig link and before `name:` and `slug:`, so a title holding `name:` or quotes is the title as written. A Craig link anywhere in the message still wins, and `solo` is then part of its title. `solo` counts only as the first word other than user mentions.
- The parser yields `{ kind: 'intake', solo: { userId }, title }`. `userId` is the one other user the message mentions (`<@id>` or `<@!id>`, never the bot), whose token is not part of the title; it is `null` when no other user is mentioned, meaning the author. The title is required and cut to 120 characters. More than one other user is `unknown` (`solo-many-people`), no title is `unknown` (`solo-needs-title`), and a Nostr link among the words is `two-links`.
- The parser sees only text, so the names come from the Gateway message. The Discord adapter adds `users: { [id]: { username, globalName } }` to every Mention, for the author and every user in `message.mentions.users`. A replay fetches the message again and gets the same map. A mentioned id missing from it (a typed `<@id>` Discord did not resolve) is `unknown` (`solo-unknown-user`) and nothing is sent.
- The body is `{ solo: { id, username, globalName }, discord, title }` with no `craig` key, on the same URL, secret and pin. The editor answers `201` or `200` as for a Craig link (a `200` means this message already started it), `400` for a bad body, and never `422`; a solo `422` is `editor-response`, so a Craig refusal can never be the reply.
- A solo `episode` Outcome carries `solo: { forName }`. `forName` is `null` for the author's own Episode, else the person's global name, or their username when they have none. The `created` reply says not to upload anything yet and, for someone else, names them. As after a Craig intake, the editor posts the upload folder itself.

### 7. Each new Episode has its own thread

*Amended 2026-12-11.* Every message about one Episode belongs in one thread named for it, not in the channel. The editor posts through a webhook and cannot create threads, so the bot creates them. This applies to Episodes started from now on; older ones stay in the channel.

- The intake body's `discord` carries `thread: true`, for Craig and solo alike. The editor then holds its messages for that Episode until it gets the thread id, and after 2 minutes without one it posts in the channel.
- An editor from before threads validates `discord` strictly and answers `400` to `thread` without creating anything. On a `400`, `bot/intake.js` sends the same `POST` once more without `thread`. When that is taken, the Episode is threadless: the reply goes to the channel, no thread is made and no `PUT` is sent, as before threads. The log says once per run that the editor does not know threads. A `400` to the second `POST` is `editor-response`, as before.
- Deploy the editor first, then the bot. A bot deployed first, or an editor rolled back alone, still starts Episodes, in the channel.
- After a `201`, `createMentionHandler` starts a public thread from the mention (`discord.startThread`), named by the editor's `title` (`Recording <date>` for an Episode started with no title, which the editor calls Unnamed), cut to Discord's 100 characters, with the longest auto-archive time, 7 days. It records the thread in the mention's journal entry, posts its reply in the thread, and only then sends the id with `PUT <origin of intake.url>/api/intake/<episodeId>/thread` and `{ threadId }`, on the same pin and secret; the editor answers `200 { episodeId, threadId }`. The editor releases its held messages on the `PUT`, so the bot's reply ("don't upload yet") is always above the editor's upload folder.
- `placeReply` in `bot/daemon.js` is the one place that decides where a reply goes: the new thread after a `201`, otherwise the mention, as before.
- When the thread cannot be created (a missing permission, a thread already on that message), the reply goes to the channel as before, the log says why, and no `PUT` is sent: the editor falls back to the channel itself.
- When the `PUT` fails, it is retried after 5, 15 and 30 s (`BIND_RETRY_MS`). Each attempt is cut at 20 s or at what is left of `BIND_BUDGET_MS`, 100 s from the first attempt, so the whole effort ends inside the editor's 2 minutes and a wait that would pass the budget is not started. A `400` or `404` is not retried: the editor would answer the same. On shutdown, a wait between retries is abandoned at once, so the bind holds the 60 s drain for at most one 20 s attempt.
- A crash, or a shutdown during the retries, after the reply and before the editor took the `PUT` leaves the entry `replied` with its thread unbound, and a thread with the reply in it; the editor falls back to the channel after its 2 minutes. The next start sends the `PUT` from the journal without fetching the message or replying again, and the editor posts that Episode's later messages in the thread. A crash after the thread is made and before the reply is replayed: the editor answers `200` for this message's Episode, and the reply goes into the recorded thread as a new Episode's, followed by the `PUT`. Only a crash between Discord creating the thread and the journal recording it leaves an empty thread and a channel reply.
- A `200` (the recording or the message already has an Episode) never makes a second thread. When the answer's `threadId` names a thread, the channel reply links it (`<#threadId>`); when it is `null` (an older Episode), the reply is as before.
- Refusals and failures reply in the channel and make no thread, because a thread follows only a `201`.
- An Unnamed Episode takes its film's title later, once the editor knows it. Every 5 minutes (`intake.threadPollMinutes` in `config.json`) `bot/threads.js` calls `GET <origin>/api/intake/threads`, which answers `{ threads: [{ episodeId, threadId, title }] }`, and renames a thread only when its Episode's title changed since the bot last set or recorded it. A name a person gives the thread stays until the title changes again, across restarts: the last title per thread is kept in `thread-names.json` in the bot's state directory, written through a temporary file and a rename as the journal is, and threads the editor no longer lists are dropped from it. A thread with no record there (first sight, or the file lost) is renamed only when its name is the one the bot gives a new Unnamed Episode's thread (`Recording <date>`, or `New Episode` when the editor gave no title) or already equals the title; otherwise the title is recorded and the name kept. Discord allows 2 renames per thread in 10 minutes, so a thread is renamed at most once per poll, and a title equal to the recorded one makes no Discord call. A deleted thread is skipped. A rename that fails (a locked thread, a lost permission) is logged once and not tried again until the title changes or the bot restarts. A failed poll (the editor down, a `404` from an older editor) is logged once until the editor answers again. The timer stops on shutdown, which waits at most 10 s for a poll in progress and starts no further rename. An archived thread is unarchived by its rename.
- This amends ADR 0021's channel rule: a mention in a thread of the configured channel is admitted too. A Craig link or `solo` there is not sent to the editor; the reply, in that thread, says to start Episodes in the channel (`unknown` `intake-in-thread`), because a thread can only start from a channel message. Curation commands work in a thread as in the channel, with the same replies.
- Permissions: the bot needs Create Public Threads and Send Messages in Threads in the channel. It needs no Manage Threads: Discord lets a thread's creator rename it with Send Messages in Threads.

## Alternatives considered

- **The editor reads Discord itself.** A second bot in the channel would need its own token and its own redelivery handling, and two bots would answer the same mention. Lost on duplication.
- **Trust the self-signed certificate as a CA** (`ca: <pem>`). The certificate names no host, so Node's hostname check would still have to be replaced, and the droplet would hold a PEM instead of one line of config. Lost on size: the fingerprint pin is the same trust in less.
- **A `solo:` option parsed with `name:` and `slug:`.** A title with a quote or `name:` would be refused as `bad-name` or lose words. Lost to a leading verb read first.
- **Look up the mentioned user through the Discord API.** The Gateway message already carries every mentioned user's username and global name. Lost on an extra request that adds nothing.
- **Pick the Craig link when a Nostr link is also present.** The Nostr link would become part of the Episode title. Lost to refusing.
- **The editor creates the thread with a bot token of its own.** A second bot token, and a second Discord client, for one API call. Lost on duplication, as the editor reading Discord did.
- **Rename the thread from a message the editor sends the bot.** The bot opens no listening socket (ADR 0021, decision 5 here), so it cannot be told. Lost to polling, which needs nothing new on the droplet.
- **Ignore a Craig link or `solo` in a thread.** A silent mention looks like a broken bot. Lost to a one-line reply pointing at the channel.
- **`PUT` the thread id before the reply.** The editor releases its held messages on the `PUT`, so its upload folder could land above the bot's "don't upload yet". Lost to reply first.
- **Recover a crashed bind from the thread id alone.** A thread started from a message has the message's id (Discord's Start Thread from Message), so the id is known without recording it, but the Episode id is not. Lost to recording `{ episodeId, threadId }` in the journal entry the replay already reads.
- **Keep the renamer's titles in memory.** Every restart would rename back each thread a person had renamed. Lost to a state file.

## Consequences

- Starting an Episode, from Craig or solo, is one mention, and the reply arrives as soon as the editor answers (at most 20 s).
- A rotated editor certificate or secret breaks intake until the droplet config or credential is updated; the reply names which one.
- The Curator now depends on a host it does not control for one command. An editor or tunnel outage gets the `editor` reply and changes nothing else.
- Until the bot has Create Public Threads in the channel, every new Episode replies in the channel and the editor posts there after its 2-minute wait, as before threads.
- A crash between the reply and its `PUT` leaves a thread holding the reply; the editor posts in the channel until the next start sends the `PUT`, and in the thread after.
- Production `config.json` has an empty `allowedUserIds`, so admitting threads of the channel (this decision) lets anyone who can post in a thread there command the bot, as anyone who can post in the channel already could. Public threads of a private channel are visible only to its members, but Discord gives Send Messages in Threads separately from Send Messages, so a member who may not post in the channel itself may still be able to post in its threads.
