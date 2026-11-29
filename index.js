// Force IPv4-first DNS resolution. Some cloud hosts (including some Railway
// instances) have broken or unroutable IPv6 egress, which makes the Discord
// gateway WebSocket (wss://gateway.discord.gg) hang silently on connect while
// the REST API still works. Preferring IPv4 (A records) avoids the dead path.
// Must run before any network activity (i.e. before discord.js loads).
require('dns').setDefaultResultOrder('ipv4first');

require('dotenv').config();

// ─── Temporary egress probe ──────────────────────────────────────────────────
// Confirms whether this container can reach Discord at all, independent of
// discord.js. Non-blocking; prints a one-line verdict per endpoint within ~5s.
// On any non-2xx (especially the 429 we're chasing) it also dumps the headers
// and body that tell a SHORT Discord rate limit apart from a HARD Cloudflare IP
// ban:
//   * Discord limit  → JSON body {"message":"You are being rate limited.",
//     "retry_after":N,"global":bool}; x-ratelimit-scope / x-ratelimit-global
//     present; retry-after usually small. Waiting (fully stopped) can clear it.
//   * Cloudflare ban → HTML body ("error code 1015" / "Sorry, you have been
//     blocked"); server=cloudflare, cf-ray present, often NO x-ratelimit-*
//     headers; retry-after large or absent. Only a new egress IP fixes it.
// Remove once the gateway connection is confirmed healthy.
(async () => {
  const PICK = ['retry-after', 'x-ratelimit-global', 'x-ratelimit-scope',
    'x-ratelimit-reset-after', 'x-ratelimit-limit', 'server', 'cf-ray', 'cf-mitigated'];
  const probe = async (label, url) => {
    const t0 = Date.now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      console.log(`[egress] ${label} REACHABLE: HTTP ${res.status} in ${Date.now() - t0}ms`);
      if (res.status !== 200) {
        const hdrs = PICK
          .map(h => [h, res.headers.get(h)])
          .filter(([, v]) => v != null)
          .map(([h, v]) => `${h}=${v}`)
          .join(' ') || '(none of interest)';
        console.log(`[egress] ${label} headers: ${hdrs}`);
        let body;
        try { body = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 600); }
        catch (e) { body = `<body read failed: ${e.message}>`; }
        console.log(`[egress] ${label} body: ${body}`);
      }
    } catch (err) {
      console.error(`[egress] ${label} UNREACHABLE after ${Date.now() - t0}ms: ${err.name}: ${err.message}`);
    }
  };
  await Promise.all([
    probe('discord.com/api (REST)',   'https://discord.com/api/v10/gateway'),
    probe('gateway.discord.gg (WS host)', 'https://gateway.discord.gg/'),
  ]);
})();

const {
  Client,
  GatewayIntentBits,
  Collection,
  Events,
  Partials,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const { handleReactionChange } = require('./lib/rsvp');
const db      = require('./lib/db');
const checkin = require('./lib/checkin');
const { showLabel } = require('./lib/shows');
const utils   = require('./lib/utils');
const { handleCoverageRequestModal, handleCoveragePickSelect, handleCoverageManualButton } = require('./commands/coverage-request');
const { handleConfirmCoverageButton, handleConfirmCoverageSelect, handleMultiRoleSelect, handleMultiRoleSubmit, handleCovCancelButton } = require('./lib/confirm');
const { openDMChannels } = require('./lib/dm-channels');
const errorBuffer = require('./lib/error-buffer');
const fs   = require('fs');
const path = require('path');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages,
  ],
  // Partials needed so the bot can read reactions on messages it didn't see posted
  partials: [Partials.Message, Partials.Channel, Partials.Reaction],
});

// ─── Load commands ────────────────────────────────────────────────────────────

client.commands = new Collection();

const commandsDir = path.join(__dirname, 'commands');
for (const file of fs.readdirSync(commandsDir).filter(f => f.endsWith('.js'))) {
  const command = require(path.join(commandsDir, file));
  if (command.data && command.execute) {
    client.commands.set(command.data.name, command);
  } else {
    console.warn(`[warn] commands/${file} is missing data or execute — skipped`);
  }
}

// ─── Events ───────────────────────────────────────────────────────────────────

// Retry logic lives in checkin.seedWithRetry — see lib/checkin.js.

client.once(Events.ClientReady, async c => {
  console.log(`Logged in as ${c.user.tag}`);

  // ── Cleanup stale multi-role confirmation sessions (>30 min old) ──────────
  db.deleteExpiredConfirmationSessions(30 * 60);

  // ── Cleanup old coverage ping message records (>30 days old) ──────────────
  db.deleteExpiredCoveragePingMessages(30 * 24 * 60 * 60);

  // ── Cleanup old job-run history (>14 days old) ────────────────────────────
  db.deleteExpiredJobRuns(14 * 24 * 60 * 60);

  // ── Check-in seeding & startup recovery ────────────────────────────────────
  // Seed first so check-in records exist before the 9am shift DM cron fires.
  // Starting the scheduler before seeding completes causes a race where the
  // DM job queries pending records before they've been inserted.
  // _trySeed will retry in the background on failure without blocking startup.
  const seedDate = utils.todayCentral();
  await checkin.seedWithRetry(client, seedDate, 1);

  openDMChannels(client).catch(err => console.error('[dm-channels] Unexpected startup error:', err));
  require('./lib/scheduler').start(client);

  // ── Startup notification ────────────────────────────────────────────────────
  // DMs Allen when the bot comes online — confirms the bot→Allen DM channel
  // works and gives a visible signal that the latest code is running.
  try {
    const allen = await client.users.fetch(ALLEN_DISCORD_ID);
    await allen.send(`✅ SBI Bot is online (${new Date().toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hour12: true })} CT)`);
  } catch (err) {
    console.error('[startup] Failed to DM Allen:', err.message);
  }
});

// ─── DM forwarding ───────────────────────────────────────────────────────────
// Forward any DM received by the bot to Allen so cast member questions don't
// go unnoticed. Owner ID comes from lib/owner.js (single source of truth).

const { OWNER_DISCORD_ID: ALLEN_DISCORD_ID } = require('./lib/owner');

client.on(Events.MessageCreate, async message => {
  // Only handle DMs, not guild messages
  if (!message.channel.isDMBased()) return;
  // Log all DM events (bot and human) so Railway logs can confirm receipt
  console.log(`[dm-forward] DM received: author=${message.author.username} isBot=${message.author.bot}`);
  // Ignore the bot's own messages and Allen DMing the bot directly
  if (message.author.bot) return;
  if (message.author.id === ALLEN_DISCORD_ID) return;

  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'long', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(message.createdAt) + ' CT';

  const body    = message.content || '_(no text — may contain an attachment)_';
  const forward = `📩 DM from **${message.author.displayName}** (@${message.author.username})\n${timeStr}\n\n"${body}"`;

  try {
    const allen = await client.users.fetch(ALLEN_DISCORD_ID);
    await allen.send(forward);
    console.log(`[dm-forward] Forwarded DM from ${message.author.username} to Allen`);
  } catch (err) {
    console.error('[dm-forward] Failed to forward DM:', err.message);
  }
});

// ─── RSVP reaction tracker ────────────────────────────────────────────────────

client.on(Events.MessageReactionAdd, async (reaction, user) => {
  try {
    await handleReactionChange(client, reaction, user, 'add');
  } catch (err) {
    console.error('[rsvp] Unhandled error on reaction add:', err);
    errorBuffer.push(err, 'reaction:add');
  }
});

client.on(Events.MessageReactionRemove, async (reaction, user) => {
  try {
    await handleReactionChange(client, reaction, user, 'remove');
  } catch (err) {
    console.error('[rsvp] Unhandled error on reaction remove:', err);
    errorBuffer.push(err, 'reaction:remove');
  }
});

// ─── Check-in button handler ──────────────────────────────────────────────────

async function handleCheckinButton(interaction) {
  const parts    = interaction.customId.split(':');
  const show     = parts[1];
  const date     = parts[2];
  const rec      = db.getCheckinRecordByDiscordAndShow(interaction.user.id, show, date);

  if (!rec) {
    await interaction.reply({ content: 'No check-in record found for you.', flags: MessageFlags.Ephemeral });
    return;
  }

  const result = await checkin.performCheckin(rec.id, {}, client);
  if (result.status === 'already_checked_in') {
    await interaction.reply({ content: 'You already checked in!', flags: MessageFlags.Ephemeral });
    return;
  }

  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date());

  // Rebuild the message rows, disabling the clicked button with a timestamp
  const updatedRows = interaction.message.components.map(row => {
    const components = row.components.map(btn => {
      if (btn.customId === interaction.customId) {
        return new ButtonBuilder()
          .setCustomId(`checkin_done:${show}:${date}`)
          .setLabel(`✅ Checked in at ${timeStr} CT`)
          .setStyle(ButtonStyle.Success)
          .setDisabled(true);
      }
      return ButtonBuilder.from(btn.toJSON());
    });
    return new ActionRowBuilder().addComponents(components);
  });

  await interaction.update({ components: updatedRows });
  console.log(`[checkin] ${interaction.user.tag} checked in for ${show} on ${date} via DM button`);
}

// ─── Check-in select menu handler ────────────────────────────────────────────

async function handleCheckinSelect(interaction) {
  const date = interaction.customId.split(':')[1];
  const show = interaction.values[0];
  const rec  = db.getCheckinRecordByDiscordAndShow(interaction.user.id, show, date);

  if (!rec) {
    await interaction.update({ content: 'No check-in record found.', components: [] });
    return;
  }

  const result = await checkin.performCheckin(rec.id, {}, client);
  if (result.status === 'already_checked_in') {
    await interaction.update({ content: 'You already checked in for that show!', components: [] });
    return;
  }
  await interaction.update({
    content: `✅ Checked in for **${showLabel(show)}** today.`,
    components: [],
  });
  console.log(`[checkin] ${interaction.user.tag} checked in for ${show} on ${date} via /check-in select`);
}

// ─── Slash commands and component interactions ────────────────────────────────

client.on(Events.InteractionCreate, async interaction => {
  // Check-in button (from daily DM)
  if (interaction.isButton() && interaction.customId.startsWith('checkin:')) {
    try { await handleCheckinButton(interaction); } catch (err) { console.error('[checkin] Button handler error:', err); }
    return;
  }

  // Check-in select menu (from /check-in command)
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('checkin_select:')) {
    try { await handleCheckinSelect(interaction); } catch (err) { console.error('[checkin] Select handler error:', err); }
    return;
  }

  // Confirm Coverage button
  if (interaction.isButton() && interaction.customId.startsWith('confirm_coverage:')) {
    try { await handleConfirmCoverageButton(interaction); } catch (err) { console.error('[confirm] Button handler error:', err); }
    return;
  }

  // Confirm Coverage select menu
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('confirm_coverage_select:')) {
    try { await handleConfirmCoverageSelect(interaction); } catch (err) { console.error('[confirm] Select handler error:', err); }
    return;
  }

  // Multi-role confirm select (MFB / Endings games)
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('cmr_select:')) {
    try { await handleMultiRoleSelect(interaction); } catch (err) { console.error('[confirm] Multi-role select error:', err); }
    return;
  }

  // Multi-role confirm submit button
  if (interaction.isButton() && interaction.customId.startsWith('cmr_submit:')) {
    try { await handleMultiRoleSubmit(interaction); } catch (err) { console.error('[confirm] Multi-role submit error:', err); }
    return;
  }

  // Cancel button from /open-coverage
  if (interaction.isButton() && interaction.customId.startsWith('cov_cancel:')) {
    try { await handleCovCancelButton(interaction); } catch (err) { console.error('[confirm] Cancel button error:', err); }
    return;
  }

  // Coverage request shift-picker select (from /coverage-request)
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('coverage_pick:')) {
    try { await handleCoveragePickSelect(interaction); } catch (err) { console.error('[coverage] Pick handler error:', err); }
    return;
  }

  // Coverage request "enter manually" button
  if (interaction.isButton() && interaction.customId.startsWith('coverage_manual:')) {
    try { await handleCoverageManualButton(interaction); } catch (err) { console.error('[coverage] Manual button error:', err); }
    return;
  }

  // Coverage request modal submit
  if (interaction.isModalSubmit() && interaction.customId.startsWith('coverage_request_modal:')) {
    try { await handleCoverageRequestModal(interaction); } catch (err) { console.error('[coverage] Modal handler error:', err); }
    return;
  }

  // Autocomplete
  if (interaction.isAutocomplete()) {
    const command = client.commands.get(interaction.commandName);
    if (command?.autocomplete) {
      try { await command.autocomplete(interaction); } catch (err) { console.error('[autocomplete] error:', err); }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  const command = client.commands.get(interaction.commandName);
  if (!command) return;

  try {
    await command.execute(interaction);
  } catch (err) {
    console.error(`[error] /${interaction.commandName}:`, err);
    errorBuffer.push(err, `command:/${interaction.commandName}`);
    const payload = { content: 'Something went wrong. Check the logs.', ephemeral: true };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload);
    } else {
      await interaction.reply(payload);
    }
  }
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────
// Railway (and other hosts) send SIGTERM when stopping/restarting the container.
// Without a handler, Node exits with a signal code and npm reports "command failed".
// Handling it explicitly lets the Discord client disconnect cleanly and exit 0.

process.on('SIGTERM', () => {
  console.log('[shutdown] SIGTERM received — disconnecting and exiting');
  client.destroy();
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('[shutdown] SIGINT received — disconnecting and exiting');
  client.destroy();
  process.exit(0);
});

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
  errorBuffer.push(err, 'unhandledRejection');
});

// ─── Start ────────────────────────────────────────────────────────────────────

// Surface gateway-level failures that discord.js would otherwise swallow — it
// retries connection errors silently, so without these the bot can sit offline
// with no log output (exactly the silent failure this instrumentation targets).
client.on('error',      err => console.error('[client] error:', err));
client.on('shardError', err => console.error('[shard] error:', err));
// Temporary: trace the gateway connection lifecycle so a failed connect is
// visible (steady-state heartbeat spam filtered out). Remove once healthy.
client.on('debug', msg => { if (!/heartbeat/i.test(msg)) console.log('[djs]', msg); });

console.log('[boot] all modules loaded; connecting to Discord gateway...');
client.login(process.env.DISCORD_TOKEN)
  .then(() => console.log('[boot] client.login() resolved — gateway connection established'))
  .catch(err => {
    console.error('[boot] client.login() FAILED:', err);
    process.exit(1);
  });
