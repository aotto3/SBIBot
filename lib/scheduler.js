const cron     = require('node-cron');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const db       = require('./db');
const repo     = require('./coverage-repository');
const utils    = require('./utils');
const bookeo   = require('./bookeo');
const { showLabel, showAutoRole, getDiscordRoleName } = require('./shows');
const { analyzeCoverage } = require('./coverage');
const checkin = require('./checkin');
const { CENTRAL_TZ } = require('./utils');
const cfg = require('./config');
const members = require('./members');
const { makeDiscordAdapter } = require('./adapters/discord');
const { makeBookeoAdapter }  = require('./adapters/bookeo');
const {
  runCoverageRolePings,
  runEodCoverageReminder,
  runMaybeNudge,
  fetchYesReactors,
  planNonResponderMentions,
  fetchGuildMembersWithRetry,
} = require('./coverage-jobs');
const { runJob, notifyJobOutcome } = require('./job-notifier');
const jobRuns = require('./job-runs');

/**
 * Run a registry job with both instrumentation layers: recordJobRun records the
 * run (start/finish/duration/status) keyed on the logical job name, and runJob
 * notifies on failure. Composed so a failing job is recorded AND notified once.
 */
function runTrackedJob(registry, key, notify) {
  const { label, run } = registry[key];
  return runJob(label, () => jobRuns.recordJobRun(key, run), notify);
}

// ─── Cron slots ─────────────────────────────────────────────────────────────
// Named cron expressions, defined once. The wiring in start() and the JOB_META
// map below both reference these so no cron string is written twice (and
// /bot-status's schedule view can't drift from what actually fires).
const CRON = {
  MIDNIGHT_0005:    '5 0 * * *',   // 12:05am daily — check-in re-seed
  DAILY_8AM:        '0 8 * * *',   // 8:00am daily
  SUNDAY_8AM:       '0 8 * * 0',   // 8:00am Sundays — maybe-nudge
  WEEKLY_MON_848AM: '48 8 * * 1',  // 8:48am Mondays — weekly shift DMs
  DAILY_848AM:      '48 8 * * *',  // 8:48am daily — daily shift DMs + late-booking
  DAILY_9PM:        '0 21 * * *',  // 9:00pm daily — EOD coverage reminder
};

/**
 * Logical scheduled jobs → human label + the cron slot(s) each fires on.
 * Single source of truth for job names/labels (used by buildJobRegistry, the
 * failure notifier, and /rerun-job) and their schedule (used by /bot-status).
 * `crons` lists every slot a job runs in — check-in seeding fires at midnight
 * and again at 8am, so its next-fire is the sooner of the two.
 */
const JOB_META = {
  'meeting-reminders':     { label: 'Meeting reminders',     crons: [CRON.DAILY_8AM] },
  'coverage-pings':        { label: 'Coverage role pings',   crons: [CRON.DAILY_8AM] },
  'custom-game-reminders': { label: 'Custom-game reminders', crons: [CRON.DAILY_8AM] },
  'eod-reminder':          { label: 'EOD coverage reminder', crons: [CRON.DAILY_9PM] },
  'maybe-nudge':           { label: 'Weekly maybe-nudge',    crons: [CRON.SUNDAY_8AM] },
  'shift-dms':             { label: 'Daily shift DMs',       crons: [CRON.DAILY_848AM] },
  'latebooking':           { label: 'Late-booking seed',     crons: [CRON.DAILY_848AM] },
  'checkin-seed':          { label: 'Check-in seeding',      crons: [CRON.MIDNIGHT_0005, CRON.DAILY_8AM] },
};

/**
 * Registry of scheduled jobs: key → { label, run }. Single source of truth shared
 * by the cron wiring (below), the failure notifier (job names), and /rerun-job.
 * `run` closes over the injected deps so callers just invoke it.
 */
function buildJobRegistry({ discord, repo, bkAdapter, client, notify = null }) {
  const L = key => JOB_META[key].label;
  return {
    'meeting-reminders':     { label: L('meeting-reminders'),     run: () => runMeetingReminderCheck(discord) },
    'coverage-pings':        { label: L('coverage-pings'),        run: () => runCoverageRolePings(discord, repo) },
    'custom-game-reminders': { label: L('custom-game-reminders'), run: () => runCustomGameReminders(discord) },
    'eod-reminder':          { label: L('eod-reminder'),          run: () => runEodCoverageReminder(discord, repo) },
    'maybe-nudge':           { label: L('maybe-nudge'),           run: () => runMaybeNudge(discord, repo) },
    'shift-dms':             { label: L('shift-dms'),             run: () => runShiftDMs(discord, bkAdapter, 'daily') },
    'latebooking':           { label: L('latebooking'),           run: () => runLatebookingSeed(discord, bkAdapter, notify) },
    'checkin-seed':          { label: L('checkin-seed'),          run: () => checkin.seedWithRetry(client, utils.todayCentral(), 1) },
  };
}

/**
 * Next fire time (epoch ms) for a simple cron expression, in Central time.
 * Supports the subset our schedule uses: a fixed minute and hour, `*` for
 * day-of-month and month, and either `*` or a single numeric day-of-week
 * (0 = Sunday). Pure — inject `now` for deterministic tests.
 *
 * @param {string} cronExpr  e.g. "0 8 * * *" or "0 8 * * 0"
 * @param {number|Date} [now]
 * @returns {number|null}  epoch ms of the next fire, or null if unparseable
 */
function nextCronFire(cronExpr, now = new Date()) {
  const nowMs  = now instanceof Date ? now.getTime() : now;
  const fields = String(cronExpr).trim().split(/\s+/);
  if (fields.length < 5) return null;

  const minute = Number(fields[0]);
  const hour   = Number(fields[1]);
  const dow    = fields[4] === '*' ? null : Number(fields[4]);
  if (!Number.isInteger(minute) || !Number.isInteger(hour)) return null;

  // Central calendar date of `now`, then walk forward day by day.
  const central = new Intl.DateTimeFormat('en-CA', {
    timeZone: CENTRAL_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(nowMs));
  const [y, mo, d] = central.split('-').map(Number);

  for (let offset = 0; offset <= 8; offset++) {
    const cand = new Date(Date.UTC(y, mo - 1, d + offset)); // pure date arithmetic
    if (dow !== null && cand.getUTCDay() !== dow) continue;
    const dateStr = `${cand.getUTCFullYear()}-`
      + `${String(cand.getUTCMonth() + 1).padStart(2, '0')}-`
      + `${String(cand.getUTCDate()).padStart(2, '0')}`;
    const fireMs = checkin.centralTimeToUnix(dateStr, hour, minute) * 1000;
    if (fireMs > nowMs) return fireMs;
  }
  return null;
}

/**
 * The schedule view for /bot-status: each logical job with its next fire time.
 * Reads JOB_META (the single schedule source) so it can't drift from the wiring.
 *
 * @param {number|Date} [now]
 * @returns {Array<{ key: string, label: string, nextRun: number|null }>}
 */
function buildJobScheduleView(now = new Date()) {
  return Object.entries(JOB_META).map(([key, meta]) => {
    const times = meta.crons.map(c => nextCronFire(c, now)).filter(t => t != null);
    return { key, label: meta.label, nextRun: times.length ? Math.min(...times) : null };
  });
}

function start(client) {
  const discord   = makeDiscordAdapter(client);
  const bkAdapter = makeBookeoAdapter();
  // Notify the ops contact (DM) + error channel whenever a job throws or drops items.
  const notify = (outcome) => notifyJobOutcome(discord, outcome, {
    opsContactId:   cfg.getOpsContactId(),
    errorChannelId: cfg.getErrorChannelId(),
  });

  const registry  = buildJobRegistry({ discord, repo, bkAdapter, client, notify });

  // ── Midnight check-in seeding — every day at 12:05am ─────────────────────
  // Seeds check-in records for the new day before the shift DM cron runs.
  // Without this, records are only seeded at bot startup — so a continuously
  // running bot would never seed records for days after the initial deploy.
  cron.schedule(CRON.MIDNIGHT_0005, async () => {
    console.log(`[checkin] Midnight re-seeding for ${utils.todayCentral()}`);
    await runTrackedJob(registry, 'checkin-seed', notify);
  }, { timezone: CENTRAL_TZ });

  // ── Daily 8am checks ───────────────────────────────────────────────────────
  // • Meeting reminders (7d and 24h windows)
  // • Unfilled custom game reminders (>48h old, not yet filled)
  cron.schedule(CRON.DAILY_8AM, async () => {
    console.log('[scheduler] Running daily checks');
    await runTrackedJob(registry, 'meeting-reminders',     notify);
    await runTrackedJob(registry, 'custom-game-reminders', notify);
    await runTrackedJob(registry, 'coverage-pings',        notify);
  }, { timezone: CENTRAL_TZ });

  // ── 9pm EOD coverage reminder ─────────────────────────────────────────────
  cron.schedule(CRON.DAILY_9PM, async () => {
    await runTrackedJob(registry, 'eod-reminder', notify);
  }, { timezone: CENTRAL_TZ });

  // ── Weekly maybe-nudge — every Sunday at 8am ──────────────────────────────
  // DMs anyone still marked "maybe" on an open, uncovered coverage shift/game.
  cron.schedule(CRON.SUNDAY_8AM, async () => {
    console.log('[scheduler] Running weekly maybe-nudge job');
    await runTrackedJob(registry, 'maybe-nudge', notify);
  }, { timezone: CENTRAL_TZ });

  // ── Backup check-in seeding — every day at 8am ───────────────────────────
  // Safety net: if the midnight seeding failed or the bot restarted after shows
  // started, this ensures check-in records exist for all of today's shows
  // (including 9am shows) before the shift DM window opens at ~8:48am.
  cron.schedule(CRON.DAILY_8AM, async () => {
    console.log(`[checkin] 8am backup re-seeding for ${utils.todayCentral()}`);
    await runTrackedJob(registry, 'checkin-seed', notify);
  }, { timezone: CENTRAL_TZ });

  // ── Weekly shift DMs — every Monday at 8:48am ────────────────────────────
  // Runs before 9am show starts so Bookeo still returns cast member info.
  cron.schedule(CRON.WEEKLY_MON_848AM, async () => {
    if (!cfg.isWeeklyShiftsEnabled()) return;
    console.log('[scheduler] Running weekly shift DM job');
    // Same logical job as the daily shift DMs (different window) — record under 'shift-dms'.
    await runJob('Weekly shift DMs', () => jobRuns.recordJobRun('shift-dms', () => runShiftDMs(discord, bkAdapter, 'weekly')), notify);
  }, { timezone: CENTRAL_TZ });

  // ── Daily 24hr shift DMs — every day at 8:48am ───────────────────────────
  // Runs before 9am show starts so Bookeo still returns cast member info.
  // After DMs, seeds the late-booking baseline for today's blank shows.
  cron.schedule(CRON.DAILY_848AM, async () => {
    if (!cfg.isDailyShiftsEnabled()) return;
    console.log('[scheduler] Running daily 24hr shift DM job');
    await runTrackedJob(registry, 'shift-dms',   notify);
    await runTrackedJob(registry, 'latebooking', notify);
  }, { timezone: CENTRAL_TZ });

  // ── Startup recovery: reschedule any pending late-booking checks ──────────
  // If the bot restarts after 8:48am, today's DB rows still exist.
  // Reschedule their timers (or fire immediately if the check time has passed).
  const todayLatebooking = db.getUnnotifiedLatebookingRows(utils.todayCentral());
  if (todayLatebooking.length) {
    console.log(`[latebooking] Startup recovery: ${todayLatebooking.length} unnotified row(s) — rescheduling`);
    for (const row of todayLatebooking) {
      _scheduleLatebookingCheck(discord, bkAdapter, row, notify);
    }
  }

  console.log(`[scheduler] Jobs registered (tz: ${CENTRAL_TZ})`);
}

// ─── Pure plan functions ──────────────────────────────────────────────────────

/**
 * Return one-time meetings whose date is strictly before today.
 * Pure — no I/O.
 *
 * @param {object[]} meetings  Active meeting rows from DB
 * @param {Date}     today     The reference date
 * @returns {object[]}  Subset of meetings to hard-delete
 */
function planExpiredMeetings(meetings, today) {
  return meetings.filter(m => {
    if (m.recurrence_type) return false;
    const [y, mo, d] = m.date.split('-').map(Number);
    return new Date(y, mo - 1, d) < today;
  });
}

/**
 * Decide which meetings need a reminder posted today.
 * Pure — no I/O. Inject `today` so tests are deterministic.
 *
 * Monthly recurring meetings (`monthly_weekday`) use a catch-up window: a
 * reminder fires when its occurrence is within range (≤7 days for '7d', ≤1 day
 * for '24h') AND that reminder type hasn't already been recorded for the
 * occurrence. This self-heals a missed 8am run (redeploy/crash) instead of
 * permanently skipping the month, and covers a first occurrence that is already
 * <7 days away when the meeting is scheduled. Weekly and one-time meetings keep
 * the original exact-day behavior.
 *
 * @param {object[]} meetings  Active meeting rows from DB
 * @param {Date}     today     The reference date (use todayCentral()-derived Date in prod)
 * @param {(meetingId: number, instanceDate: string, window: '7d'|'24h') => boolean} [hasSent]
 *        Predicate reporting whether a reminder was already recorded for an occurrence.
 *        Defaults to "nothing sent" so the pure function is easy to test.
 * @returns {Array<{ meeting: object, dateStr: string, window: '7d'|'24h' }>}
 */
function planMeetingReminders(meetings, today, hasSent = () => false) {
  const result = [];

  for (const meeting of meetings) {
    if (meeting.recurrence_type === 'monthly_weekday') {
      const occ = utils.nextOccurrence(meeting, today);
      if (!occ) continue;
      const occStr    = utils.toDateString(occ);
      const daysUntil = Math.round((occ.getTime() - today.getTime()) / 86400000);

      if (meeting.reminder_7d && daysUntil <= 7 && !hasSent(meeting.id, occStr, '7d')) {
        result.push({ meeting, dateStr: occStr, window: '7d' });
      }
      if (meeting.reminder_24h && daysUntil <= 1 && !hasSent(meeting.id, occStr, '24h')) {
        result.push({ meeting, dateStr: occStr, window: '24h' });
      }
      continue;
    }

    // Weekly + one-time: exact-day behavior (unchanged).
    if (meeting.reminder_7d) {
      const in7   = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
      const next7 = utils.nextOccurrence(meeting, in7);
      if (next7 && utils.toDateString(next7) === utils.toDateString(in7)) {
        result.push({ meeting, dateStr: utils.toDateString(in7), window: '7d' });
      }
    }

    if (meeting.reminder_24h) {
      const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
      const next24   = utils.nextOccurrence(meeting, tomorrow);
      if (next24 && utils.toDateString(next24) === utils.toDateString(tomorrow)) {
        result.push({ meeting, dateStr: utils.toDateString(tomorrow), window: '24h' });
      }
    }
  }

  return result;
}

/**
 * Decide which cast members need shift DMs and what to send.
 * Pure — no I/O. Bookeo fetch and DB writes stay in the execute step.
 *
 * @param {object[]} shifts       Raw shifts (already fetched and window-filtered)
 * @param {Map}      memberLinks  bookeoName → { discord_id } (pre-fetched from DB)
 * @param {'weekly'|'daily'} mode
 * @returns {Array<{ discord_id: string, castName: string, dmText: string }>}
 */
function planShiftDMs(shifts, memberLinks, mode) {
  const label   = mode === 'weekly' ? 'this week' : 'today or tomorrow';
  const grouped = bookeo.groupByCastMember(shifts);
  const result  = [];

  for (const [castName, castShifts] of Object.entries(grouped)) {
    const link = memberLinks.get(castName);
    if (!link) continue;
    result.push({
      discord_id: link.discordId,
      castName,
      dmText: bookeo.buildShiftDM(castName, castShifts, label),
    });
  }

  return result;
}


/**
 * Enrich unfilled custom game rows for the reminder execute step.
 * Pure — no I/O. Receives games already cutoff-filtered by the caller.
 * Role coverage check (requires Discord reaction fetches) stays in the execute step.
 *
 * @param {object[]} games  Unfilled custom game rows (already 48h-cutoff-filtered)
 * @returns {Array<{ game: object, dateTimeStr: string }>}
 */
function planCustomGameReminders(games) {
  return games.map(game => ({
    game,
    dateTimeStr: utils.formatShiftDateTime(game.date, game.time),
  }));
}

// ─── Meeting reminder execute ─────────────────────────────────────────────────

async function runMeetingReminderCheck(discord) {
  const meetings = db.getActiveMeetings();
  // Use todayCentral()-derived Date — avoids UTC/Central date-boundary bug on Railway
  const todayStr = utils.todayCentral();
  const [y, mo, d] = todayStr.split('-').map(Number);
  const today = new Date(y, mo - 1, d);

  const expired = planExpiredMeetings(meetings, today);
  for (const meeting of expired) {
    db.deleteMeeting(meeting.id);
    console.log(`[meetings] Auto-deleted expired one-time meeting ${meeting.id} "${meeting.title}"`);
  }

  const active  = meetings.filter(m => !expired.some(e => e.id === m.id));
  const planned = planMeetingReminders(active, today,
    (meetingId, instanceDate, window) => db.hasReminderBeenSent(meetingId, instanceDate, window));
  for (const { meeting, dateStr, window } of planned) {
    await discord.postMeetingReminder(meeting, dateStr, window);
  }
}

// ─── Shift DM execute ─────────────────────────────────────────────────────────

async function runShiftDMs(discord, bookeoAdapter, mode) {
  // mode: 'weekly' (next 7 days) | 'daily' (next 24 hours)
  const startedAt = new Intl.DateTimeFormat('en-US', {
    timeZone: CENTRAL_TZ, hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true,
  }).format(new Date());
  console.log(`[scheduler] runShiftDMs (${mode}) started at ${startedAt} CT`);

  const todayStr = utils.todayCentral();
  const [y, mo, d] = todayStr.split('-').map(Number);
  const from = todayStr;

  const end = mode === 'weekly'
    ? new Date(y, mo - 1, d + 7)
    : new Date(y, mo - 1, d + 1);
  const to = utils.toDateString(end);

  let shifts;
  try {
    shifts = await bookeoAdapter.getSchedule(from, to);
  } catch (err) {
    console.error('[scheduler] Failed to fetch Bookeo schedule:', err.message);
    return { planned: 0, sent: 0, failed: [] };
  }

  // Defensively filter to only shifts within the requested window: the range is
  // scoped upstream via start/end, but bookeo-asst is a third-party dependency,
  // so we don't rely on it blindly.
  const allDates = [...new Set(shifts.map(s => s.date))].sort();
  console.log(`[scheduler] shift DM window: ${from} → ${to}, API returned dates: ${allDates.join(', ')}`);
  shifts = shifts.filter(s => s.date >= from && s.date <= to);
  console.log(`[scheduler] after filter: ${shifts.length} shift(s) in range`);

  if (!shifts.length) {
    console.log(`[scheduler] No shifts in window ${from} → ${to}`);
    return { planned: 0, sent: 0, failed: [] };
  }

  // Pre-fetch all member links once for the pure plan step
  const memberLinks = new Map(members.getAllLinkedMembers().map(m => [m.bookeoName, m]));

  const planned = planShiftDMs(shifts, memberLinks, mode);
  let sent = 0, skipped = shifts.length - planned.length;
  const failed = [];

  for (const { discord_id, castName, dmText } of planned) {
    // In daily mode, attach check-in buttons for any pending check-in records today
    let dmPayload = dmText;
    if (mode === 'daily') {
      const { pending } = checkin.queryCheckins(discord_id, todayStr);
      if (pending.length) {
        const showNames = pending.map(r => r.show).join(', ');
        console.log(`[scheduler] ${castName} — attaching check-in button(s) for: ${showNames}`);
        const rows = pending.map(rec => {
          const btn = new ButtonBuilder()
            .setCustomId(`checkin:${rec.show}:${rec.shift_date}`)
            .setLabel(`Check in: ${showLabel(rec.show)}`)
            .setStyle(ButtonStyle.Success);
          return new ActionRowBuilder().addComponents(btn);
        });
        dmPayload = { content: dmText, components: rows };
      } else {
        console.log(`[scheduler] ${castName} — no pending check-in records, sending DM without button`);
      }
    }

    try {
      await discord.sendDM(discord_id, dmPayload);
      sent++;
      console.log(`[scheduler] Sent ${mode} shift DM to ${castName} (${discord_id})`);
    } catch (err) {
      console.error(`[scheduler] Failed to DM ${castName} (${discord_id}):`, err.message);
      skipped++;
      failed.push({ id: discord_id, type: 'shift-dm', reason: err.message });
    }
  }

  console.log(`[scheduler] Shift DM run complete — sent: ${sent}, no link: ${skipped}`);
  return { planned: planned.length, sent, failed };
}

// ─── Custom game 48h reminder execute ────────────────────────────────────────

async function runCustomGameReminders(discord) {
  const cutoff      = Math.floor(Date.now() / 1000) - (48 * 3600);
  const unfilled    = db.getUnfilledCustomGames(cutoff);
  if (!unfilled.length) return { planned: 0, sent: 0, failed: [] };

  const planned     = planCustomGameReminders(unfilled);
  if (!planned.length) return { planned: 0, sent: 0, failed: [] };
  console.log(`[scheduler] Found ${planned.length} unfilled custom game(s) past 48h`);

  const exclusionIds = db.getCoveragePingExclusions();

  // Hydrate each guild's roles + members once per run — the member roster fetch is a
  // rate-limited gateway opcode-8 request, so fetching per game floods the limit.
  const hydratedGuilds = new Set();
  let   sent   = 0;
  const failed = [];

  for (const { game, dateTimeStr } of planned) {
    try {
      const channel = await discord.fetchChannel(game.channel_id);
      const guild   = channel.guild;

      let pingStr = '@here';

      if (game.message_id) {
        try {
          if (!hydratedGuilds.has(guild.id)) {
            await discord.fetchGuildRoles(guild);
            await fetchGuildMembersWithRetry(discord, guild);
            hydratedGuilds.add(guild.id);
          }

          const msg = await discord.fetchMessage(channel, game.message_id);

          // Collect all non-bot reactors (any emoji)
          const reactorIds = new Set();
          for (const reaction of msg.reactions.cache.values()) {
            const users = await discord.fetchReactionUsers(reaction);
            users.forEach(u => reactorIds.add(u.id));
          }

          // Determine which roles still need coverage
          let roleNamesToTarget = [];
          const yesUsers = await fetchYesReactors(discord, msg);
          const { isFilled, missingRoles } = await analyzeCoverage(guild, yesUsers, game.show);
          if (!isFilled) {
            if (missingRoles.length > 0) {
              roleNamesToTarget = missingRoles;
            } else {
              const autoRole = showAutoRole(game.show);
              if (autoRole) roleNamesToTarget = [autoRole];
            }
          }

          const mentions = [];
          for (const displayName of roleNamesToTarget) {
            const discordRoleName = getDiscordRoleName(game.show, displayName);
            const discordRole     = guild.roles.cache.find(r => r.name === discordRoleName);

            if (!discordRole) {
              mentions.push(`@${discordRoleName}`);
              continue;
            }

            const memberIds     = [...discordRole.members.keys()];
            const nonResponders = planNonResponderMentions(memberIds, reactorIds, exclusionIds);

            if (nonResponders.length > 0) {
              mentions.push(...nonResponders.map(id => `<@${id}>`));
            } else {
              mentions.push(`<@&${discordRole.id}>`);
            }
          }

          if (mentions.length > 0) pingStr = mentions.join(' ');
        } catch (err) {
          console.warn(`[scheduler] Could not check fill status for game ${game.id}, falling back to @here:`, err.message);
        }
      }

      const link = game.message_id
        ? `https://discord.com/channels/${guild.id}/${game.channel_id}/${game.message_id}`
        : null;
      const respondLine = link
        ? `Respond if you have not yet: ${link}`
        : `Respond if you have not yet.`;
      const content = `<@${game.requester_id}>, ${pingStr} Heads up - we are still looking for coverage for **${showLabel(game.show)}** for ${dateTimeStr}. ${respondLine}`;
      await discord.sendMessage(channel, content);
      db.markCustomGameReminderSent(game.id);
      console.log(`[scheduler] Sent 48h reminder for custom game ${game.id}`);
      sent++;
    } catch (err) {
      console.error(`[scheduler] Failed to send 48h reminder for custom game ${game.id}:`, err.message);
      failed.push({ id: game.id, type: 'custom-game', reason: err.message });
    }
  }

  return { planned: planned.length, sent, failed };
}

// ─── Late-booking execute layer ───────────────────────────────────────────────

/** Guard against double-scheduling the same row across restarts / re-seeds. */
const _scheduledLatebookingChecks = new Set();

/**
 * Called at 8:48am after runShiftDMs.
 * Fetches today's Bookeo schedule, seeds blank-show rows in DB, then schedules
 * a 110-min check timer for each row.
 */
async function runLatebookingSeed(discord, bookeoAdapter, notify = null) {
  const today = utils.todayCentral();
  let shifts;
  try {
    shifts = await bookeoAdapter.getSchedule(today, today);
  } catch (err) {
    console.error('[latebooking] Failed to fetch Bookeo schedule for baseline:', err.message);
    return;
  }
  // Defensively filter to today only (bookeo-asst is a third-party dependency).
  const todayShifts = shifts.filter(s => s.date === today);

  const checks = planLatebookingChecks(todayShifts);
  db.seedLatebookingBaseline(checks.map(c => ({ date: c.date, show: c.show, time: c.time, cast: c.cast })));

  const rows = db.getUnnotifiedLatebookingRows(today);
  if (!rows.length) {
    console.log('[latebooking] No blank shows today — no checks scheduled');
    return;
  }
  console.log(`[latebooking] ${rows.length} blank show(s) seeded — scheduling 110-min checks`);
  for (const row of rows) {
    _scheduleLatebookingCheck(discord, bookeoAdapter, row, notify);
  }
}

/**
 * Schedule a single 110-min check timer for one baseline row.
 * If the check time has already passed, fires immediately (restart recovery path).
 */
function _scheduleLatebookingCheck(discord, bookeoAdapter, row, notify = null) {
  if (_scheduledLatebookingChecks.has(row.id)) return;
  _scheduledLatebookingChecks.add(row.id);

  const checkTimeUnix = checkin.shiftCallTimeUnix(row.date, row.time, -110);
  const delayMs = checkTimeUnix * 1000 - Date.now();

  if (delayMs > 0) {
    const fireAt = new Intl.DateTimeFormat('en-US', {
      timeZone: CENTRAL_TZ, hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(checkTimeUnix * 1000));
    console.log(`[latebooking] Check scheduled for ${row.show} @ ${row.time} (${row.date}) — fires at ${fireAt} CT`);
    setTimeout(() => runLatebookingCheck(discord, bookeoAdapter, row.date, notify), delayMs);
  } else {
    const minsLate = Math.round(-delayMs / 60000);
    console.log(`[latebooking] Check for ${row.show} @ ${row.time} (${row.date}) is ${minsLate}m past due — firing now`);
    runLatebookingCheck(discord, bookeoAdapter, row.date, notify);
  }
}

/**
 * Re-fetch today's Bookeo data and sweep all unnotified baseline rows.
 * Called when any 110-min timer fires — intentionally sweeps ALL unnotified rows,
 * not just the one that triggered it, so a 9pm booking caught at a 5pm check
 * gets DM'd immediately rather than waiting for the 9pm timer.
 *
 * @param {string} date  YYYY-MM-DD (today)
 */
async function runLatebookingCheck(discord, bookeoAdapter, date, notify = null) {
  const unnotified = db.getUnnotifiedLatebookingRows(date);
  if (!unnotified.length) {
    console.log(`[latebooking] Check fired for ${date} — all rows already notified, nothing to do`);
    return { planned: 0, sent: 0, failed: [] };
  }

  let currentShifts;
  try {
    currentShifts = await bookeoAdapter.getSchedule(date, date);
  } catch (err) {
    console.error('[latebooking] Failed to fetch fresh Bookeo data during check:', err.message);
    return { planned: 0, sent: 0, failed: [] };
  }
  currentShifts = currentShifts.filter(s => s.date === date);

  const newlyBooked = findNewlyBooked(unnotified, currentShifts);
  if (!newlyBooked.length) {
    console.log(`[latebooking] Check for ${date} — no new bookings detected`);
    return { planned: 0, sent: 0, failed: [] };
  }
  console.log(`[latebooking] ${newlyBooked.length} newly-booked show(s) on ${date} — sending DMs`);

  let   planned = 0;
  let   sent    = 0;
  const failed  = [];

  for (const row of newlyBooked) {
    const current    = currentShifts.find(s => s.date === row.date && s.show === row.show && s.time === row.time);
    const guestCount = current?.guest_count ?? 0;

    for (const bookeoName of row.cast) {
      const member = db.getMemberByBookeoName(bookeoName);
      if (!member) {
        console.warn(`[latebooking] No Discord link for "${bookeoName}" — skipping DM`);
        continue;
      }
      const firstName = db.getMemberFirstName(member.discord_id, bookeoName);
      const dmText    = buildLatebookingAlertDM(firstName, row.show, row.date, row.time, guestCount);
      planned++;
      try {
        await discord.sendDM(member.discord_id, dmText);
        console.log(`[latebooking] DM sent to ${bookeoName} for ${row.show} @ ${row.time}`);
        sent++;
      } catch (err) {
        console.error(`[latebooking] Failed to DM ${bookeoName}:`, err.message);
        failed.push({ id: bookeoName, type: 'latebooking-dm', reason: err.message });
      }
    }
    db.markLatebookingNotified(row.id);
  }

  if (failed.length && notify) {
    try {
      await notify({ label: 'Late-booking alerts', planned, sent, failed });
    } catch (err) {
      console.error('[latebooking] Failed to send partial-failure notice:', err.message);
    }
  }

  return { planned, sent, failed };
}

/**
 * Build the last-minute booking alert DM.
 * Intentionally distinct in tone from the normal morning shift reminder.
 *
 * @param {string} firstName
 * @param {string} show        Show key (e.g. 'GGB')
 * @param {string} date        'YYYY-MM-DD'
 * @param {string} time        'H:MM AM/PM' (Bookeo format)
 * @param {number} guestCount
 * @returns {string}
 */
function buildLatebookingAlertDM(firstName, show, date, time, guestCount) {
  const [y, mo, d] = date.split('-').map(Number);
  const dateDisplay = utils.formatMeetingDate(new Date(y, mo - 1, d));
  const guestWord   = guestCount === 1 ? 'guest' : 'guests';
  return [
    `⚡ **Last-minute booking — ${showLabel(show)}**`,
    '',
    `${firstName}, a **${showLabel(show)}** show just booked for today:`,
    `${dateDisplay} at ${time} (${guestCount} ${guestWord})`,
    '',
    'Reply here if you have any issues!',
  ].join('\n');
}

// ─── Late-booking pure helpers ────────────────────────────────────────────────

/**
 * From today's Bookeo shift list, return the blank shows (guest_count === 0)
 * along with a `checkTime` Date set to 110 minutes before show start.
 *
 * @param {Array<{ date, time, show, cast, guest_count }>} todayShifts
 * @returns {Array<{ show, date, time, cast, checkTime: Date }>}
 */
function planLatebookingChecks(todayShifts) {
  return todayShifts
    .filter(s => s.guest_count === 0)
    .map(s => {
      const checkTimeUnix = checkin.shiftCallTimeUnix(s.date, s.time, -110);
      return {
        show:      s.show,
        date:      s.date,
        time:      s.time,
        cast:      s.cast,
        checkTime: new Date(checkTimeUnix * 1000),
      };
    });
}

/**
 * Diff unnotified baseline rows against the fresh Bookeo response.
 * Returns baseline entries whose matching current shift now has guest_count > 0.
 * Matching is by date + show + time.
 *
 * @param {Array<{ date, show, time, cast }>} baselineShows  Unnotified DB rows
 * @param {Array<{ date, time, show, guest_count }>}          currentShifts  Fresh Bookeo data
 * @returns {Array}  Subset of baselineShows that are now booked
 */
function findNewlyBooked(baselineShows, currentShifts) {
  const currentByKey = new Map(
    currentShifts.map(s => [`${s.date}|${s.show}|${s.time}`, s])
  );
  return baselineShows.filter(b => {
    const current = currentByKey.get(`${b.date}|${b.show}|${b.time}`);
    return current && current.guest_count > 0;
  });
}

module.exports = {
  start,
  buildJobRegistry,
  JOB_META,
  CRON,
  nextCronFire,
  buildJobScheduleView,
  runMeetingReminderCheck,
  runShiftDMs,
  runCustomGameReminders,
  runCoverageRolePings,
  runEodCoverageReminder,
  // Pure plan functions — exported for testing
  planExpiredMeetings,
  planMeetingReminders,
  planShiftDMs,
  planCustomGameReminders,
  planNonResponderMentions,
  planLatebookingChecks,
  findNewlyBooked,
  runLatebookingSeed,
  runLatebookingCheck,
  buildLatebookingAlertDM,
};
