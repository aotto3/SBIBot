const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const db = require('../lib/db');
const { buildCancelledGamePost } = require('../lib/coverage');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('cancel-custom-game')
    .setDescription('Cancel a custom game availability post and delete it from the channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addIntegerOption(opt =>
      opt.setName('game_id')
        .setDescription('Game ID (shown on the post itself, or in the bot reply when created)')
        .setRequired(true)
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const gameId = interaction.options.getInteger('game_id');
    const game   = db.getCustomGameById(gameId);

    if (!game) {
      return interaction.editReply(`No custom game found with ID \`${gameId}\`.`);
    }

    // Only a genuinely confirmed (or already-cancelled) game is closed. A filled-but-
    // unconfirmed game must still be cancellable — deactivateCustomGame sets confirmed_at,
    // so this guard also catches a game that was already cancelled.
    if (game.confirmed_at) {
      return interaction.editReply(`Custom game \`${gameId}\` is already closed (confirmed or cancelled).`);
    }

    const wasFilled = !!game.filled_at;
    db.deactivateCustomGame(gameId);

    // A filled game had cast react ✅ — keep the post, edited to a cancelled notice, so
    // responders see the outcome. An unfilled game (no reactions) is simply deleted.
    let postNote = 'post deleted';
    if (game.channel_id && game.message_id) {
      try {
        const channel = await interaction.client.channels.fetch(game.channel_id);
        const message = await channel.messages.fetch(game.message_id);
        if (wasFilled) {
          await message.edit({ content: buildCancelledGamePost(message.content, '❌ **Cancelled**'), components: [] });
          postNote = 'post updated';
        } else {
          await message.delete();
        }
      } catch (err) {
        console.error(`[cancel-custom-game] Failed to update post for game ${gameId}:`, err.message);
      }
    }

    await interaction.editReply(`✅ Custom game \`${gameId}\` cancelled and ${postNote}.`);
  },
};
