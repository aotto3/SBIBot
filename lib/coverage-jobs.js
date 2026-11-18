'use strict';

const db      = require('./db');
const utils   = require('./utils');
const cfg     = require('./config');
const members = require('./members');
const { showAutoRole, showCharacters, getDiscordRoleName, getShowRole, classifyReaction } = require('./shows');
const { planMissingRolePings, buildEodDM, buildAllRespondedDM, analyzeCoverage, partitionPassedGames, buildPassedGameCancelDM, buildCancelledGamePost } = require('./coverage');
const { extractMaybeReactorIds, planMaybeNudges, buildMaybeNudgeDM } = require('./maybe-nudge');

// ─── Shared helpers ────────────────────────────────────────────────────────────

async function fetchYesReactors(discord, message) {
  const reaction = message.reactions.cache.find(r => r.emoji.name === '✅');
  if (!reaction) return new Map();
  return discord.fetchReactionUsers(reaction);
}

function planNonResponderMentions(memberIds, reactorIds, exclusionIds) {
  const reacted  = new Set(reactorIds);
  const excluded = new Set(exclusionIds);
  return memberIds.filter(id => !reacted.has(id) && !excluded.has(id));
}

/**
 * Choose which planned pings to actually send.
 * Pure — no I/O.
 *
 * - 'all'   → every planned item (the scheduled 8am behavior).
 * - 'smart' → only items whose post has NOT already been pinged today, so a manual
 *             re-run picks up exactly the drops instead of re-pinging everyone.
 *
 * @param {Array<{ messageId: string }>} plan
 * @param {string[]} alreadyPingedMessageIds  Original message ids pinged today
 * @param {'all'|'smart'} mode
 */
function planCoveragePingTargets(plan, alreadyPingedMessageIds = [], mode = 'all') {
  if (mode === 'smart') {
    const pinged = new Set(alreadyPingedMessageIds);
    return plan.filter(p => !pinged.has(p.messageId));
  }
  return plan;
}

/**
 * Fetch a guild's member roster with bounded retry + backoff.
 *
 * The underlying fetch is a gateway opcode-8 request that Discord rate-limits and
 * that can also time out ("Members didn't arrive in time"). A single transient
 * failure would otherwise abort the whole run and drop every reminder, so retry a
 * few times before giving up. `sleep` is injectable for deterministic tests.
 *
 * @param {{ fetchGuildMembers: (guild: any) => Promise<any> }} discord
 * @param {any} guild
 * @param {{ retries?: number, baseDelayMs?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 */
async function fetchGuildMembersWithRetry(
  discord,
  guild,
  { retries = 2, baseDelayMs = 1500, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {},
) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await discord.fetchGuildMembers(guild);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        console.warn(`[scheduler] guild member fetch failed (attempt ${attempt + 1}/${retries + 1}), retrying: ${err.message}`);
        await sleep(baseDelayMs * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

// ─── Coverage role-ping execute ────────────────────────────────────────────────

async function runCoverageRolePings(discord, repo, opts = {}) {
  const { mode = 'all', preview = false, alreadyPingedMessageIds = [] } = opts;
  const openShifts   = repo.getOpenShifts();
  const openGames    = repo.getOpenGames();
  if (!openShifts.length && !openGames.length) return { planned: 0, sent: 0, failed: [] };

  const exclusionIds = db.getCoveragePingExclusions();

  // Maps: messageId → show / dateTimeStr / date / time / requester_id / requester_name / shift meta
  const showByMessageId          = new Map();
  const dateTimeByMessageId      = new Map();
  const dateByMessageId          = new Map();
  const timeByMessageId          = new Map();
  const requesterByMessageId     = new Map(); // coverage shifts only; used to exclude requester from pings
  const requesterNameByMessageId = new Map(); // coverage shifts only; used in manager DM
  const shiftMetaByMessageId     = new Map(); // coverage shifts only; messageId → { id, alertSent }

  // Enrich shifts with missingRoles
  const enrichedShifts = [];
  for (const s of openShifts) {
    if (!s.shift_message_id || !s.channel_id) continue;

    const roleForShift = s.character ?? showAutoRole(s.show);
    if (!roleForShift) continue;

    let missingRoles = [roleForShift];
    try {
      const ch       = await discord.fetchChannel(s.channel_id);
      const msg      = await discord.fetchMessage(ch, s.shift_message_id);
      const yesUsers = await fetchYesReactors(discord, msg);
      const { isFilled } = await analyzeCoverage(ch.guild, yesUsers, s.show, s.character ?? null);
      if (isFilled) missingRoles = [];
    } catch (err) {
      console.warn(`[scheduler] Could not check reactions for shift ${s.id}:`, err.message);
      continue;
    }

    showByMessageId.set(s.shift_message_id, s.show);
    dateTimeByMessageId.set(s.shift_message_id, utils.formatShiftDateTime(s.date, s.time));
    dateByMessageId.set(s.shift_message_id, s.date);
    timeByMessageId.set(s.shift_message_id, s.time);
    if (s.requester_id)   requesterByMessageId.set(s.shift_message_id, s.requester_id);
    if (s.requester_name) requesterNameByMessageId.set(s.shift_message_id, s.requester_name);
    shiftMetaByMessageId.set(s.shift_message_id, { id: s.id, alertSent: !!s.all_responded_alert_sent });
    enrichedShifts.push({ ...s, missingRoles });
  }

  // Enrich games with missingRoles
  const enrichedGames = [];
  for (const g of openGames) {
    if (!g.message_id || !g.channel_id) continue;

    let missingRoles = [];
    try {
      const ch       = await discord.fetchChannel(g.channel_id);
      const guild    = ch.guild;
      const msg      = await discord.fetchMessage(ch, g.message_id);
      const yesUsers = await fetchYesReactors(discord, msg);
      const { isFilled, missingRoles: mr } = await analyzeCoverage(guild, yesUsers, g.show);
      if (!isFilled) {
        if (mr.length > 0) {
          missingRoles = mr;
        } else {
          const autoRole = showAutoRole(g.show);
          if (autoRole) missingRoles = [autoRole];
        }
      }
    } catch (err) {
      console.warn(`[scheduler] Could not check reactions for game ${g.id}:`, err.message);
      continue;
    }

    showByMessageId.set(g.message_id, g.show);
    dateTimeByMessageId.set(g.message_id, utils.formatShiftDateTime(g.date, g.time));
    dateByMessageId.set(g.message_id, g.date);
    timeByMessageId.set(g.message_id, g.time);
    enrichedGames.push({ ...g, missingRoles });
  }

  const plan = planMissingRolePings(enrichedShifts, enrichedGames);
  if (!plan.length) return { planned: 0, sent: 0, failed: [] };

  // 'smart' mode (manual re-run) skips posts already pinged today; 'all' keeps every item.
  const targets = planCoveragePingTargets(plan, alreadyPingedMessageIds, mode);
  if (!targets.length) return { planned: 0, sent: 0, failed: [] };

  // Preview: report what would be pinged without sending anything.
  if (preview) {
    return {
      planned: targets.length,
      sent:    0,
      failed:  [],
      preview: targets.map(t => ({
        messageId: t.messageId,
        show:      showByMessageId.get(t.messageId),
        dateTime:  dateTimeByMessageId.get(t.messageId),
      })),
    };
  }

  console.log(`[scheduler] Sending ${targets.length} missing-role ping(s)`);

  // Hydrate each guild's roles + members exactly once per run. Fetching the full
  // member roster is a gateway opcode-8 request that Discord rate-limits hard; doing
  // it once per reminder (as before) dropped all but the first ping each morning.
  const hydratedGuilds = new Set();
  let   sent   = 0;
  const failed = [];

  for (const { channelId, roleNames, messageId } of targets) {
    try {
      const ch    = await discord.fetchChannel(channelId);
      const guild = ch.guild;
      if (!hydratedGuilds.has(guild.id)) {
        await discord.fetchGuildRoles(guild);
        await fetchGuildMembersWithRetry(discord, guild);
        hydratedGuilds.add(guild.id);
      }

      const show            = showByMessageId.get(messageId);

      // Collect all reactors (any emoji) + maybe-reactors in one pass. "maybe"
      // is classified so plain ❓ counts alongside the show's custom maybe emoji.
      const reactorIds      = new Set();
      const maybeReactorIds = new Set();
      try {
        const msg = await discord.fetchMessage(ch, messageId);
        for (const reaction of msg.reactions.cache.values()) {
          const isMaybe = show && classifyReaction(show, reaction.emoji.name) === 'maybe';
          const users = await discord.fetchReactionUsers(reaction);
          users.forEach(u => {
            reactorIds.add(u.id);
            if (isMaybe) maybeReactorIds.add(u.id);
          });
        }
      } catch (err) {
        console.warn(`[scheduler] Could not fetch reactors for ${messageId}, falling back to role pings:`, err.message);
      }

      const mentions       = [];
      const exhaustedRoles = []; // roles where all effective members responded but none said yes

      for (const roleName of roleNames) {
        const discordRoleName = show ? getDiscordRoleName(show, roleName) : roleName;
        const discordRole     = guild.roles.cache.find(r => r.name === discordRoleName);

        if (!discordRole) {
          mentions.push(`@${discordRoleName}`);
          continue;
        }

        const memberIds        = [...discordRole.members.keys()];
        const shiftRequester   = requesterByMessageId.get(messageId);
        const pingExclusionIds = shiftRequester ? [...exclusionIds, shiftRequester] : exclusionIds;
        const nonResponders    = planNonResponderMentions(memberIds, reactorIds, pingExclusionIds);

        // Effective members are those not in the exclusion list (e.g. not the requester)
        const excludedSet      = new Set(pingExclusionIds);
        const effectiveMembers = memberIds.filter(id => !excludedSet.has(id));

        if (nonResponders.length > 0) {
          // Some members haven't responded yet — ping them individually
          mentions.push(...nonResponders.map(id => `<@${id}>`));
        } else if (effectiveMembers.length > 0) {
          // All effective members responded but none said yes — DM path, no channel ping
          exhaustedRoles.push(roleName);
        } else {
          // No effective members in role (empty or fully excluded) — @role fallback
          mentions.push(`<@&${discordRole.id}>`);
        }
      }

      // Send DMs when all cast for one or more roles have responded with no availability
      const shiftMeta = shiftMetaByMessageId.get(messageId);
      if (exhaustedRoles.length > 0 && shiftMeta && !shiftMeta.alertSent) {
        const dateTimeStr = dateTimeByMessageId.get(messageId);
        const postLink    = `https://discord.com/channels/${guild.id}/${channelId}/${messageId}`;
        const maybeNames  = [...maybeReactorIds]
          .map(id => members.getDisplayName(id, null))
          .filter(Boolean);

        const requesterId = requesterByMessageId.get(messageId);
        if (requesterId) {
          try {
            await discord.sendDM(requesterId,
              buildAllRespondedDM(exhaustedRoles, show, dateTimeStr, postLink, 'requester', maybeNames));
          } catch (err) {
            console.warn(`[scheduler] Could not DM requester for shift ${shiftMeta.id}:`, err.message);
          }
        }

        const managerId     = cfg.getCoverageManagerId();
        const requesterName = requesterNameByMessageId.get(messageId) ?? null;
        if (managerId) {
          try {
            await discord.sendDM(managerId,
              buildAllRespondedDM(exhaustedRoles, show, dateTimeStr, postLink, 'manager', maybeNames, requesterName));
          } catch (err) {
            console.warn(`[scheduler] Could not DM cast manager for shift ${shiftMeta.id}:`, err.message);
          }
        }

        repo.markAllRespondedAlertSent(shiftMeta.id);
        shiftMeta.alertSent = true;
        console.log(`[scheduler] Sent all-responded alert for shift ${shiftMeta.id} (${exhaustedRoles.join(', ')})`);
      }

      // Send channel ping for roles that still have non-responders
      if (mentions.length > 0) {
        const dateTimeStr = dateTimeByMessageId.get(messageId);
        const forPart     = dateTimeStr ? ` for ${dateTimeStr}` : '';
        const link        = `https://discord.com/channels/${guild.id}/${channelId}/${messageId}`;
        const content     = `${mentions.join(' ')} Reminder: coverage still needed${forPart} — click this link and indicate your availability ASAP: ${link}. (Reminder: do not react to this message directly, it will not register)`;
        const pingMsg     = await discord.sendMessage(ch, content);
        console.log(`[scheduler] Sent role ping in channel ${channelId} for message ${messageId}`);
        try {
          repo.savePingMessage(
            pingMsg.id,
            messageId,
            channelId,
            showByMessageId.get(messageId),
            dateByMessageId.get(messageId),
            timeByMessageId.get(messageId),
          );
        } catch (err) {
          console.warn(`[scheduler] Could not save ping message record for ${pingMsg.id}:`, err.message);
        }
      }

      sent++;
    } catch (err) {
      console.error(`[scheduler] Role ping failed for message ${messageId}:`, err.message);
      failed.push({ id: messageId, type: 'coverage-ping', reason: err.message });
    }
  }

  return { planned: targets.length, sent, failed };
}

// ─── EOD coverage reminder execute ────────────────────────────────────────────

async function runEodCoverageReminder(discord, repo) {
  const managerId = cfg.getCoverageManagerId();
  const today     = utils.todayCentral();

  // Auto-cancel custom games whose date passed without confirmation. This runs even
  // when no cast manager is configured; only the notice DM needs one. deactivateGame
  // sets confirmed_at, so a cancelled game drops out of the unconfirmed-games query,
  // making the sweep naturally one-time and self-healing on the next run after an outage.
  const { passed, upcoming } = partitionPassedGames(repo.getUnconfirmedGames(), today);
  const cancelledItems = [];
  for (const g of passed) {
    repo.deactivateGame(g.id);
    let postLink = null;
    if (g.channel_id && g.message_id) {
      try {
        const ch  = await discord.fetchChannel(g.channel_id);
        postLink  = `https://discord.com/channels/${ch.guild.id}/${g.channel_id}/${g.message_id}`;
        const msg = await discord.fetchMessage(ch, g.message_id);
        await discord.editMessage(msg, {
          content:    buildCancelledGamePost(msg.content, '⌛ **Date passed without confirmation**'),
          components: [],
        });
      } catch (err) {
        console.warn(`[scheduler] EOD: could not edit passed game ${g.id} post:`, err.message);
      }
    }
    cancelledItems.push({ show: g.show, date: g.date, time: g.time, postLink });
    console.log(`[scheduler] Auto-cancelled passed game ${g.id} (${g.show} ${g.date})`);
  }

  if (managerId && cancelledItems.length) {
    try {
      await discord.sendDM(managerId, buildPassedGameCancelDM(cancelledItems));
    } catch (err) {
      console.error('[scheduler] EOD: failed to send passed-game cancel DM:', err.message);
    }
  }

  // Normal EOD reminder for items still pending: upcoming games + today-or-later shifts.
  if (!managerId) {
    console.warn('[scheduler] EOD reminder: no cast manager configured');
    return;
  }

  const unconfirmedShifts = repo.getUnconfirmedShifts(today);
  const unconfirmedGames  = upcoming;
  if (!unconfirmedShifts.length && !unconfirmedGames.length) return;

  const pendingItems = [];

  for (const s of unconfirmedShifts) {
    let guildId = null;
    let availableByRole = [];
    try {
      const ch  = await discord.fetchChannel(s.channel_id);
      guildId   = ch.guild.id;
      const msg = await discord.fetchMessage(ch, s.shift_message_id);
      const yes = msg.reactions.cache.find(r => r.emoji.name === '✅');
      if (yes) {
        const yesUsers = await discord.fetchReactionUsers(yes);
        availableByRole = [...yesUsers.values()]
          .map(u => members.getDisplayName(u.id, u.displayName ?? u.username))
          .sort();
      }
    } catch (err) {
      console.warn(`[scheduler] EOD: could not fetch shift ${s.id} info:`, err.message);
      if (!guildId) continue;
    }

    pendingItems.push({
      show:            s.show,
      date:            s.date,
      time:            s.time,
      character:       s.character ?? null,
      availableByRole,
      postLink: `https://discord.com/channels/${guildId}/${s.channel_id}/${s.shift_message_id}`,
    });
  }

  for (const g of unconfirmedGames) {
    let guildId = null;
    let availableByRole = [];
    try {
      const ch    = await discord.fetchChannel(g.channel_id);
      guildId     = ch.guild.id;
      const guild = ch.guild;
      const msg   = await discord.fetchMessage(ch, g.message_id);
      const yes   = msg.reactions.cache.find(r => r.emoji.name === '✅');
      const yesUsers = yes
        ? await discord.fetchReactionUsers(yes)
        : new Map();

      if (showCharacters(g.show) && yesUsers.size > 0) {
        availableByRole = {};
        for (const u of yesUsers.values()) {
          const roleStr = await getShowRole(guild, u.id, g.show);
          if (roleStr) {
            for (const part of roleStr.split('/')) {
              if (!availableByRole[part]) availableByRole[part] = [];
              availableByRole[part].push(members.getDisplayName(u.id, u.displayName ?? u.username));
            }
          }
        }
      } else {
        availableByRole = [...yesUsers.values()]
          .map(u => members.getDisplayName(u.id, u.displayName ?? u.username))
          .sort();
      }
    } catch (err) {
      console.warn(`[scheduler] EOD: could not fetch game ${g.id} info:`, err.message);
      if (!guildId) continue;
    }

    pendingItems.push({
      show:            g.show,
      date:            g.date,
      time:            g.time,
      character:       null,
      availableByRole,
      postLink: `https://discord.com/channels/${guildId}/${g.channel_id}/${g.message_id}`,
    });
  }

  if (!pendingItems.length) return;

  const dmText = buildEodDM(pendingItems);
  try {
    await discord.sendDM(managerId, dmText);
    console.log(`[scheduler] Sent EOD coverage reminder (${pendingItems.length} item(s)) to cast manager`);
  } catch (err) {
    console.error('[scheduler] Failed to send EOD coverage reminder:', err.message);
  }
}

// ─── Weekly maybe-nudge execute ───────────────────────────────────────────────

/**
 * Sunday job: DM anyone still marked "maybe" on an open (uncovered) coverage
 * shift or custom game, asking them to firm up to ✅/❌. One consolidated DM per
 * person. Covered/confirmed/filled/cancelled posts are already excluded (they
 * aren't returned by the open-post queries); past-dated posts and excluded
 * users are filtered by planMaybeNudges.
 */
async function runMaybeNudge(discord, repo) {
  const openShifts = repo.getOpenShifts();
  const openGames  = repo.getOpenGames();
  if (!openShifts.length && !openGames.length) return;

  const exclusionIds = db.getCoveragePingExclusions();
  const todayStr     = utils.todayCentral();

  const rawPosts = [
    ...openShifts.map(s => ({ show: s.show, date: s.date, time: s.time, channelId: s.channel_id, messageId: s.shift_message_id })),
    ...openGames.map(g  => ({ show: g.show, date: g.date, time: g.time, channelId: g.channel_id, messageId: g.message_id })),
  ];

  const posts = [];
  for (const p of rawPosts) {
    if (!p.messageId || !p.channelId) continue;
    try {
      const ch    = await discord.fetchChannel(p.channelId);
      const guild = ch.guild;
      const msg   = await discord.fetchMessage(ch, p.messageId);

      const reactions = [];
      for (const reaction of msg.reactions.cache.values()) {
        const users   = await discord.fetchReactionUsers(reaction);
        const userIds = [...users.values()].filter(u => !u.bot).map(u => u.id);
        reactions.push({ name: reaction.emoji.name, userIds });
      }

      const maybeUserIds = extractMaybeReactorIds(reactions, p.show);
      if (!maybeUserIds.length) continue;

      posts.push({
        show: p.show,
        date: p.date,
        time: p.time,
        link: `https://discord.com/channels/${guild.id}/${p.channelId}/${p.messageId}`,
        maybeUserIds,
      });
    } catch (err) {
      console.warn(`[maybe-nudge] Could not read reactions for message ${p.messageId}:`, err.message);
    }
  }

  const byUser = planMaybeNudges(posts, exclusionIds, todayStr);
  if (!byUser.size) {
    console.log('[maybe-nudge] No maybe responders to nudge');
    return;
  }

  let sent = 0;
  for (const [userId, items] of byUser) {
    try {
      await discord.sendDM(userId, buildMaybeNudgeDM(items));
      sent++;
    } catch (err) {
      console.warn(`[maybe-nudge] Could not DM ${userId}:`, err.message);
    }
  }
  console.log(`[maybe-nudge] Sent ${sent} maybe-nudge DM(s) for ${byUser.size} recipient(s)`);
}

module.exports = {
  runCoverageRolePings,
  runEodCoverageReminder,
  runMaybeNudge,
  fetchYesReactors,
  planNonResponderMentions,
  fetchGuildMembersWithRetry,
  planCoveragePingTargets,
};
