/**
 * Tests for lib/coverage.js — pure plan functions.
 * Run with: node --test test/coverage.test.js
 *
 * Uses Node's built-in node:test and node:assert (no external deps needed).
 * All tests are synchronous — no Discord/DB calls.
 */

'use strict';

const test   = require('node:test');
const assert = require('node:assert/strict');

const {
  parseShiftInput,
  isRequestDuplicate,
  groupShiftsForDisplay,
  buildHeaderPost,
  buildShiftPost,
  buildConfirmationPost,
  buildResolvedHeaderPost,
  buildFillableDM,
  buildEodDM,
  buildAllRespondedDM,
  buildConfirmationMessage,
  planMissingRolePings,
  planShiftCancel,
  analyzeCoverage,
  buildPickableShifts,
  encodeShiftValue,
  decodeShiftValue,
  decodeShiftValues,
  buildCancelledGamePost,
  partitionPassedGames,
  buildPassedGameCancelDM,
} = require('../lib/coverage');

// ─── parseShiftInput ──────────────────────────────────────────────────────────

// Use a fixed reference date so tests don't depend on current date
const REF = new Date(2026, 0, 1); // Jan 1 2026

test('parseShiftInput — single shift with full date and time', () => {
  const result = parseShiftInput('January 15, 2026 at 7:00pm', REF);
  assert.equal(result.length, 1);
  assert.equal(result[0].date, '2026-01-15');
  assert.equal(result[0].time, '19:00');
});

test('parseShiftInput — multiple shifts separated by newlines', () => {
  const text = 'Jan 15 2026 at 5:30pm\nJan 15 2026 at 7pm\nJan 16 2026 at 5:30pm';
  const result = parseShiftInput(text, REF);
  assert.equal(result.length, 3);
  assert.equal(result[0].date, '2026-01-15');
  assert.equal(result[0].time, '17:30');
  assert.equal(result[1].date, '2026-01-15');
  assert.equal(result[1].time, '19:00');
  assert.equal(result[2].date, '2026-01-16');
  assert.equal(result[2].time, '17:30');
});

test('parseShiftInput — slash date format with @ separator', () => {
  const result = parseShiftInput('1/15/2026 @ 7pm', REF);
  assert.equal(result.length, 1);
  assert.equal(result[0].date, '2026-01-15');
  assert.equal(result[0].time, '19:00');
});

test('parseShiftInput — no valid dates returns empty array', () => {
  const result = parseShiftInput('hello world no dates here', REF);
  assert.deepEqual(result, []);
});

test('parseShiftInput — ambiguous hour defaults to PM', () => {
  // "7" with no AM/PM should become 19:00, not 07:00
  const result = parseShiftInput('January 15, 2026 at 7', REF);
  assert.equal(result.length, 1);
  assert.equal(result[0].time, '19:00');
});

test('parseShiftInput — ambiguous 5:30 defaults to PM', () => {
  const result = parseShiftInput('January 15, 2026 at 5:30', REF);
  assert.equal(result.length, 1);
  assert.equal(result[0].time, '17:30');
});

test('parseShiftInput — explicit AM is preserved', () => {
  const result = parseShiftInput('January 15, 2026 at 9am', REF);
  assert.equal(result.length, 1);
  assert.equal(result[0].time, '09:00');
});

test('parseShiftInput — date without time returns null time', () => {
  const result = parseShiftInput('January 15, 2026', REF);
  assert.equal(result.length, 1);
  assert.equal(result[0].date, '2026-01-15');
  assert.equal(result[0].time, null);
});

// ─── isRequestDuplicate ───────────────────────────────────────────────────────

test('isRequestDuplicate — exact date+time match returns true', () => {
  const existing = [{ date: '2026-05-01', time: '19:00', status: 'open' }];
  assert.equal(isRequestDuplicate(existing, { date: '2026-05-01', time: '19:00' }), true);
});

test('isRequestDuplicate — different time returns false', () => {
  const existing = [{ date: '2026-05-01', time: '19:00', status: 'open' }];
  assert.equal(isRequestDuplicate(existing, { date: '2026-05-01', time: '21:00' }), false);
});

test('isRequestDuplicate — different date returns false', () => {
  const existing = [{ date: '2026-05-01', time: '19:00', status: 'open' }];
  assert.equal(isRequestDuplicate(existing, { date: '2026-05-02', time: '19:00' }), false);
});

test('isRequestDuplicate — covered shift is not a duplicate', () => {
  const existing = [{ date: '2026-05-01', time: '19:00', status: 'covered' }];
  assert.equal(isRequestDuplicate(existing, { date: '2026-05-01', time: '19:00' }), false);
});

test('isRequestDuplicate — cancelled shift is not a duplicate', () => {
  const existing = [{ date: '2026-05-01', time: '19:00', status: 'cancelled' }];
  assert.equal(isRequestDuplicate(existing, { date: '2026-05-01', time: '19:00' }), false);
});


// ─── groupShiftsForDisplay ────────────────────────────────────────────────────

test('groupShiftsForDisplay — groups shifts by date', () => {
  const shifts = [
    { date: '2026-05-01', time: '17:30' },
    { date: '2026-05-01', time: '19:00' },
    { date: '2026-05-02', time: '17:30' },
  ];
  const groups = groupShiftsForDisplay(shifts);
  assert.equal(Object.keys(groups).length, 2);
  assert.equal(groups['2026-05-01'].length, 2);
  assert.equal(groups['2026-05-02'].length, 1);
});

test('groupShiftsForDisplay — single shift returns one group', () => {
  const shifts = [{ date: '2026-05-01', time: '19:00' }];
  const groups = groupShiftsForDisplay(shifts);
  assert.equal(Object.keys(groups).length, 1);
  assert.equal(groups['2026-05-01'].length, 1);
});


// ─── buildHeaderPost ──────────────────────────────────────────────────────────

test('buildHeaderPost — includes requester name and show label', () => {
  const request = { requester_name: 'Alice', show: 'GGB' };
  const shifts  = [{ date: '2026-05-01', time: '19:00' }];
  const result  = buildHeaderPost(request, shifts);
  assert.ok(result.includes('Alice'),        'should include requester name');
  assert.ok(result.includes('Great Gold Bird'), 'should include show label');
});

test('buildHeaderPost — plural "shifts" when more than one', () => {
  const request = { requester_name: 'Alice', show: 'GGB' };
  const shifts  = [
    { date: '2026-05-01', time: '17:30' },
    { date: '2026-05-01', time: '19:00' },
  ];
  const result = buildHeaderPost(request, shifts);
  assert.ok(result.includes('2'), 'should mention count');
});

test('buildHeaderPost — includes react instructions', () => {
  const request = { requester_name: 'Alice', show: 'GGB' };
  const result  = buildHeaderPost(request, [{ date: '2026-05-01', time: '19:00' }]);
  assert.ok(result.includes('✅'), 'should include ✅ instruction');
});

test('buildHeaderPost — includes bolded character when present', () => {
  const request = { requester_name: 'Alice', show: 'MFB', character: 'Daphne' };
  const result  = buildHeaderPost(request, [{ date: '2026-05-01', time: '19:00' }]);
  assert.ok(result.includes('**Daphne**'), 'should bold character name');
});

test('buildHeaderPost — no character mention for single-role show', () => {
  const request = { requester_name: 'Alice', show: 'GGB', character: null };
  const result  = buildHeaderPost(request, [{ date: '2026-05-01', time: '19:00' }]);
  assert.ok(!result.includes('**null**'), 'should not include null character');
  assert.ok(result.includes('coverage for 1 shift'), 'should say coverage without character');
});

// ─── buildShiftPost ───────────────────────────────────────────────────────────

test('buildShiftPost — formatted date and time, no show label', () => {
  const request = { show: 'GGB' };
  const shift   = { date: '2027-01-01', time: '17:30' };
  const result  = buildShiftPost(request, shift);
  assert.ok(!result.includes('Great Gold Bird'), 'should not include show label');
  assert.ok(result.includes('5:30 PM'),          'should include formatted time');
  assert.ok(result.includes('2027'),             'should include year');
});


// ─── buildConfirmationPost ────────────────────────────────────────────────────

test('buildConfirmationPost — correct format with both names, date, and time', () => {
  const result = buildConfirmationPost('Alice', 'Bob', 'GGB', '2027-01-01', '17:30');
  assert.ok(result.startsWith('✅ Confirmed:'), 'should start with confirmed prefix');
  assert.ok(result.includes('**Bob**'),         'should bold taker name');
  assert.ok(result.includes('**Alice**'),       'should bold requester name');
  assert.ok(result.includes('5:30 PM'),         'should include formatted time');
  assert.ok(result.includes('2027'),            'should include year');
  assert.ok(result.includes('January'),         'should include month name');
});

test('buildConfirmationPost — switched in / out phrasing', () => {
  const result = buildConfirmationPost('Alice', 'Bob', 'GGB', '2027-01-01', '19:00');
  assert.ok(result.includes('switched'), 'should include "switched"');
  assert.ok(result.includes('in for'),   'should include "in for"');
});

// ─── buildResolvedHeaderPost ──────────────────────────────────────────────────

test('buildResolvedHeaderPost — includes requester name and all-covered message', () => {
  const request = { requester_name: 'Alice', show: 'GGB' };
  const result  = buildResolvedHeaderPost(request);
  assert.ok(result.includes('**Alice**'), 'should bold requester name');
  assert.ok(result.includes('resolved'),  'should mention resolution');
  assert.ok(result.includes('Thank you'), 'should include thank you');
});

test('buildResolvedHeaderPost — prepends role mention when provided', () => {
  const request = { requester_name: 'Alice', show: 'GGB' };
  const result  = buildResolvedHeaderPost(request, '<@&123456>');
  assert.ok(result.startsWith('<@&123456>'), 'should start with role mention');
});

test('buildResolvedHeaderPost — no role mention by default', () => {
  const request = { requester_name: 'Alice', show: 'GGB' };
  const result  = buildResolvedHeaderPost(request);
  assert.ok(!result.startsWith('<@'), 'should not start with a mention by default');
});

// ─── buildFillableDM ──────────────────────────────────────────────────────────

test('buildFillableDM — multi-role: names grouped by role on separate lines', () => {
  const result = buildFillableDM({
    show:            'MFB',
    date:            '2026-05-01',
    time:            '19:00',
    character:       null,
    availableByRole: { Daphne: ['Alice'], Houdini: ['Bob', 'Carol'] },
    postLink:        'https://discord.com/channels/1/2/3',
  });
  assert.ok(result.includes('Man From Beyond'), 'should include show label');
  assert.ok(result.includes('Daphne: Alice'),   'should list Daphne reactors');
  assert.ok(result.includes('Houdini: Bob'),    'should list Houdini reactors');
  assert.ok(!result.includes('Available:'),     'should not use flat Available: line');
});

test('buildFillableDM — includes character name when present', () => {
  const result = buildFillableDM({
    show:            'Endings',
    date:            '2026-06-01',
    time:            '19:00',
    character:       'HR',
    availableByRole: ['Dave'],
    postLink:        'https://discord.com/channels/1/2/3',
  });
  assert.ok(result.includes('HR'), 'should include character name');
});

test('buildFillableDM — single-role: includes show label, date+time, names, link', () => {
  const result = buildFillableDM({
    show:           'GGB',
    date:           '2026-05-01',
    time:           '19:00',
    character:      null,
    availableByRole: ['Alice', 'Bob'],
    postLink:       'https://discord.com/channels/1/2/3',
  });
  assert.ok(result.includes('Great Gold Bird'),              'should include show label');
  assert.ok(result.includes('May 1'),                        'should include date');
  assert.ok(result.includes('7:00 PM'),                      'should include time');
  assert.ok(result.includes('Alice'),                        'should include first name');
  assert.ok(result.includes('Bob'),                          'should include second name');
  assert.ok(result.includes('https://discord.com/channels/1/2/3'), 'should include link');
});

// ─── buildEodDM ───────────────────────────────────────────────────────────────


test('buildEodDM — single item contains show, date, names, and link', () => {
  const result = buildEodDM([{
    show:            'GGB',
    date:            '2026-05-01',
    time:            '19:00',
    character:       null,
    availableByRole: ['Alice'],
    postLink:        'https://discord.com/channels/1/2/3',
  }]);
  assert.ok(result.includes('Great Gold Bird'),                    'should include show label');
  assert.ok(result.includes('Alice'),                              'should include name');
  assert.ok(result.includes('https://discord.com/channels/1/2/3'), 'should include link');
});

test('buildEodDM — multiple items each have their own link', () => {
  const result = buildEodDM([
    { show: 'GGB', date: '2026-05-01', time: '19:00', character: null, availableByRole: ['Alice'], postLink: 'https://discord.com/link1' },
    { show: 'MFB', date: '2026-05-02', time: '17:30', character: null, availableByRole: { Daphne: ['Bob'] }, postLink: 'https://discord.com/link2' },
  ]);
  assert.ok(result.includes('https://discord.com/link1'), 'should include first link');
  assert.ok(result.includes('https://discord.com/link2'), 'should include second link');
  assert.ok(result.includes('Great Gold Bird'),            'should include first show');
  assert.ok(result.includes('Man From Beyond'),            'should include second show');
});

// ─── buildCancelledGamePost ───────────────────────────────────────────────────

test('buildCancelledGamePost — prepends the notice above the original content', () => {
  const result = buildCancelledGamePost('**GGB**\nCustom Game Request', '❌ **Cancelled**');
  assert.ok(result.startsWith('❌ **Cancelled**'), 'notice should lead the post');
  assert.ok(result.includes('**GGB**\nCustom Game Request'), 'original content should be preserved');
});

test('buildCancelledGamePost — separates notice and original with a blank line, verbatim', () => {
  const original = '**GGB**\nCustom Game Request\n_Game ID: 42_';
  const result   = buildCancelledGamePost(original, '⌛ **Date passed without confirmation**');
  assert.equal(result, `⌛ **Date passed without confirmation**\n\n${original}`);
});

// ─── partitionPassedGames ─────────────────────────────────────────────────────

test('partitionPassedGames — a game dated before today is passed; today/future are upcoming', () => {
  const games = [
    { id: 1, date: '2026-06-01' },
    { id: 2, date: '2026-06-15' },
    { id: 3, date: '2026-06-20' },
  ];
  const { passed, upcoming } = partitionPassedGames(games, '2026-06-15');
  assert.deepEqual(passed.map(g => g.id),   [1]);
  assert.deepEqual(upcoming.map(g => g.id), [2, 3]);
});

test('partitionPassedGames — empty input yields empty buckets', () => {
  const { passed, upcoming } = partitionPassedGames([], '2026-06-15');
  assert.deepEqual(passed,   []);
  assert.deepEqual(upcoming, []);
});

// ─── buildPassedGameCancelDM ──────────────────────────────────────────────────

test('buildPassedGameCancelDM — single game: show label, date, link, repost note', () => {
  const result = buildPassedGameCancelDM([
    { show: 'GGB', date: '2026-10-31', time: '19:30', postLink: 'https://discord.com/channels/1/2/3' },
  ]);
  assert.ok(result.includes('Great Gold Bird'),                    'should include show label');
  assert.ok(result.includes('https://discord.com/channels/1/2/3'), 'should include jump link');
  assert.ok(/repost/i.test(result),                                'should tell the manager to repost');
});

test('buildPassedGameCancelDM — multiple games each identified with their own link', () => {
  const result = buildPassedGameCancelDM([
    { show: 'GGB', date: '2026-10-31', time: '19:30', postLink: 'https://discord.com/link1' },
    { show: 'MFB', date: '2026-11-01', time: '17:30', postLink: 'https://discord.com/link2' },
  ]);
  assert.ok(result.includes('Great Gold Bird'),      'should include first show label');
  assert.ok(result.includes('Man From Beyond'),      'should include second show label');
  assert.ok(result.includes('https://discord.com/link1'), 'should include first link');
  assert.ok(result.includes('https://discord.com/link2'), 'should include second link');
});

// ─── buildConfirmationMessage ─────────────────────────────────────────────────

test('buildConfirmationMessage — coverage shift: @mentions taker and requester', () => {
  const result = buildConfirmationMessage({
    type:      'shift',
    show:      'GGB',
    date:      '2026-05-01',
    time:      '19:00',
    takers:    [{ userId: 'U111', role: null }],
    requester: 'U222',
  });
  assert.ok(result.includes('<@U111>'), 'should mention taker');
  assert.ok(result.includes('<@U222>'), 'should mention requester');
  assert.ok(result.includes('May 1'),  'should include date');
  assert.ok(result.includes('7:00 PM'), 'should include time');
});

test('buildConfirmationMessage — single-role game: includes show name, no requester mention', () => {
  const result = buildConfirmationMessage({
    type:      'game',
    show:      'GGB',
    date:      '2026-05-01',
    time:      '19:00',
    takers:    [{ userId: 'U111', role: null }],
    requester: null,
  });
  assert.ok(result.includes('<@U111>'),       'should mention taker');
  assert.ok(!result.includes('<@null>'),      'should not mention null requester');
  assert.ok(result.includes('Great Gold Bird'), 'should include show label');
  assert.ok(result.includes('custom game'),   'should say custom game');
});

test('buildConfirmationMessage — multi-role game: each taker listed with their role', () => {
  const result = buildConfirmationMessage({
    type:      'game',
    show:      'MFB',
    date:      '2026-05-01',
    time:      '19:00',
    takers:    [{ userId: 'U111', role: 'Daphne' }, { userId: 'U222', role: 'Houdini' }],
    requester: null,
  });
  assert.ok(result.includes('<@U111> as Daphne'),  'should list first taker with role');
  assert.ok(result.includes('<@U222> as Houdini'), 'should list second taker with role');
  assert.ok(result.includes('Man From Beyond'),    'should include show label');
  assert.ok(!result.includes('custom game'),       'should not say "custom game" for multi-role');
});

// ─── planMissingRolePings ─────────────────────────────────────────────────────

test('planMissingRolePings — excludes posts where missingRoles is empty', () => {
  const shifts = [{ show: 'GGB', channel_id: 'C1', shift_message_id: 'M1', missingRoles: [] }];
  const result = planMissingRolePings(shifts, []);
  assert.equal(result.length, 0, 'should return nothing when all roles are covered');
});

test('planMissingRolePings — single-role shift returns entry with its missing role', () => {
  const shifts = [{ show: 'GGB', channel_id: 'C1', shift_message_id: 'M1', missingRoles: ['Mikey'] }];
  const result = planMissingRolePings(shifts, []);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].roleNames, ['Mikey']);
  assert.equal(result[0].channelId, 'C1');
  assert.equal(result[0].messageId, 'M1');
});

test('planMissingRolePings — multi-role game returns only missing roles', () => {
  const games = [{ show: 'MFB', channel_id: 'C2', message_id: 'M2', missingRoles: ['Houdini'] }];
  const result = planMissingRolePings([], games);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].roleNames, ['Houdini']);
  assert.equal(result[0].messageId, 'M2');
});


// ─── planShiftCancel ──────────────────────────────────────────────────────────

const baseRequest = {
  id: 10,
  header_message_id: 'MSG_1',
  show: 'GGB',
  requester_name: 'Alice',
  character: null,
};

test('planShiftCancel — non-header shift with others remaining → delete-shift', () => {
  const shift = { id: 1, shift_message_id: 'MSG_2', request_id: 10 };
  const remaining = [{ id: 2, shift_message_id: 'MSG_3', status: 'open' }];
  const result = planShiftCancel(shift, baseRequest, remaining);
  assert.equal(result.action, 'delete-shift');
  assert.equal(result.headerContent, undefined);
});

test('planShiftCancel — header shift with others remaining → edit-header', () => {
  const shift = { id: 1, shift_message_id: 'MSG_1', request_id: 10 };
  const remaining = [{ id: 2, shift_message_id: 'MSG_2', status: 'open' }];
  const result = planShiftCancel(shift, baseRequest, remaining);
  assert.equal(result.action, 'edit-header');
  assert.ok(typeof result.headerContent === 'string', 'headerContent should be a string');
  assert.ok(result.headerContent.includes('Alice'), 'headerContent should include requester name');
  assert.ok(result.headerContent.includes('Great Gold Bird'), 'headerContent should include show label');
});

test('planShiftCancel — last open shift regardless of type → delete-all', () => {
  const shift = { id: 1, shift_message_id: 'MSG_2', request_id: 10 };
  const result = planShiftCancel(shift, baseRequest, []);
  assert.equal(result.action, 'delete-all');
});

test('planShiftCancel — header shift that is also the last → delete-all', () => {
  const shift = { id: 1, shift_message_id: 'MSG_1', request_id: 10 };
  const result = planShiftCancel(shift, baseRequest, []);
  assert.equal(result.action, 'delete-all');
});

// ─── analyzeCoverage ──────────────────────────────────────────────────────────

// Minimal guild stub for multi-role shows.
// getShowRole calls guild.members.fetch(userId) then member.roles.cache.some(fn).
function makeGuild(userRoleMap) {
  return {
    members: {
      fetch: async id => ({
        roles: { cache: { some: fn => (userRoleMap[id] ?? []).some(name => fn({ name })) } },
      }),
    },
  };
}

test('analyzeCoverage — multi-role show, all roles covered → isFilled true, availableByRole keyed by role', async () => {
  const guild = makeGuild({ U1: ['Daphne'], U2: ['Houdini'] });
  const yesUsers = new Map([
    ['U1', { id: 'U1', displayName: 'Alice', username: 'alice' }],
    ['U2', { id: 'U2', displayName: 'Bob',   username: 'bob'   }],
  ]);
  const result = await analyzeCoverage(guild, yesUsers, 'MFB');
  assert.equal(result.isFilled, true,    'both roles covered → filled');
  assert.equal(result.showType, 'multi', 'MFB is multi-role');
  assert.deepEqual(result.missingRoles, [], 'no missing roles');
  assert.ok(!Array.isArray(result.availableByRole), 'availableByRole should be an object');
  assert.ok(result.availableByRole.Daphne.includes('Alice'),  'Daphne slot has Alice');
  assert.ok(result.availableByRole.Houdini.includes('Bob'),   'Houdini slot has Bob');
});

test('analyzeCoverage — multi-role show, one role missing → isFilled false, missingRoles lists it', async () => {
  const guild = makeGuild({ U1: ['Daphne'] }); // no Houdini
  const yesUsers = new Map([
    ['U1', { id: 'U1', displayName: 'Alice', username: 'alice' }],
  ]);
  const result = await analyzeCoverage(guild, yesUsers, 'MFB');
  assert.equal(result.isFilled, false, 'Houdini uncovered → not filled');
  assert.ok(result.missingRoles.includes('Houdini'), 'Houdini should be in missingRoles');
  assert.ok(!result.missingRoles.includes('Daphne'), 'Daphne is covered — not missing');
});

test('analyzeCoverage — character param forces single-role path on multi-role show', async () => {
  // MFB is normally multi-role, but a coverage shift for a specific character is single-role
  const yesUsers = new Map([['U1', { id: 'U1', displayName: 'Alice', username: 'alice' }]]);
  const result = await analyzeCoverage(null, yesUsers, 'MFB', 'Daphne');
  assert.equal(result.isFilled,  true,     'any reactor fills a single-character shift');
  assert.equal(result.showType,  'single', 'character param forces single-role path');
  assert.deepEqual(result.missingRoles, [], 'no missing roles');
  assert.ok(Array.isArray(result.availableByRole), 'availableByRole is flat array');
});

test('analyzeCoverage — single-role show, no reactors → isFilled false', async () => {
  const result = await analyzeCoverage(null, new Map(), 'GGB');
  assert.equal(result.isFilled, false, 'should not be filled');
  assert.deepEqual(result.availableByRole, [], 'no names');
});

test('analyzeCoverage — single-role show, one reactor → isFilled true, showType single', async () => {
  const yesUsers = new Map([['U1', { id: 'U1', displayName: 'Alice', username: 'alice' }]]);
  const result = await analyzeCoverage(null, yesUsers, 'GGB');
  assert.equal(result.isFilled,  true,     'should be filled');
  assert.equal(result.showType,  'single', 'should be single-role');
  assert.deepEqual(result.missingRoles, [], 'no missing roles for single-role show');
  assert.ok(Array.isArray(result.availableByRole), 'availableByRole should be an array');
  assert.ok(result.availableByRole.includes('Alice'), 'should include reactor name');
});

// ─── buildAllRespondedDM ──────────────────────────────────────────────────────

test('buildAllRespondedDM — manager variant contains show, role, date, and swings suggestion', () => {
  const dm = buildAllRespondedDM(['Mikey'], 'GGB', 'Friday, May 30 at 7:00pm', 'https://discord.com/link', 'manager', [], 'Jane Smith');
  assert.ok(dm.includes('Great Gold Bird'), 'should include show label');
  assert.ok(dm.includes('Friday, May 30 at 7:00pm'), 'should include date/time');
  assert.ok(dm.includes('Mikey'), 'should include role name');
  assert.ok(dm.includes('none are available'), 'should state no availability');
  assert.ok(dm.includes('swings'), 'should suggest swings');
  assert.ok(dm.includes('https://discord.com/link'), 'should include post link');
  assert.ok(dm.includes('Jane Smith'), 'should include requester name');
});

test('buildAllRespondedDM — manager variant with no requesterName omits the submitted-by line', () => {
  const dm = buildAllRespondedDM(['Mikey'], 'GGB', 'Friday, May 30 at 7:00pm', 'https://discord.com/link', 'manager');
  assert.ok(!dm.includes('submitted by'), 'should not include submitted-by line when requesterName is omitted');
});

test('buildAllRespondedDM — requester variant adds cast manager escalation line', () => {
  const dm = buildAllRespondedDM(['Mikey'], 'GGB', 'Friday, May 30 at 7:00pm', 'https://discord.com/link', 'requester');
  assert.ok(dm.includes('your coverage request'), 'should reference requester ownership');
  assert.ok(dm.includes('cast manager'), 'should mention cast manager as escalation');
  assert.ok(dm.includes('swings'), 'should suggest swings');
});

test('buildAllRespondedDM — manager variant does NOT include cast manager escalation line', () => {
  const dm = buildAllRespondedDM(['Mikey'], 'GGB', 'Friday, May 30 at 7:00pm', 'https://discord.com/link', 'manager');
  assert.ok(!dm.includes('cast manager'), 'manager DM should not reference cast manager');
});

test('buildAllRespondedDM — maybeNames present: both variants include possible-availability line with names', () => {
  const dmManager   = buildAllRespondedDM(['Mikey'], 'GGB', 'date', 'link', 'manager',   ['Alice', 'Bob']);
  const dmRequester = buildAllRespondedDM(['Mikey'], 'GGB', 'date', 'link', 'requester', ['Alice', 'Bob']);
  for (const dm of [dmManager, dmRequester]) {
    assert.ok(dm.includes('possible availability'), 'should include possible-availability phrase');
    assert.ok(dm.includes('Alice'), 'should include first name');
    assert.ok(dm.includes('Bob'),   'should include second name');
  }
});

test('buildAllRespondedDM — maybeNames empty: neither variant includes possible-availability line', () => {
  const dmManager   = buildAllRespondedDM(['Mikey'], 'GGB', 'date', 'link', 'manager',   []);
  const dmRequester = buildAllRespondedDM(['Mikey'], 'GGB', 'date', 'link', 'requester', []);
  for (const dm of [dmManager, dmRequester]) {
    assert.ok(!dm.includes('possible availability'), 'should not include possible-availability phrase');
  }
});

test('buildAllRespondedDM — multi-role exhaustedRoles renders both role names', () => {
  const dm = buildAllRespondedDM(['Daphne', 'Houdini'], 'MFB', 'date', 'link', 'manager');
  assert.ok(dm.includes('Daphne'), 'should include Daphne');
  assert.ok(dm.includes('Houdini'), 'should include Houdini');
  assert.ok(!dm.includes('the **Daphne** role\n'), 'should not use singular phrasing for multi-role');
});

// ─── buildPickableShifts / shift-value codec (shift picker) ──────────────────

const _NOW = new Date('2026-05-01T12:00:00-05:00'); // Central (CDT): 2026-05-01 12:00

function _schedule() {
  return [
    { date: '2026-05-04', time: '7:00 PM', show: 'MFB', cast: ['Allen Otto', 'Bob'], guest_count: 0 }, // future, 0-guest
    { date: '2026-05-01', time: '5:30pm',  show: 'MFB', cast: ['Allen Otto'],        guest_count: 3 }, // today, after now
    { date: '2026-05-01', time: '9:00 AM', show: 'MFB', cast: ['Allen Otto'],        guest_count: 2 }, // today, past (before now)
    { date: '2026-05-05', time: '19:00',   show: 'MFB', cast: ['Bob'],               guest_count: 4 }, // not Allen
    { date: '2026-04-30', time: '19:00',   show: 'MFB', cast: ['Allen Otto'],        guest_count: 1 }, // past date
    { date: '2026-05-06', time: '19:00',   show: 'GGB', cast: ['Allen Otto'],        guest_count: 0 }, // other show
    { date: '2026-05-04', time: '7:00 PM', show: 'MFB', cast: ['Allen Otto'],        guest_count: 0 }, // dup of first
  ];
}

test('buildPickableShifts — filters to member+show, includes 0-guest, drops past, sorts, dedupes', () => {
  const out = buildPickableShifts(_schedule(), 'Allen Otto', { now: _NOW, show: 'MFB' });
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(s => `${s.date} ${s.time}`), ['2026-05-01 17:30', '2026-05-04 19:00']);
  assert.equal(out[1].time, '19:00', 'Bookeo "7:00 PM" normalized to canonical HH:MM');
  assert.equal(out[1].guestCount, 0, '0-guest shows are included');
});

test('buildPickableShifts — case-insensitive name match', () => {
  assert.equal(buildPickableShifts(_schedule(), 'allen OTTO', { now: _NOW, show: 'MFB' }).length, 2);
});

test('buildPickableShifts — no show filter spans all shows', () => {
  const out = buildPickableShifts(_schedule(), 'Allen Otto', { now: _NOW });
  assert.equal(out.length, 3);
  assert.ok(out.some(s => s.show === 'GGB'));
});

test('buildPickableShifts — member with no shifts → empty', () => {
  assert.deepEqual(buildPickableShifts(_schedule(), 'Nobody', { now: _NOW }), []);
});

test('buildPickableShifts — guards bad input', () => {
  assert.deepEqual(buildPickableShifts(null, 'Allen Otto', { now: _NOW }), []);
  assert.deepEqual(buildPickableShifts(_schedule(), '', { now: _NOW }), []);
});

test('buildPickableShifts — label, value, and description shape', () => {
  const out = buildPickableShifts(_schedule(), 'Allen Otto', { now: _NOW, show: 'MFB' });
  const s = out[1]; // 2026-05-04 19:00
  assert.equal(s.value, '2026-05-04|19:00');
  assert.equal(s.label, 'Mon, May 4 · 7:00 PM');
  assert.equal(s.description, '0 guests booked');
});

test('encode/decodeShiftValue — round-trip', () => {
  const v = encodeShiftValue('2026-05-04', '19:00');
  assert.equal(v, '2026-05-04|19:00');
  assert.deepEqual(decodeShiftValue(v), { date: '2026-05-04', time: '19:00' });
});

test('decodeShiftValue — rejects malformed / tampered values', () => {
  assert.equal(decodeShiftValue('garbage'), null);
  assert.equal(decodeShiftValue('2026-05-04'), null);
  assert.equal(decodeShiftValue('2026-05-04|19:00|extra'), null);
  assert.equal(decodeShiftValue('05/04/2026|19:00'), null);
  assert.equal(decodeShiftValue('2026-05-04|7pm'), null);
  assert.equal(decodeShiftValue(null), null);
});

// ─── decodeShiftValues (multi-shift picker fan-out) ──────────────────────────

test('decodeShiftValues — N selected values produce N correctly-shaped shift inputs', () => {
  const values = ['2026-05-01|17:30', '2026-05-04|19:00', '2026-05-06|20:00'];
  const out = decodeShiftValues(values);
  assert.equal(out.length, 3, 'three selected values → three shift inputs');
  assert.deepEqual(out, [
    { date: '2026-05-01', time: '17:30' },
    { date: '2026-05-04', time: '19:00' },
    { date: '2026-05-06', time: '20:00' },
  ]);
});

test('decodeShiftValues — single selected value behaves like the single-pick path', () => {
  assert.deepEqual(decodeShiftValues(['2026-05-04|19:00']), [{ date: '2026-05-04', time: '19:00' }]);
});

test('decodeShiftValues — drops malformed/stale entries, keeps the valid ones', () => {
  const out = decodeShiftValues(['2026-05-01|17:30', 'garbage', '2026-05-04|19:00']);
  assert.deepEqual(out, [
    { date: '2026-05-01', time: '17:30' },
    { date: '2026-05-04', time: '19:00' },
  ]);
});

test('decodeShiftValues — empty or non-array input → empty array', () => {
  assert.deepEqual(decodeShiftValues([]), []);
  assert.deepEqual(decodeShiftValues(null), []);
  assert.deepEqual(decodeShiftValues(undefined), []);
});
