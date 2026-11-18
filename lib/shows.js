/**
 * Show configuration — emoji schemes and Discord role mappings.
 *
 * emojis: grouped as { yes, maybe, no }, each an array of emoji descriptors:
 *   { name, unicode, label }
 *   - unicode: true  → name is a Unicode character (✅, ❌, ❓)
 *   - unicode: false → name is a custom server emoji name (dno, hmaybe, …)
 *
 * autoRole: if set, every reactor on this show's post is implicitly that role.
 *           Used for single-role shows (GGB → Mikey, Lucidity → Riley).
 *
 * discordRoles: maps display role name → Discord server role name.
 *               Used to look up a reactor's role from their guild membership.
 *               null means no role tracking for this show.
 */
const SHOWS = {
  MFB: {
    label: 'The Man From Beyond',
    prefix: 'mfb',
    autoRole: null,
    discordRoles: { Daphne: 'Daphne', Houdini: 'Houdini' },
    emojis: {
      yes:   [{ name: '✅',      unicode: true,  label: 'Available'           }],
      maybe: [
        { name: 'Dmaybe', unicode: false, label: 'Daphne maybe'        },
        { name: 'Hmaybe', unicode: false, label: 'Houdini maybe'       },
      ],
      no: [
        { name: 'Dno',    unicode: false, label: 'Daphne unavailable'  },
        { name: 'Hno',    unicode: false, label: 'Houdini unavailable' },
      ],
    },
    // Role-grouped tracker display: each section shows ✅ filtered by role + that role's maybe/no emojis
    roleGroups: [
      { name: 'Daphne',  role: 'Daphne',  available: '✅', unavailable: 'Dno',   maybe: 'Dmaybe' },
      { name: 'Houdini', role: 'Houdini', available: '✅', unavailable: 'Hno',   maybe: 'Hmaybe' },
    ],
  },

  Endings: {
    label: 'The Endings',
    prefix: 'endings',
    autoRole: null,
    discordRoles: { HR: 'HR', Author: 'Author' },
    checkin: { roles: ['HR'], callTimeOffset: -30 },
    emojis: {
      yes:   [{ name: '✅', unicode: true, label: 'Available'   }],
      maybe: [{ name: '❓', unicode: true, label: 'Maybe'       }],
      no:    [{ name: '❌', unicode: true, label: 'Unavailable' }],
    },
  },

  GGB: {
    label: 'Great Gold Bird',
    prefix: 'ggb',
    autoRole: 'Mikey',
    discordRoles: null,
    checkin: { roles: ['Mikey'], callTimeOffset: -30 },
    emojis: {
      yes:   [{ name: '✅', unicode: true, label: 'Available'   }],
      maybe: [{ name: '❓', unicode: true, label: 'Maybe'       }],
      no:    [{ name: '❌', unicode: true, label: 'Unavailable' }],
    },
  },

  Lucidity: {
    label: 'Lucidity',
    prefix: 'lucidity',
    autoRole: 'Riley',
    discordRoles: null,
    checkin: { roles: ['Riley'], callTimeOffset: -30 },
    emojis: {
      yes:   [{ name: '✅', unicode: true, label: 'Available'   }],
      maybe: [{ name: '❓', unicode: true, label: 'Maybe'       }],
      no:    [{ name: '❌', unicode: true, label: 'Unavailable' }],
    },
  },
};

// ─── Internal key guard ───────────────────────────────────────────────────────

/**
 * Return the config object for showKey, or throw a descriptive error.
 * Used by all accessors where an unknown key is a programming error
 * (i.e. a show was added to bookeo.js but not to SHOWS).
 *
 * @param {string} showKey
 * @returns {object} The SHOWS entry
 */
function _requireShow(showKey) {
  const config = SHOWS[showKey];
  if (!config) {
    throw new Error(
      `[shows] Unknown show key "${showKey}". ` +
      `Valid keys: ${Object.keys(SHOWS).join(', ')}. ` +
      `Did you add a show to bookeo.js but forget to add it to SHOWS in shows.js?`
    );
  }
  return config;
}

// ─── Structural validation ────────────────────────────────────────────────────

/**
 * Validate that every entry in the show registry has the fields all accessors
 * assume exist. Throws on the first violation so a misconfigured show fails
 * fast at startup rather than silently at the first runtime call.
 *
 * Accepts an optional `shows` param so tests can pass a modified config object.
 * Called once at module load with the default SHOWS.
 *
 * @param {object} [shows=SHOWS]
 */
function validateShows(shows = SHOWS) {
  for (const [key, config] of Object.entries(shows)) {
    if (!config.label) {
      throw new Error(`[shows] SHOWS["${key}"] is missing required field "label"`);
    }
    if (!config.prefix) {
      throw new Error(`[shows] SHOWS["${key}"] is missing required field "prefix"`);
    }
    if (!config.emojis) {
      throw new Error(`[shows] SHOWS["${key}"] is missing required field "emojis"`);
    }
    for (const group of ['yes', 'maybe', 'no']) {
      if (!Array.isArray(config.emojis[group])) {
        throw new Error(`[shows] SHOWS["${key}"].emojis.${group} must be an array`);
      }
    }
    if (config.checkin !== undefined) {
      if (!Array.isArray(config.checkin.roles) || config.checkin.roles.length === 0) {
        throw new Error(`[shows] SHOWS["${key}"].checkin.roles must be a non-empty array`);
      }
      if (typeof config.checkin.callTimeOffset !== 'number') {
        throw new Error(`[shows] SHOWS["${key}"].checkin.callTimeOffset must be a number`);
      }
    }
  }
}

validateShows(); // fail fast at require() time — not at 9am

/**
 * Flat ordered array of all emoji descriptors for a show
 * (yes first, then maybe, then no — matches the order reactions are added).
 */
function allEmojisForShow(showKey) {
  const { emojis } = _requireShow(showKey);
  return [...emojis.yes, ...emojis.maybe, ...emojis.no];
}

/**
 * Resolve the display string for an emoji descriptor.
 * Unicode emojis are returned as-is; custom emojis are looked up by name
 * in the guild's emoji cache.
 *
 * @param {import('discord.js').Guild} guild
 * @param {{ name: string, unicode: boolean }} emojiDesc
 */
function emojiDisplay(guild, emojiDesc) {
  if (emojiDesc.unicode) return emojiDesc.name;
  const e = guild.emojis.cache.find(e => e.name === emojiDesc.name);
  return e ? e.toString() : `:${emojiDesc.name}:`;
}

/**
 * React to a message with an emoji descriptor.
 * Handles both unicode and custom server emojis.
 *
 * @param {import('discord.js').Message} msg
 * @param {import('discord.js').Guild}   guild
 * @param {{ name: string, unicode: boolean }} emojiDesc
 */
async function reactWith(msg, guild, emojiDesc) {
  if (emojiDesc.unicode) {
    await msg.react(emojiDesc.name);
  } else {
    const e = guild.emojis.cache.find(e => e.name === emojiDesc.name);
    if (e) {
      await msg.react(e);
    } else {
      console.warn(`[shows] Custom emoji '${emojiDesc.name}' not found in guild — skipping`);
    }
  }
}

/**
 * Determine a user's role label for a show by checking their Discord roles.
 * Returns null if the show has no role tracking or the member has no matching role.
 *
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {string} showKey
 */
async function getShowRole(guild, userId, showKey) {
  const config = _requireShow(showKey);

  if (config.autoRole) return config.autoRole;
  if (!config.discordRoles) return null;

  try {
    const member = await guild.members.fetch(userId);
    const matched = [];
    for (const [roleName, discordRoleName] of Object.entries(config.discordRoles)) {
      if (member.roles.cache.some(r => r.name === discordRoleName)) {
        matched.push(roleName);
      }
    }
    return matched.length ? matched.join('/') : null;
  } catch (err) {
    console.warn(`[shows] Could not fetch member ${userId} for role lookup:`, err.message);
    return null;
  }
}

/**
 * All emoji names (unicode chars + custom names) that can trigger RSVP handling
 * across all shows.  Used in rsvp.js as a fast pre-filter.
 */
const ALL_SHOW_EMOJI_NAMES = new Set(
  Object.keys(SHOWS).flatMap(k => allEmojisForShow(k).map(e => e.name))
);

// ─── Show registry helpers ────────────────────────────────────────────────────

/** Human-readable label for a show key. */
function showLabel(showKey) {
  return _requireShow(showKey).label;
}

/** Channel name prefix for a show key (e.g. 'ggb', 'mfb'). */
function showPrefix(showKey) {
  return _requireShow(showKey).prefix;
}

/** true if the show has check-in support configured. */
function hasCheckin(showKey) {
  return !!(SHOWS[showKey] && SHOWS[showKey].checkin);
}

/** { roles, callTimeOffset } for check-in eligible shows, null otherwise. */
function checkinConfig(showKey) {
  return _requireShow(showKey).checkin ?? null;
}

/** true if the show uses per-role Discord role tracking (multi-role shows). */
function hasRoleTracking(showKey) {
  return !!(SHOWS[showKey] && SHOWS[showKey].discordRoles);
}

/** The implicit role label for single-role shows (e.g. 'Mikey' for GGB), null for multi-role shows. */
function showAutoRole(showKey) {
  return SHOWS[showKey]?.autoRole ?? null;
}

/**
 * Returns the array of character names for multi-role shows (e.g. ['Daphne', 'Houdini']),
 * or null for single-role shows (GGB, Lucidity).
 */
function showCharacters(showKey) {
  const roles = SHOWS[showKey]?.discordRoles;
  return roles ? Object.keys(roles) : null;
}

/** roleGroups array for shows that use role-grouped tracker display, null otherwise. */
function showRoleGroups(showKey) {
  return _requireShow(showKey).roleGroups ?? null;
}

/** All show keys in registration order. */
function showKeys() {
  return Object.keys(SHOWS);
}

/** Grouped emojis object { yes, maybe, no } for a show. */
function showEmojis(showKey) {
  return _requireShow(showKey).emojis;
}

// Universal unicode reactions understood on every show, regardless of that
// show's own configured emoji scheme.
const UNIVERSAL_EMOJI_STATUS = { '✅': 'yes', '❌': 'no', '❓': 'maybe' };

/**
 * Global emoji-name → status map, unioned across every show plus the universal
 * unicode reactions. Lets any show recognize another show's custom emoji
 * (e.g. an MFB 'Dno' reacted on a GGB post) — "recognize either, everywhere".
 * No show redefines a name to a different status, so the union is unambiguous.
 */
const _GLOBAL_EMOJI_STATUS = (() => {
  const map = new Map(Object.entries(UNIVERSAL_EMOJI_STATUS));
  for (const key of Object.keys(SHOWS)) {
    const { yes, maybe, no } = SHOWS[key].emojis;
    for (const e of yes)   map.set(e.name, 'yes');
    for (const e of maybe) map.set(e.name, 'maybe');
    for (const e of no)    map.set(e.name, 'no');
  }
  return map;
})();

/**
 * Classify a reaction emoji name for a show as 'yes' | 'maybe' | 'no', or null
 * when it isn't a recognized availability signal. Accepts BOTH the show's own
 * configured emojis and the universal ✅/❌/❓ (plus any other show's custom
 * emojis), so a plain ❌/❓ on an MFB post counts, and MFB's Dno/Hmaybe/etc.
 * count anywhere. The show's own config is checked first, but it never
 * conflicts with the global map.
 *
 * @param {string} showKey
 * @param {string} emojiName  Unicode char (✅) or custom emoji name (Dno)
 * @returns {'yes'|'maybe'|'no'|null}
 */
function classifyReaction(showKey, emojiName) {
  const { yes, maybe, no } = _requireShow(showKey).emojis;
  if (yes.some(e => e.name === emojiName))   return 'yes';
  if (maybe.some(e => e.name === emojiName)) return 'maybe';
  if (no.some(e => e.name === emojiName))    return 'no';
  return _GLOBAL_EMOJI_STATUS.get(emojiName) ?? null;
}

/** Discord server role name for a display role name within a show. */
function getDiscordRoleName(showKey, roleName) {
  return _requireShow(showKey).discordRoles?.[roleName] ?? roleName;
}

/**
 * Compute role coverage for a set of ✅ reactors on a custom game post.
 * Shared by fill detection (rsvp.js checkFilled) and reminder targeting
 * (scheduler.js runCustomGameReminders) — the only callers that need this logic.
 *
 * @param {import('discord.js').Guild}      guild
 * @param {import('discord.js').Collection} yesUsers  Non-bot users who reacted ✅
 * @param {string} showKey
 * @returns {Promise<{
 *   isFilled:     boolean,
 *   cast:         Array<{ userId: string, role: string }>,
 *   missingRoles: string[]  display role names (keys of discordRoles) not yet covered
 * }>}
 */
async function getRoleCoverage(guild, yesUsers, showKey) {
  const config = _requireShow(showKey);
  const cast   = [];

  if (config.autoRole) {
    for (const [id] of yesUsers) cast.push({ userId: id, role: config.autoRole });
    return { isFilled: yesUsers.size > 0, cast, missingRoles: [] };
  }

  if (config.discordRoles) {
    const covered = Object.fromEntries(
      Object.keys(config.discordRoles).map(r => [r, false])
    );

    for (const [id] of yesUsers) {
      const roleStr = await getShowRole(guild, id, showKey);
      if (roleStr) {
        cast.push({ userId: id, role: roleStr });
        for (const part of roleStr.split('/')) {
          if (part in covered) covered[part] = true;
        }
      }
    }

    const missingRoles = Object.entries(covered)
      .filter(([, ok]) => !ok)
      .map(([name]) => name);

    return { isFilled: missingRoles.length === 0, cast, missingRoles };
  }

  // No role config — any yes = filled
  for (const [id] of yesUsers) cast.push({ userId: id, role: null });
  return { isFilled: yesUsers.size > 0, cast, missingRoles: [] };
}

/**
 * Slash command choices for all shows.
 * Pre-computed — spread directly into .addChoices(...SHOW_CHOICES).
 */
const SHOW_CHOICES = Object.entries(SHOWS).map(([value, config]) => ({
  name:  config.label,
  value,
}));

/**
 * Slash command choices for check-in eligible shows only (excludes MFB).
 * Pre-computed — spread directly into .addChoices(...CHECKIN_SHOW_CHOICES).
 */
const CHECKIN_SHOW_CHOICES = Object.entries(SHOWS)
  .filter(([, config]) => !!config.checkin)
  .map(([value, config]) => ({ name: config.label, value }));

module.exports = {
  // Pre-computed slash command choice arrays
  SHOW_CHOICES,
  CHECKIN_SHOW_CHOICES,
  // Show registry helpers
  showKeys,
  showLabel,
  showPrefix,
  hasCheckin,
  checkinConfig,
  hasRoleTracking,
  showAutoRole,
  showRoleGroups,
  showCharacters,
  showEmojis,
  classifyReaction,
  getDiscordRoleName,
  getRoleCoverage,
  // Emoji helpers
  allEmojisForShow,
  emojiDisplay,
  reactWith,
  getShowRole,
  ALL_SHOW_EMOJI_NAMES,
  // Exported for testing
  validateShows,
};
