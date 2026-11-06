'use strict';

const chrono   = require('chrono-node');
const utils    = require('./utils');
const { showLabel, getRoleCoverage, showCharacters, showKeys } = require('./shows');
const members  = require('./members');

// ─── Pure functions ───────────────────────────────────────────────────────────

/**
 * Parse free-text shift input into structured shift objects.
 * Supports natural language dates and times via chrono-node.
 *
 * @param {string} text          User-entered text (may contain multiple shifts)
 * @param {Date}   [referenceDate]  Reference date for relative expressions (default: now)
 * @returns {Array<{ date: string, time: string|null }>}
 *   date: 'YYYY-MM-DD', time: 'HH:MM' 24h or null if no time specified
 */
function parseShiftInput(text, referenceDate = new Date()) {
  // Normalize '@' as a date/time separator (common shorthand: "5/1 @ 7pm")
  const normalized = text.replace(/\s*@\s*/g, ' at ');
  const results = chrono.parse(normalized, referenceDate, { forwardDate: true });

  return results
    .filter(r => r.start.isCertain('month') && r.start.isCertain('day'))
    .map(r => {
      const d   = r.start.date();
      const y   = d.getFullYear();
      const mo  = d.getMonth() + 1;
      const day = d.getDate();
      const date = `${y}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

      let time = null;
      if (r.start.isCertain('hour')) {
        let h   = d.getHours();
        const m = d.getMinutes();

        // Default ambiguous hours (1–11, no explicit AM/PM) to PM.
        // Most shows run in the evening, so "7" should mean 7:00 PM not 7:00 AM.
        const hasMeridiem = /am\b|pm\b/i.test(r.text);
        if (!hasMeridiem && h >= 1 && h <= 11) h += 12;

        time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      }

      return { date, time };
    });
}

// ─── Shift picker (pick-from-your-shifts) ─────────────────────────────────────
// Powers /coverage-request's "pick from your own upcoming shifts" flow. Pure:
// given a Bookeo schedule feed + a cast name, produce the selectable shift list.

const _SHIFT_VALUE_SEP = '|';
const _WEEKDAY_SHORT   = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const _MONTH_SHORT     = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                          'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Encode a picked shift into a select-option value: "YYYY-MM-DD|HH:MM". */
function encodeShiftValue(date, time) {
  return `${date}${_SHIFT_VALUE_SEP}${time}`;
}

/**
 * Decode a select-option value back into { date, time }.
 * Returns null if the value is malformed (stale component, tampered value).
 */
function decodeShiftValue(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split(_SHIFT_VALUE_SEP);
  if (parts.length !== 2) return null;
  const [date, time] = parts;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!/^\d{2}:\d{2}$/.test(time)) return null;
  return { date, time };
}

/**
 * Decode a multi-select's chosen values into an array of { date, time } shift
 * inputs, dropping any malformed/stale entries. Pure — this is the fan-out from a
 * multi-shift picker into the shared request-creation path, so N valid selected
 * values yield N shift inputs.
 *
 * @param {string[]} values  StringSelectMenu values (each "YYYY-MM-DD|HH:MM").
 * @returns {Array<{ date: string, time: string }>}
 */
function decodeShiftValues(values) {
  if (!Array.isArray(values)) return [];
  return values.map(decodeShiftValue).filter(Boolean);
}

/** Current Central date + time as { date: 'YYYY-MM-DD', time: 'HH:MM' } (24h). */
function _pickerCentralNowStamp(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: utils.CENTRAL_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = t => parts.find(p => p.type === t)?.value ?? '';
  let hour = get('hour');
  if (hour === '24') hour = '00'; // some ICU builds emit 24 for midnight
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${hour}:${get('minute')}` };
}

/** Human label for one pickable shift, e.g. "Sat, May 4 · 7:00 PM". */
function _pickerLabel(date, time) {
  const [y, mo, d] = date.split('-').map(Number);
  const dt  = new Date(Date.UTC(y, mo - 1, d)); // UTC → no tz drift on a bare date
  const wd  = _WEEKDAY_SHORT[dt.getUTCDay()];
  const mon = _MONTH_SHORT[mo - 1];
  return `${wd}, ${mon} ${d} · ${utils.formatTime(time)}`;
}

/**
 * Build the list of shifts a cast member can pick for coverage, from a Bookeo
 * schedule feed. Pure — no I/O.
 *
 * Includes blank (0-guest) shows, excludes shifts already in the past (Central),
 * de-dupes by date+time, and sorts soonest-first. Each entry carries a canonical
 * 'HH:MM' time (so downstream dup-check/storage match the modal path), a display
 * label, and an encoded select-menu value.
 *
 * @param {Array<{ date, time, show, cast: string[], guest_count }>} scheduleRows
 * @param {string} bookeoName        Requester's Bookeo cast name.
 * @param {object} [opts]
 * @param {Date}   [opts.now]        Reference "now" for the past cutoff (default: real now).
 * @param {string} [opts.show]       Optional show key to filter to.
 * @returns {Array<{ date, time, show, guestCount, label, description, value }>}
 */
function buildPickableShifts(scheduleRows, bookeoName, { now = new Date(), show = null } = {}) {
  if (!Array.isArray(scheduleRows) || !bookeoName) return [];
  const target   = bookeoName.trim().toLowerCase();
  const nowStamp = _pickerCentralNowStamp(now);
  const seen     = new Set();
  const out      = [];

  for (const row of scheduleRows) {
    if (!row || !Array.isArray(row.cast)) continue;
    if (show && row.show !== show) continue;
    if (!row.cast.some(c => typeof c === 'string' && c.trim().toLowerCase() === target)) continue;

    const date = String(row.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const time = utils.parseTime(String(row.time ?? ''));
    if (!time) continue;

    // Exclude shifts already in the past (both stamps are zero-padded → lexical compare works).
    if (date < nowStamp.date || (date === nowStamp.date && time < nowStamp.time)) continue;

    const key = `${date}${_SHIFT_VALUE_SEP}${time}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const guestCount = Number.isFinite(row.guest_count) ? row.guest_count : (Number(row.guest_count) || 0);
    out.push({
      date,
      time,
      show: row.show ?? show ?? null,
      guestCount,
      label: _pickerLabel(date, time),
      description: guestCount === 1 ? '1 guest booked' : `${guestCount} guests booked`,
      value: encodeShiftValue(date, time),
    });
  }

  out.sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date)));
  return out;
}

/**
 * Return true if any existing open shift matches the new shift's date and time.
 * Only considers shifts with status 'open' — covered/cancelled shifts don't block.
 *
 * @param {Array<{ date: string, time: string, status: string }>} existingShifts
 * @param {{ date: string, time: string }} newShift
 */
function isRequestDuplicate(existingShifts, newShift) {
  return existingShifts.some(
    s => s.status === 'open' && s.date === newShift.date && s.time === newShift.time
  );
}

/**
 * Group an array of shifts by date for display purposes.
 *
 * @param {Array<{ date: string }>} shifts
 * @returns {Object}  Keys are 'YYYY-MM-DD', values are arrays of shifts for that date
 */
function groupShiftsForDisplay(shifts) {
  const groups = {};
  for (const shift of shifts) {
    if (!groups[shift.date]) groups[shift.date] = [];
    groups[shift.date].push(shift);
  }
  return groups;
}

/**
 * Build the content string for the header post of a coverage request.
 * Paired with the first shift post when there's only one shift.
 *
 * @param {{ requester_name: string, show: string }} request
 * @param {Array} shifts
 */
function buildHeaderPost(request, shifts) {
  const { requester_name, show, character } = request;
  const shiftWord   = shifts.length === 1 ? 'shift' : 'shifts';
  const coverageFor = character ? `**${character}** coverage` : 'coverage';
  return [
    `**${showLabel(show)} — Coverage Request**`,
    `**${requester_name}** is looking for ${coverageFor} for ${shifts.length} ${shiftWord}.`,
    `React ✅ if available, ❌ if unavailable, or ❓ if unsure.`,
  ].join('\n');
}

/**
 * Build the static content string for an individual shift post.
 * The live tracker section (after \u200B) is managed by the RSVP handler.
 *
 * @param {{ show: string }} request
 * @param {{ date: string, time: string }} shift
 */
function buildShiftPost(request, shift) {
  const [y, mo, d] = shift.date.split('-').map(Number);
  const dateDisplay = utils.formatMeetingDate(new Date(y, mo - 1, d));
  const timeDisplay = utils.formatTime(shift.time);
  return `${dateDisplay} at ${timeDisplay}`;
}

/**
 * Build the confirmation message Chaney posts after switching a cast member in.
 *
 * @param {string} requesterName  Display name of the person giving up the shift
 * @param {string} takerName      Display name of the person taking the shift
 * @param {string} show           Show key (e.g. 'GGB')
 * @param {string} date           'YYYY-MM-DD'
 * @param {string} time           'HH:MM' 24h
 */
function buildConfirmationPost(requesterName, takerName, show, date, time) {
  const [y, mo, d] = date.split('-').map(Number);
  const dateDisplay = utils.formatMeetingDate(new Date(y, mo - 1, d));
  const timeDisplay = utils.formatTime(time);
  return `✅ Confirmed: I have switched **${takerName}** in for **${requesterName}** on ${dateDisplay} at ${timeDisplay}.`;
}

/**
 * Build the content for a cancelled game/shift post: a cancellation notice on top
 * of the preserved original post content. Shared by the manual cancel path
 * (`/cancel-custom-game`) and the auto-cancel path so the layout stays identical.
 *
 * @param {string} originalContent  The post's current content, kept intact below the notice
 * @param {string} notice           The cancellation marker line (e.g. '❌ **Cancelled**')
 * @returns {string}
 */
function buildCancelledGamePost(originalContent, notice) {
  return `${notice}\n\n${originalContent}`;
}

/**
 * Split unconfirmed games into those whose date has passed (strictly before today,
 * Central) and those still upcoming (today or later). Date strings are YYYY-MM-DD,
 * so a lexicographic compare is also a chronological one. Pure — no I/O.
 *
 * @param {Array<{ date: string }>} games
 * @param {string} today  Central date string (YYYY-MM-DD)
 * @returns {{ passed: Array, upcoming: Array }}
 */
function partitionPassedGames(games, today) {
  const passed   = [];
  const upcoming = [];
  for (const g of games) {
    if (g.date < today) passed.push(g);
    else                upcoming.push(g);
  }
  return { passed, upcoming };
}

/**
 * Build the updated header post content once all shifts in a request are resolved.
 *
 * @param {{ requester_name: string, show: string }} request
 * @param {string} [roleMention]  Optional Discord role mention string (e.g. '<@&123456>')
 */
function buildResolvedHeaderPost(request, roleMention = '') {
  const { requester_name } = request;
  const prefix = roleMention ? `${roleMention} ` : '';
  return `${prefix}**${requester_name}** was looking for shift coverage — All shifts in this request have been resolved. Thank you.`;
}

/**
 * Build the DM sent to the cast manager when a shift becomes fillable.
 *
 * @param {{ show, date, time, character, availableByRole, postLink }} opts
 *   availableByRole: flat string[] for single-role shows, or
 *                    object { roleName: string[] } for multi-role shows
 */
function buildFillableDM({ show, date, time, character, availableByRole, postLink }) {
  const [y, mo, d]  = date.split('-').map(Number);
  const dateDisplay = utils.formatMeetingDate(new Date(y, mo - 1, d));
  const timeDisplay = utils.formatTime(time);

  const lines = [`✅ **${showLabel(show)}** is ready to be filled!`];
  if (character) lines.push(`Character: ${character}`);
  lines.push(`${dateDisplay} at ${timeDisplay}`);

  if (Array.isArray(availableByRole)) {
    lines.push(`Available: ${availableByRole.join(', ')}`);
  } else {
    for (const [role, names] of Object.entries(availableByRole)) {
      lines.push(`${role}: ${names.join(', ')}`);
    }
  }

  lines.push(`→ ${postLink}`);
  return lines.join('\n');
}

/**
 * Build the consolidated 9pm EOD DM to the cast manager.
 *
 * @param {Array} pendingItems  Same shape as buildFillableDM input
 */
function buildEodDM(pendingItems) {
  if (!pendingItems.length) return '';

  const header = `📋 **Unconfirmed coverage requests as of 9pm:**`;
  const blocks = pendingItems.map(item => buildFillableDM(item));
  return [header, ...blocks].join('\n\n');
}

/**
 * Build the one-time DM to the cast manager listing custom games that were
 * auto-cancelled because their date passed without confirmation. Consolidates
 * several games into one message; each block names the show, its date/time, and a
 * jump link to the (now edited) post. Mirrors the buildFillableDM / buildEodDM
 * block style. Pure — no I/O.
 *
 * @param {Array<{ show: string, date: string, time: string|null, postLink: string|null }>} items
 * @returns {string}
 */
function buildPassedGameCancelDM(items) {
  const header = `⌛ **Auto-cancelled: custom game date passed without confirmation**`;
  const blocks = items.map(it => {
    const [y, mo, d]  = it.date.split('-').map(Number);
    const dateDisplay = utils.formatMeetingDate(new Date(y, mo - 1, d));
    const lines = [`**${showLabel(it.show)}**`];
    lines.push(it.time ? `${dateDisplay} at ${utils.formatTime(it.time)}` : dateDisplay);
    if (it.postLink) lines.push(`→ ${it.postLink}`);
    return lines.join('\n');
  });
  const footer = `Please repost if coverage is still needed.`;
  return [header, ...blocks, footer].join('\n\n');
}

/**
 * Build the "all responded, none available" DM sent to the coverage requester or cast manager.
 *
 * @param {string[]} exhaustedRoles  Display role names with no available cast (e.g. ['Mikey'] or ['Daphne','Houdini'])
 * @param {string}   show            Show key (e.g. 'GGB')
 * @param {string}   dateTimeStr     Formatted date/time string (e.g. 'Friday, May 30 at 7:00pm')
 * @param {string}   postLink        URL to the original coverage post
 * @param {'manager'|'requester'} recipient  Who is receiving this DM
 * @param {string[]} maybeNames      Display names of cast who responded with maybe (may be empty)
 * @param {string|null} requesterName  Display name of the person who submitted the request (manager DM only)
 * @returns {string}
 */
function buildAllRespondedDM(exhaustedRoles, show, dateTimeStr, postLink, recipient, maybeNames = [], requesterName = null) {
  const roleList = exhaustedRoles.length === 1
    ? `the **${exhaustedRoles[0]}** role`
    : exhaustedRoles.map(r => `**${r}**`).join(' and ') + ' roles';

  const lines = [
    `⚠️ **${showLabel(show)}** — ${dateTimeStr}`,
    '',
  ];

  if (recipient === 'manager') {
    lines.push(`All standard cast for ${roleList} have responded, but none are available.`);
    if (requesterName) lines.push(`Request submitted by **${requesterName}**.`);
  } else {
    lines.push(`All standard cast for ${roleList} have responded to your coverage request, but none are available.`);
  }

  if (maybeNames.length > 0) {
    lines.push('');
    lines.push(`At least one person has responded with possible availability — ${maybeNames.join(', ')}. Consider reaching out to them directly.`);
  }

  lines.push('');
  if (recipient === 'manager') {
    lines.push('Consider checking with available swings for coverage.');
  } else {
    lines.push('Consider reaching out to available swings. If you\'re unable to resolve this, please contact the cast manager.');
  }

  lines.push('');
  lines.push(`→ ${postLink}`);
  return lines.join('\n');
}

/**
 * Build the public confirmation message posted after Chaney confirms a shift.
 *
 * @param {{ type, show, date, time, takers, requester }} opts
 *   type:     'shift' | 'game'
 *   takers:   Array<{ userId: string, role: string|null }>
 *   requester: Discord user ID string, or null for custom games
 */
function buildConfirmationMessage({ type, show, date, time, takers, requester }) {
  const [y, mo, d]  = date.split('-').map(Number);
  const dateDisplay = utils.formatMeetingDate(new Date(y, mo - 1, d));
  const timeDisplay = utils.formatTime(time);

  if (type === 'shift') {
    const taker = takers[0];
    return `Confirmed <@${taker.userId}> for <@${requester}> on ${dateDisplay} at ${timeDisplay}.`;
  }

  // Custom game
  const isMultiRole = takers.some(t => t.role);
  if (isMultiRole) {
    const parts = takers.map(t => `<@${t.userId}> as ${t.role}`);
    const takerStr = parts.length === 1
      ? parts[0]
      : parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
    return `Confirmed ${takerStr} for **${showLabel(show)}** on ${dateDisplay} at ${timeDisplay}.`;
  }

  return `Confirmed <@${takers[0].userId}> for **${showLabel(show)}** custom game on ${dateDisplay} at ${timeDisplay}.`;
}

/**
 * Group open unfilled shift/game posts by channel and missing role.
 * Pure — no I/O. Caller is responsible for computing missingRoles per post.
 *
 * @param {Array<{ show, channel_id, shift_message_id, missingRoles: string[] }>} openShifts
 * @param {Array<{ show, channel_id, message_id, missingRoles: string[] }>}       openGames
 * @returns {Array<{ channelId: string, roleNames: string[], messageId: string }>}
 */
function planMissingRolePings(openShifts, openGames) {
  const results = [];

  for (const s of openShifts) {
    if (!s.missingRoles || s.missingRoles.length === 0) continue;
    results.push({ channelId: s.channel_id, roleNames: s.missingRoles, messageId: s.shift_message_id });
  }

  for (const g of openGames) {
    if (!g.missingRoles || g.missingRoles.length === 0) continue;
    results.push({ channelId: g.channel_id, roleNames: g.missingRoles, messageId: g.message_id });
  }

  return results;
}

/**
 * Decide what action to take when a single shift is cancelled.
 *
 * @param {{ id, shift_message_id, request_id }} shift  The shift being cancelled
 * @param {{ header_message_id, show, requester_name, character }} request
 * @param {Array} remainingOpenShifts  Open shifts in this request excluding the one being cancelled
 * @returns {{ action: 'delete-all'|'edit-header'|'delete-shift', headerContent?: string }}
 */
function planShiftCancel(shift, request, remainingOpenShifts) {
  if (remainingOpenShifts.length === 0) {
    return { action: 'delete-all' };
  }

  const isHeader = shift.shift_message_id === request.header_message_id;
  if (isHeader) {
    return {
      action: 'edit-header',
      headerContent: buildHeaderPost(request, remainingOpenShifts),
    };
  }

  return { action: 'delete-shift' };
}

/**
 * Assess coverage for a shift or game post given its ✅ reactors.
 * Pure aside from guild role lookups for multi-role shows.
 *
 * @param {import('discord.js').Guild|null} guild   Required for multi-role shows; null is safe for single-role
 * @param {Map<string,object>}              yesUsers Non-bot users who reacted ✅ (userId → User)
 * @param {string}                          showKey
 * @param {string|null}                     [character]  If set, forces single-role path (any ✅ = fillable)
 * @returns {Promise<{ isFilled: boolean, missingRoles: string[], availableByRole: string[]|Object, showType: 'single'|'multi' }>}
 */
async function analyzeCoverage(guild, yesUsers, showKey, character = null) {
  const sortedNames = users =>
    [...users].map(u => members.getDisplayName(u.id, u.displayName ?? u.username)).sort();

  // Shift mode or single-role show: any ✅ reactor = fillable
  const characters = showCharacters(showKey);
  if (character !== null || !characters) {
    return {
      isFilled:        yesUsers.size > 0,
      missingRoles:    [],
      availableByRole: sortedNames(yesUsers.values()),
      showType:        'single',
    };
  }

  // Multi-role show: delegate to getRoleCoverage for role membership checks
  const { isFilled, cast, missingRoles } = await getRoleCoverage(guild, yesUsers, showKey);

  const availableByRole = {};
  for (const { userId, role } of cast) {
    for (const part of (role ?? '').split('/').filter(Boolean)) {
      if (!availableByRole[part]) availableByRole[part] = [];
      const u = yesUsers.get(userId);
      availableByRole[part].push(members.getDisplayName(userId, u?.displayName ?? u?.username));
    }
  }

  return { isFilled, missingRoles, availableByRole, showType: 'multi' };
}

// ─── /list-outstanding-requests ───────────────────────────────────────────────

/**
 * Build the ephemeral embeds listing outstanding coverage shifts and custom games,
 * grouped one embed per show, rows interleaved and sorted soonest-first.
 *
 * Pure: takes already-fetched rows, returns plain embed objects (no Discord/DB calls).
 * Returns [] when there is nothing outstanding (caller shows the empty-state line).
 *
 * @param {Array} shifts   rows from repo.getOutstandingShifts
 * @param {Array} games    rows from repo.getOutstandingGames
 * @param {string} guildId Discord guild id, for jump links
 * @param {string} [showFilter] optional single show key (unused for grouping; reserved)
 * @returns {Array<{ title: string, description: string }>}
 */
function buildOutstandingEmbeds(shifts = [], games = [], guildId, showFilter = null) {
  const buckets = new Map(); // show key → [{ date, time, line }]
  const push = (show, date, time, line) => {
    if (!buckets.has(show)) buckets.set(show, []);
    buckets.get(show).push({ date, time, line });
  };

  for (const s of shifts) push(s.show, s.date, s.time || '', _outstandingShiftRow(s, guildId));
  for (const g of games)  push(g.show, g.date, g.time || '', _outstandingGameRow(g, guildId));

  const embeds = [];
  for (const show of showKeys()) {
    const items = buckets.get(show);
    if (!items || !items.length) continue;
    items.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    embeds.push({ title: showLabel(show), description: _clampLines(items.map(i => i.line)) });
  }
  return embeds;
}

/** The ephemeral line shown when nothing is outstanding; names the show when filtered. */
function buildOutstandingEmptyState(showLabel = null) {
  return showLabel
    ? `✅ No outstanding requests for ${showLabel}.`
    : '✅ No outstanding requests.';
}

const _EMBED_DESC_LIMIT = 4096;

/** Join rows into an embed description, clamping with an "…and N more" line if over the limit. */
function _clampLines(lines, limit = _EMBED_DESC_LIMIT) {
  const full = lines.join('\n');
  if (full.length <= limit) return full;
  const kept = [];
  let len = 0;
  for (let i = 0; i < lines.length; i++) {
    const moreLine = `…and ${lines.length - i} more`;
    const sep = kept.length ? 1 : 0;
    if (len + sep + lines[i].length + 1 + moreLine.length > limit) {
      kept.push(moreLine);
      return kept.join('\n');
    }
    len += sep + lines[i].length;
    kept.push(lines[i]);
  }
  return kept.join('\n');
}

const _DISCORD_BASE = 'https://discord.com/channels';

function _jumpLink(guildId, channelId, messageId) {
  if (!channelId || !messageId) return null;
  return `${_DISCORD_BASE}/${guildId}/${channelId}/${messageId}`;
}

function _outstandingDate(date) {
  const [y, mo, d] = date.split('-').map(Number);
  return utils.formatMeetingDate(new Date(y, mo - 1, d));
}

function _outstandingShiftRow(row, guildId) {
  const emoji  = row.fillable_notified ? '🟡' : '🔴';
  const status = row.fillable_notified ? 'ready to fill — awaiting confirmation' : 'needs coverage';
  const parts  = [`${emoji} \`Shift #${row.id}\``, _outstandingDate(row.date), utils.formatTime(row.time)];
  if (row.character) parts.push(`*${row.character}*`);
  parts.push(status);
  if (row.requester_name) parts.push(`req **${row.requester_name}**`);
  const link = _jumpLink(guildId, row.channel_id, row.shift_message_id || row.header_message_id);
  if (link) parts.push(`[post](${link})`);
  return parts.join(' · ');
}

function _outstandingGameRow(row, guildId) {
  const emoji  = row.filled_at ? '🟡' : '🔴';
  const status = row.filled_at ? 'filled — awaiting confirmation' : 'unfilled';
  const parts  = [`${emoji} \`Game #${row.id}\``, _outstandingDate(row.date)];
  if (row.time) parts.push(utils.formatTime(row.time));
  parts.push(status);
  if (row.requester_id) parts.push(`req <@${row.requester_id}>`);
  const link = _jumpLink(guildId, row.channel_id, row.message_id);
  if (link) parts.push(`[post](${link})`);
  return parts.join(' · ');
}

module.exports = {
  buildOutstandingEmbeds,
  buildOutstandingEmptyState,
  analyzeCoverage,
  buildPickableShifts,
  encodeShiftValue,
  decodeShiftValue,
  decodeShiftValues,
  parseShiftInput,
  isRequestDuplicate,
  groupShiftsForDisplay,
  buildHeaderPost,
  buildShiftPost,
  buildConfirmationPost,
  buildResolvedHeaderPost,
  buildCancelledGamePost,
  partitionPassedGames,
  buildPassedGameCancelDM,
  buildFillableDM,
  buildEodDM,
  buildAllRespondedDM,
  buildConfirmationMessage,
  planMissingRolePings,
  planShiftCancel,
};
