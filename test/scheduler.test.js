/**
 * Tests for lib/scheduler.js — pure plan functions.
 * Run with: node --test test/scheduler.test.js
 *
 * Uses Node's built-in node:test and node:assert (no external deps needed).
 * All tests are synchronous — no mocks, no Discord/Bookeo calls.
 */

'use strict';

const test   = require('node:test');
const assert = require('node:assert/strict');

process.env.DB_PATH = ':memory:';

const { planExpiredMeetings, planMeetingReminders, planShiftDMs, planCustomGameReminders, planNonResponderMentions, planLatebookingChecks, findNewlyBooked, nextCronFire, buildJobScheduleView, JOB_META } = require('../lib/scheduler');
const checkin = require('../lib/checkin');

// ─── planMeetingReminders ─────────────────────────────────────────────────────

// Helpers for building minimal meeting rows
function weeklyMeeting(day, opts = {}) {
  return {
    id: 1, recurrence_type: 'weekly', recurrence_day: day,
    reminder_7d: 1, reminder_24h: 1, ...opts,
  };
}
function monthlyMeeting(day, week, opts = {}) {
  return {
    id: 2, recurrence_type: 'monthly_weekday',
    recurrence_day: day, recurrence_week: week,
    reminder_7d: 1, reminder_24h: 1, ...opts,
  };
}
function oneTimeMeeting(dateStr, opts = {}) {
  return {
    id: 3, recurrence_type: null, date: dateStr,
    reminder_7d: 1, reminder_24h: 1, ...opts,
  };
}

test('planMeetingReminders — weekly Tuesday: today is Monday April 13 → fires 7d on April 20', () => {
  // today = Mon Apr 13 2026 → in7 = Mon Apr 20 → next Tuesday is Apr 21 ≠ Apr 20 → no 7d
  // Actually let's pick today = Monday April 12 so in7 = April 19 (Sunday) — nope
  // To get 7d to fire: today must be such that today+7 falls on the meeting day
  // Tuesday is day index 2. today+7 must also be Tuesday.
  // today = Tue April 11 → in7 = Tue April 18 → nextOccurrence(meeting, April 18) = April 18 → match!
  const today   = new Date(2026, 3, 11); // Sat April 11, 2026 — actually let's verify: April 11 is a Saturday
  // April 1 = Wednesday. April 6 = Monday. April 11 = Saturday. So today+7 = April 18 = Saturday, not Tuesday.
  // Need today to be a Tuesday too. April 7 = Tuesday. in7 = April 14 = Tuesday.
  const tuesday = new Date(2026, 3, 7); // Tue April 7 2026
  const meeting = weeklyMeeting('tuesday');
  const result  = planMeetingReminders([meeting], tuesday);
  const item7d  = result.find(r => r.window === '7d');
  assert.ok(item7d, '7d reminder should fire');
  assert.equal(item7d.dateStr, '2026-04-14');
});

test('planMeetingReminders — weekly Tuesday: today is Wednesday → 7d misses', () => {
  const wednesday = new Date(2026, 3, 8); // Wed April 8
  const meeting   = weeklyMeeting('tuesday');
  const result    = planMeetingReminders([meeting], wednesday);
  assert.equal(result.filter(r => r.window === '7d').length, 0);
});

test('planMeetingReminders — 24h window fires when today+1 matches meeting day', () => {
  const monday  = new Date(2026, 3, 6); // Mon April 6 → tomorrow = Tue April 7
  const meeting = weeklyMeeting('tuesday');
  const result  = planMeetingReminders([meeting], monday);
  const item24h = result.find(r => r.window === '24h');
  assert.ok(item24h, '24h reminder should fire');
  assert.equal(item24h.dateStr, '2026-04-07');
});

test('planMeetingReminders — reminder_7d=0 suppresses 7d even when in window', () => {
  const tuesday = new Date(2026, 3, 7);
  const meeting = weeklyMeeting('tuesday', { reminder_7d: 0 });
  const result  = planMeetingReminders([meeting], tuesday);
  assert.equal(result.filter(r => r.window === '7d').length, 0);
});

test('planMeetingReminders — reminder_24h=0 suppresses 24h', () => {
  const monday  = new Date(2026, 3, 6);
  const meeting = weeklyMeeting('tuesday', { reminder_24h: 0 });
  const result  = planMeetingReminders([meeting], monday);
  assert.equal(result.filter(r => r.window === '24h').length, 0);
});

test('planMeetingReminders — one-time meeting in 7d window', () => {
  const today   = new Date(2026, 3, 7); // April 7 → in7 = April 14
  const meeting = oneTimeMeeting('2026-04-14');
  const result  = planMeetingReminders([meeting], today);
  assert.equal(result.length, 1);
  assert.equal(result[0].window, '7d');
  assert.equal(result[0].dateStr, '2026-04-14');
});

test('planMeetingReminders — one-time meeting in 24h window', () => {
  const today   = new Date(2026, 3, 13); // April 13 → tomorrow = April 14
  const meeting = oneTimeMeeting('2026-04-14');
  const result  = planMeetingReminders([meeting], today);
  assert.equal(result.length, 1);
  assert.equal(result[0].window, '24h');
});

test('planMeetingReminders — one-time meeting in both windows returns two entries', () => {
  // today+1 and today+7 both match (impossible for one-time, but multiple entries possible)
  // Use two separate meetings to verify multiple results
  const today = new Date(2026, 3, 7);
  const m1    = oneTimeMeeting('2026-04-14'); // in 7d
  const m2    = oneTimeMeeting('2026-04-08'); // tomorrow
  const result = planMeetingReminders([m1, m2], today);
  assert.equal(result.length, 2);
});

test('planMeetingReminders — monthly_weekday: first Tuesday of month', () => {
  // First Tuesday of May 2026 = May 5.
  // For 7d window to fire, today must be April 28 (April 28 + 7 = May 5).
  const today   = new Date(2026, 3, 28); // Tue April 28
  const meeting = monthlyMeeting('tuesday', 'first');
  const result  = planMeetingReminders([meeting], today);
  const item7d  = result.find(r => r.window === '7d');
  assert.ok(item7d, '7d reminder should fire for first Tuesday of May');
  assert.equal(item7d.dateStr, '2026-05-05');
});

test('planMeetingReminders — monthly_weekday: last weekday of month, month boundary', () => {
  // Last Tuesday of April 2026 = April 28.
  // For 24h window: today = April 27, tomorrow = April 28.
  const today   = new Date(2026, 3, 27); // Mon April 27
  const meeting = monthlyMeeting('tuesday', 'last');
  const result  = planMeetingReminders([meeting], today);
  const item24h = result.find(r => r.window === '24h');
  assert.ok(item24h, '24h reminder should fire for last Tuesday of April');
  assert.equal(item24h.dateStr, '2026-04-28');
});


// ─── planMeetingReminders — catch-up window (monthly recurring only) ──────────

// A hasSent predicate backed by a Set of "id|date|window" keys.
function sentSet(...keys) {
  const s = new Set(keys);
  return (id, date, window) => s.has(`${id}|${date}|${window}`);
}

test('planMeetingReminders — monthly catch-up: 7d self-heals when occurrence is 5 days out and unsent', () => {
  // First Tuesday of May 2026 = May 5. today = April 30 → 5 days out (the exact April 28 mark was missed).
  // Old exact-day logic would NOT fire here; catch-up must.
  const today   = new Date(2026, 3, 30); // Thu April 30
  const meeting = monthlyMeeting('tuesday', 'first');
  const result  = planMeetingReminders([meeting], today);
  const item7d  = result.find(r => r.window === '7d');
  assert.ok(item7d, '7d should self-heal and fire within the window');
  assert.equal(item7d.dateStr, '2026-05-05');
});

test('planMeetingReminders — monthly catch-up: 7d does NOT re-fire once already sent', () => {
  const today   = new Date(2026, 3, 30);
  const meeting = monthlyMeeting('tuesday', 'first'); // id 2
  const already = sentSet('2|2026-05-05|7d');
  const result  = planMeetingReminders([meeting], today, already);
  assert.equal(result.filter(r => r.window === '7d').length, 0, 'already-sent 7d must not double-post');
});

test('planMeetingReminders — monthly catch-up: 24h fires on the occurrence day when unsent', () => {
  // Occurrence May 5; today = May 5 (0 days) — 24h never fired earlier (e.g. restart). Should catch up.
  const today   = new Date(2026, 4, 5); // Tue May 5
  const meeting = monthlyMeeting('tuesday', 'first');
  const result  = planMeetingReminders([meeting], today);
  const item24h = result.find(r => r.window === '24h');
  assert.ok(item24h, '24h should catch up on the day-of when unsent');
  assert.equal(item24h.dateStr, '2026-05-05');
});

test('planMeetingReminders — monthly catch-up: 24h suppressed once sent', () => {
  const today   = new Date(2026, 4, 5);
  const meeting = monthlyMeeting('tuesday', 'first');
  const already = sentSet('2|2026-05-05|24h');
  const result  = planMeetingReminders([meeting], today, already);
  assert.equal(result.filter(r => r.window === '24h').length, 0);
});

test('planMeetingReminders — monthly: a first occurrence already <7 days away still gets its 7d post', () => {
  // Meeting scheduled ~3 days before its occurrence. Occurrence May 5; today = May 2 (3 days out).
  const today   = new Date(2026, 4, 2); // Sat May 2
  const meeting = monthlyMeeting('tuesday', 'first');
  const result  = planMeetingReminders([meeting], today);
  assert.ok(result.find(r => r.window === '7d'), 'a soon first occurrence still gets the 7d RSVP post');
});

test('planMeetingReminders — monthly: nothing fires when occurrence is more than 7 days out', () => {
  // today = April 20 → next first-Tuesday is May 5 = 15 days out → outside the window.
  const today   = new Date(2026, 3, 20);
  const meeting = monthlyMeeting('tuesday', 'first');
  const result  = planMeetingReminders([meeting], today);
  assert.equal(result.length, 0, 'no reminder more than 7 days ahead of the occurrence');
});

test('planMeetingReminders — weekly is unchanged: no catch-up firing off the exact day', () => {
  // Weekly Tuesday, today = Thursday April 9 (5 days before next Tuesday). Old exact-day: today+7 = Thu ≠ Tue → no 7d.
  const today   = new Date(2026, 3, 9); // Thu April 9 2026
  const meeting = weeklyMeeting('tuesday');
  const result  = planMeetingReminders([meeting], today);
  assert.equal(result.filter(r => r.window === '7d').length, 0, 'weekly must not gain catch-up behavior');
});


// ─── planExpiredMeetings ──────────────────────────────────────────────────────

test('planExpiredMeetings — returns one-time meeting whose date is before today', () => {
  const today   = new Date(2026, 3, 14); // April 14
  const expired = oneTimeMeeting('2026-04-13');
  const result  = planExpiredMeetings([expired], today);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, expired.id);
});

test('planExpiredMeetings — one-time meeting on today is not expired', () => {
  const today   = new Date(2026, 3, 14);
  const current = oneTimeMeeting('2026-04-14');
  const result  = planExpiredMeetings([current], today);
  assert.equal(result.length, 0);
});

test('planExpiredMeetings — future one-time meeting is not expired', () => {
  const today   = new Date(2026, 3, 14);
  const future  = oneTimeMeeting('2026-04-20');
  const result  = planExpiredMeetings([future], today);
  assert.equal(result.length, 0);
});

test('planExpiredMeetings — recurring meetings are never expired', () => {
  const today   = new Date(2026, 3, 14);
  const weekly  = weeklyMeeting('monday');
  const monthly = monthlyMeeting('monday', 'first');
  const result  = planExpiredMeetings([weekly, monthly], today);
  assert.equal(result.length, 0);
});

test('planExpiredMeetings — mixed list returns only past one-time meetings', () => {
  const today   = new Date(2026, 3, 14);
  const past    = oneTimeMeeting('2026-04-10');
  const current = oneTimeMeeting('2026-04-14');
  const future  = oneTimeMeeting('2026-04-20');
  const weekly  = weeklyMeeting('monday');
  const result  = planExpiredMeetings([past, current, future, weekly], today);
  assert.equal(result.length, 1);
  assert.equal(result[0].date, '2026-04-10');
});

// ─── planShiftDMs ─────────────────────────────────────────────────────────────

const SAMPLE_SHIFTS = [
  { date: '2026-04-14', time: '7:00 PM', show: 'GGB',  cast: ['Alice Smith'],       guest_count: 10 },
  { date: '2026-04-14', time: '9:00 PM', show: 'GGB',  cast: ['Alice Smith'],       guest_count: 8  },
  { date: '2026-04-15', time: '7:00 PM', show: 'MFB',  cast: ['Bob Jones', 'Carol Brown'], guest_count: 6 },
];

test('planShiftDMs — returns descriptor for each linked cast member', () => {
  const memberLinks = new Map([
    ['Alice Smith', { discordId: 'U001' }],
    ['Bob Jones',   { discordId: 'U002' }],
    ['Carol Brown', { discordId: 'U003' }],
  ]);
  const result = planShiftDMs(SAMPLE_SHIFTS, memberLinks, 'weekly');
  // Alice gets one entry (both GGB shifts grouped), Bob and Carol each get one
  assert.equal(result.length, 3);
  const alice = result.find(r => r.discord_id === 'U001');
  assert.ok(alice);
  assert.equal(alice.castName, 'Alice Smith');
  assert.ok(alice.dmText.includes('Alice'));
});

test('planShiftDMs — cast member without Discord link is skipped', () => {
  const memberLinks = new Map([
    ['Alice Smith', { discordId: 'U001' }],
    // Bob and Carol not linked
  ]);
  const result = planShiftDMs(SAMPLE_SHIFTS, memberLinks, 'weekly');
  assert.equal(result.length, 1);
  assert.equal(result[0].discord_id, 'U001');
});


test('planShiftDMs — daily label appears in dmText', () => {
  const memberLinks = new Map([['Alice Smith', { discordId: 'U001' }]]);
  const [result]    = planShiftDMs(SAMPLE_SHIFTS, memberLinks, 'daily');
  assert.ok(result.dmText.includes('today or tomorrow'), 'daily DM should say "today or tomorrow"');
});

test('planShiftDMs — weekly label appears in dmText', () => {
  const memberLinks = new Map([['Alice Smith', { discordId: 'U001' }]]);
  const [result]    = planShiftDMs(SAMPLE_SHIFTS, memberLinks, 'weekly');
  assert.ok(result.dmText.includes('this week'), 'weekly DM should say "this week"');
});

// ─── planCustomGameReminders ──────────────────────────────────────────────────

const now = Math.floor(Date.now() / 1000);

const SAMPLE_GAMES = [
  { id: 1, show: 'GGB',  date: '2026-05-01', time: '7:00 PM', requester_id: 'U001', channel_id: 'C001', message_id: 'M001', created_at: now - 50 * 3600 },
  { id: 2, show: 'MFB',  date: '2026-05-02', time: null,       requester_id: 'U002', channel_id: 'C002', message_id: 'M002', created_at: now - 100 * 3600 },
];

test('planCustomGameReminders — returns descriptor for each game', () => {
  const result = planCustomGameReminders(SAMPLE_GAMES);
  assert.equal(result.length, 2);
});


test('planCustomGameReminders — dateTimeStr formats date+time', () => {
  const result       = planCustomGameReminders(SAMPLE_GAMES);
  const withTime     = result.find(r => r.game.id === 1);
  const withoutTime  = result.find(r => r.game.id === 2);
  assert.ok(withTime.dateTimeStr.includes(' at '), 'should include time when present');
  assert.ok(!withoutTime.dateTimeStr.includes(' at '), 'should omit time when null');
});

// ─── planNonResponderMentions ─────────────────────────────────────────────────

test('planNonResponderMentions — unreacted non-excluded members are returned', () => {
  const result = planNonResponderMentions(['U1', 'U2', 'U3'], [], []);
  assert.deepEqual(result, ['U1', 'U2', 'U3']);
});

test('planNonResponderMentions — all reacted returns empty array (role-ping fallback)', () => {
  const result = planNonResponderMentions(['U1', 'U2'], ['U1', 'U2'], []);
  assert.deepEqual(result, []);
});

test('planNonResponderMentions — partial responders: only silent members returned', () => {
  const result = planNonResponderMentions(['U1', 'U2', 'U3'], ['U2'], []);
  assert.deepEqual(result, ['U1', 'U3']);
});

test('planNonResponderMentions — excluded members are not mentioned even if silent', () => {
  const result = planNonResponderMentions(['U1', 'U2', 'U3'], [], ['U1']);
  assert.deepEqual(result, ['U2', 'U3']);
});

test('planNonResponderMentions — all excluded returns empty array (role-ping fallback)', () => {
  const result = planNonResponderMentions(['U1', 'U2'], [], ['U1', 'U2']);
  assert.deepEqual(result, []);
});


test('planNonResponderMentions — coverage requester excluded even when silent (no reaction)', () => {
  // The requester's ID is passed as an exclusion; they should not appear in results
  // even though they haven't reacted, so other cast are still pinged correctly.
  const result = planNonResponderMentions(['U-REQUESTER', 'U-OTHER'], [], ['U-REQUESTER']);
  assert.deepEqual(result, ['U-OTHER']);
});


// ─── planLatebookingChecks ────────────────────────────────────────────────────

test('planLatebookingChecks — returns only shifts with guest_count === 0', () => {
  const shifts = [
    { date: '2026-06-01', time: '7:00 PM', show: 'GGB', cast: ['Alice Smith'], guest_count: 0 },
    { date: '2026-06-01', time: '9:00 PM', show: 'GGB', cast: ['Bob Jones'],   guest_count: 5 },
  ];
  const result = planLatebookingChecks(shifts);
  assert.equal(result.length, 1);
  assert.equal(result[0].time, '7:00 PM');
});

test('planLatebookingChecks — returns empty when all shifts have guests', () => {
  const shifts = [
    { date: '2026-06-01', time: '7:00 PM', show: 'GGB', cast: ['Alice Smith'], guest_count: 3 },
  ];
  assert.deepEqual(planLatebookingChecks(shifts), []);
});


test('planLatebookingChecks — checkTime is exactly 110 minutes before show start', () => {
  const shifts = [
    { date: '2026-06-01', time: '7:00 PM', show: 'GGB', cast: ['Alice Smith'], guest_count: 0 },
  ];
  const result       = planLatebookingChecks(shifts);
  const showUnix     = checkin.shiftCallTimeUnix('2026-06-01', '7:00 PM', 0);
  const checkUnix    = result[0].checkTime.getTime() / 1000;
  assert.equal(showUnix - checkUnix, 110 * 60, 'checkTime should be 110 minutes before show start');
});

test('planLatebookingChecks — result includes show, date, time, cast fields', () => {
  const shifts = [
    { date: '2026-06-01', time: '7:00 PM', show: 'GGB', cast: ['Alice Smith', 'Bob Jones'], guest_count: 0 },
  ];
  const [result] = planLatebookingChecks(shifts);
  assert.equal(result.show, 'GGB');
  assert.equal(result.date, '2026-06-01');
  assert.equal(result.time, '7:00 PM');
  assert.deepEqual(result.cast, ['Alice Smith', 'Bob Jones']);
});

test('planLatebookingChecks — multiple blank shifts all returned', () => {
  const shifts = [
    { date: '2026-06-01', time: '7:00 PM', show: 'GGB', cast: ['Alice'], guest_count: 0 },
    { date: '2026-06-01', time: '9:00 PM', show: 'GGB', cast: ['Bob'],   guest_count: 0 },
  ];
  assert.equal(planLatebookingChecks(shifts).length, 2);
});

// ─── findNewlyBooked ──────────────────────────────────────────────────────────

test('findNewlyBooked — returns baseline show that now has guests', () => {
  const baseline = [{ date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'] }];
  const current  = [{ date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'], guest_count: 3 }];
  const result   = findNewlyBooked(baseline, current);
  assert.equal(result.length, 1);
  assert.equal(result[0].time, '7:00 PM');
});

test('findNewlyBooked — returns empty when shows are still blank', () => {
  const baseline = [{ date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'] }];
  const current  = [{ date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'], guest_count: 0 }];
  assert.deepEqual(findNewlyBooked(baseline, current), []);
});


test('findNewlyBooked — handles multiple newly-booked shows', () => {
  const baseline = [
    { date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'] },
    { date: '2026-06-01', show: 'GGB', time: '9:00 PM', cast: ['Bob']   },
  ];
  const current = [
    { date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'], guest_count: 2 },
    { date: '2026-06-01', show: 'GGB', time: '9:00 PM', cast: ['Bob'],   guest_count: 4 },
  ];
  assert.equal(findNewlyBooked(baseline, current).length, 2);
});

test('findNewlyBooked — ignores current shifts not in baseline', () => {
  const baseline = [{ date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'] }];
  const current  = [
    { date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'], guest_count: 0 },
    { date: '2026-06-01', show: 'MFB', time: '8:00 PM', cast: ['Bob'],   guest_count: 5 }, // not in baseline
  ];
  assert.deepEqual(findNewlyBooked(baseline, current), []);
});

test('findNewlyBooked — returns only newly-booked, not still-blank', () => {
  const baseline = [
    { date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'] },
    { date: '2026-06-01', show: 'GGB', time: '9:00 PM', cast: ['Bob']   },
  ];
  const current = [
    { date: '2026-06-01', show: 'GGB', time: '7:00 PM', cast: ['Alice'], guest_count: 3 },
    { date: '2026-06-01', show: 'GGB', time: '9:00 PM', cast: ['Bob'],   guest_count: 0 },
  ];
  const result = findNewlyBooked(baseline, current);
  assert.equal(result.length, 1);
  assert.equal(result[0].time, '7:00 PM');
});

// ─── nextCronFire / buildJobScheduleView (schedule view for /bot-status) ──────

// Fixed reference: Friday, May 1 2026, 12:00 noon Central (CDT, UTC-5).
const _CRON_NOW = new Date('2026-05-01T12:00:00-05:00');

function _centralParts(ms) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = t => p.find(x => x.type === t).value;
  return { weekday: get('weekday'), hour: get('hour') === '24' ? '00' : get('hour'), minute: get('minute') };
}
function _centralDate(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

test('nextCronFire — daily 8am after noon rolls to tomorrow at 8:00 Central', () => {
  const fire = nextCronFire('0 8 * * *', _CRON_NOW);
  assert.ok(fire > _CRON_NOW.getTime(), 'must be in the future');
  assert.equal(_centralDate(fire), '2026-05-02', 'rolls to tomorrow (8am already passed today)');
  assert.deepEqual(_centralParts(fire), { weekday: 'Sat', hour: '08', minute: '00' });
});

test('nextCronFire — daily 9pm is still today when now is noon', () => {
  const fire = nextCronFire('0 21 * * *', _CRON_NOW);
  assert.equal(_centralDate(fire), '2026-05-01', 'still today');
  assert.deepEqual(_centralParts(fire), { weekday: 'Fri', hour: '21', minute: '00' });
});

test('nextCronFire — weekly Sunday 8am lands on the next Sunday', () => {
  const fire = nextCronFire('0 8 * * 0', _CRON_NOW);
  const parts = _centralParts(fire);
  assert.equal(parts.weekday, 'Sun');
  assert.equal(parts.hour, '08');
  assert.equal(parts.minute, '00');
});

test('nextCronFire — midnight 12:05am handled (hour 0)', () => {
  const fire = nextCronFire('5 0 * * *', _CRON_NOW);
  assert.equal(_centralDate(fire), '2026-05-02');
  assert.deepEqual(_centralParts(fire), { weekday: 'Sat', hour: '00', minute: '05' });
});

test('nextCronFire — unparseable expression returns null', () => {
  assert.equal(nextCronFire('not a cron', _CRON_NOW), null);
  assert.equal(nextCronFire('', _CRON_NOW), null);
});

test('buildJobScheduleView — one entry per JOB_META job, each with a future nextRun', () => {
  const view = buildJobScheduleView(_CRON_NOW);
  assert.equal(view.length, Object.keys(JOB_META).length);
  for (const row of view) {
    assert.ok(row.key && row.label, 'has key + label');
    assert.ok(typeof row.nextRun === 'number' && row.nextRun > _CRON_NOW.getTime(), `${row.key} nextRun is future`);
  }
});

test('buildJobScheduleView — multi-slot job (check-in seed) reports the sooner slot', () => {
  const view = buildJobScheduleView(_CRON_NOW);
  const seed = view.find(r => r.key === 'checkin-seed');
  // midnight 12:05am (May 2) is sooner than the 8am backup slot (May 2)
  assert.deepEqual(_centralParts(seed.nextRun), { weekday: 'Sat', hour: '00', minute: '05' });
});
