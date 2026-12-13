// The Discord Gateway adapter: the only module that sees discord.js types.
// Incoming messages become Mentions; outgoing replies are { id, text, edit,
// waitForCard }. The Curator never learns Discord exists.
//
//   Mention: { messageId, channelId, parentChannelId, guildId, authorId, authorIsBot, content, mentionsBot, users }
//            parentChannelId: the channel a thread belongs to when the message is in a thread, else null
//            users: { [id]: { username, globalName } } for the author and every user the message mentions
//   Card:    { title, url }   embeds[0] of a MESSAGE_UPDATE for one of our replies
import { Client, DiscordAPIError, Events, GatewayIntentBits, RESTJSONErrorCodes, ThreadAutoArchiveDuration } from 'discord.js';
import { botMentionTokens } from '../src/curation-command.js';

const RECENT_CARDS = 50;
const THREAD_NAME_MAX = 100;

// Discord's 1-100 character channel name, cut without splitting a surrogate pair.
export function threadName(title) {
  const name = String(title ?? '').trim().slice(0, THREAD_NAME_MAX);
  return /[\uD800-\uDBFF]$/.test(name) ? name.slice(0, -1) : name;
}

// Pure. Only an explicit user mention of the bot, by a human, in the
// configured channel or a thread of it. An empty allowlist admits anyone who
// can post there (the channel itself is private).
export function isAuthorized(mention, config) {
  return mention.guildId === config.guildId
    && (mention.channelId === config.channelId || mention.parentChannelId === config.channelId)
    && !mention.authorIsBot
    && mention.mentionsBot
    && (config.allowedUserIds.length === 0 || config.allowedUserIds.includes(mention.authorId));
}

export function toMention(message, botUserId, botRoleId) {
  return {
    messageId: message.id,
    channelId: message.channelId,
    parentChannelId: message.channel?.isThread?.() ? message.channel.parentId : null,
    guildId: message.guildId,
    authorId: message.author.id,
    authorIsBot: message.author.bot,
    content: message.content,
    // A reply that pings the bot is not a request; only a written <@bot> or <@&its role> is.
    mentionsBot: botMentionTokens(botUserId, botRoleId).some((token) => message.content.includes(token)),
    users: Object.fromEntries([message.author, ...message.mentions.users.values()]
      .map((user) => [user.id, { username: user.username, globalName: user.globalName ?? null }])),
  };
}

const cardOf = (embeds) => (embeds?.[0] ? { title: embeds[0].title ?? null, url: embeds[0].url ?? null } : null);

export async function connectDiscord({ token, config, onMention, log = () => {} }) {
  // A mention of the bot's managed role (what Discord's autocomplete often
  // inserts) arrives with empty content unless the privileged MessageContent
  // intent is on; only a mention of the bot user is exempt. The intent must
  // also be enabled in the Developer Portal, or the Gateway refuses to connect.
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });

  // Latest card per recent reply, plus who is waiting on it. Recorded from the
  // raw Gateway packet so an unfurl that lands before send() returns is kept.
  const cards = new Map();
  const waiters = new Set();
  client.on('raw', (packet) => {
    if (packet.t !== 'MESSAGE_UPDATE' || !packet.d?.embeds) return;
    const card = cardOf(packet.d.embeds);
    if (!card) return;
    cards.set(packet.d.id, card);
    if (cards.size > RECENT_CARDS) cards.delete(cards.keys().next().value);
    for (const waiter of waiters) waiter(packet.d.id, card);
  });

  let botRoleId = null;
  client.on(Events.MessageCreate, (message) => {
    const mention = toMention(message, client.user.id, botRoleId);
    if (!isAuthorized(mention, config)) return;
    onMention(mention);
  });
  client.on(Events.Error, (err) => log(`discord error: ${err.message}`));
  client.on(Events.ShardDisconnect, () => log('gateway disconnected; discord.js will resume'));

  const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
  await client.login(token);
  await ready;
  try {
    botRoleId = (await (await client.guilds.fetch(config.guildId)).members.fetchMe()).roles.botRole?.id ?? null;
  } catch (err) {
    log(`could not look up the bot's managed role, so only <@bot> mentions count: ${err.message}`);
  }
  log(`gateway ready as ${client.user.tag}${botRoleId ? ` (role ${botRoleId})` : ''}`);

  const channel = async (id) => client.channels.cache.get(id) ?? client.channels.fetch(id);

  function waitForCard(messageId, matches, timeoutMs) {
    if (matches(cards.get(messageId))) return Promise.resolve(cards.get(messageId));
    return new Promise((resolve) => {
      const waiter = (id, card) => {
        if (id !== messageId || !matches(card)) return;
        done(card);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      function done(card) {
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve(card);
      }
      waiters.add(waiter);
    });
  }

  return {
    botUserId: client.user.id,
    botRoleId,

    async react(mention, emoji) {
      await (await channel(mention.channelId)).messages.react(mention.messageId, emoji);
    },

    // A reply to the mention, or with threadId a message in that thread (which
    // the mention started, so it cannot reply to it there).
    async reply(mention, text, { threadId = null } = {}) {
      const sent = await (await channel(threadId ?? mention.channelId)).send({
        content: text,
        ...(!threadId && { reply: { messageReference: mention.messageId, failIfNotExists: false } }),
        allowedMentions: { parse: [] },
        // Discord drops a second send with the same nonce, so a replayed run
        // does not reply twice.
        nonce: mention.messageId,
        enforceNonce: true,
      });
      if (cardOf(sent.embeds) && !cards.has(sent.id)) cards.set(sent.id, cardOf(sent.embeds));
      const reply = {
        id: sent.id,
        text,
        async edit(next) {
          reply.text = next;
          await sent.edit({ content: next, allowedMentions: { parse: [] } });
        },
        waitForCard: (matches, timeoutMs) => waitForCard(sent.id, matches, timeoutMs),
      };
      return reply;
    },

    // A public thread started from the mention; resolves to its id.
    async startThread(mention, title) {
      const thread = await (await channel(mention.channelId)).threads.create({
        startMessage: mention.messageId,
        name: threadName(title),
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      });
      return thread.id;
    },

    // 'renamed', 'unchanged', 'kept' when `from(current name)` is false, or
    // 'missing' for a deleted thread. The bot created the thread, so Send
    // Messages in Threads is enough to rename it; an archived one is
    // unarchived in the same call, as Discord requires.
    async renameThread(threadId, title, { from = () => true } = {}) {
      let thread;
      try {
        thread = await channel(threadId);
      } catch (err) {
        if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownChannel) return 'missing';
        throw err;
      }
      if (!thread?.isThread()) return 'missing';
      const name = threadName(title);
      if (!name || thread.name === name) return 'unchanged';
      if (!from(thread.name)) return 'kept';
      await thread.edit({ name, ...(thread.archived && { archived: false }) });
      return 'renamed';
    },

    async fetchMention(channelId, messageId) {
      return toMention(await (await channel(channelId)).messages.fetch(messageId), client.user.id, botRoleId);
    },

    close: () => client.destroy(),
  };
}
