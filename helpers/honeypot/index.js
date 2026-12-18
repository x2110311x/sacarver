const { EmbedBuilder, AttachmentBuilder } = require("discord.js");
const { reactToRecentMessages } = require("../autoModReact");


async function processHoneypot(client, message, preloadedAttachment = null) {
  if (message.member.roles.cache.some((role) => role.id == client.config.roles.staff)) {
    client.log.info(`Staff member ${message.author.tag} sent message in honeypot channel, ignoring.`);
    return;
  }

  // React immediately before any other processing so chat knows it's being handled
  await reactToRecentMessages(client, message.author.id, message);

  // Capture every attachment BEFORE the message is deleted so the images survive.
  const attachedFiles = await collectAttachments(client, message, preloadedAttachment);

  var data = {
    "user": message.author.id,
    "severity": "high",
    "note": "User sent a message in the honeypot channel.",
    "message": message.content,
    "dateAdded": Math.floor(message.createdTimestamp / 1000),
    "noter": client.config.clientID,
    "DMd": false,
    "banned": false,
    "attachments": attachedFiles
  }

  // DM the user
  try {
    var dmChannel = await message.author.createDM();
    await dmChannel.send("You have been banned from `twenty one pilots` for sending a message in our honeypot channel.\nThis channel is designed to automatically combat scam messages. If you believe this was a mistake, please submit a ban appeal at https://bans.discordclique.com");
    data.DMd = true;
  } catch (err) {
    client.log.error({ message: "Failed to DM user about honeypot ban", error: err })
  }

  // Ban the user
  try {
    var member = message.member;
    await member.ban({ deleteMessageSeconds: 300, reason: 'User sent message in honeypot channel.' });
    data.banned = true;
  }
  catch (err) {
    client.log.error({ message: "Failed to ban user for honeypot detection", error: err })
  }
  try {
    await message.delete();
  } catch (err) {
    // The ban's deleteMessageSeconds may already have removed it
    client.log.warn({ message: "Failed to delete honeypot message (may already be deleted)", error: err });
  }
  try {
    await staffLog(client, data);
  } catch (err) {
    client.log.error({ message: "Failed to send honeypot staff log", error: err });
  }
  await addNote(client, data);

  if (data.banned) {
    const count = await incrementBannedCount(client);
    await updateHoneypotChannel(client, count);
  }
}

/**
 * Resolve every attachment on the message to an in-memory buffer.
 * Prefers the Redis copy made by cacheMessage (downloaded before any moderation
 * action), then ImageGuard's preloaded buffer, then a direct CDN download.
 */
async function collectAttachments(client, message, preloadedAttachment = null) {
  const attachedFiles = [];
  const attachments = message.attachments ? Array.from(message.attachments.values()) : [];
  let preloadedUsed = false;

  for (const attachment of attachments) {
    const filename = attachment.name || `honeypot_${attachment.id || message.id}.png`;
    let buffer = null;

    if (attachment.id && client.cache && typeof client.cache.getAttachment === 'function') {
      try {
        buffer = await client.cache.getAttachment(attachment.id);
      } catch (cacheErr) {
        client.log.warn({ message: `Failed to read cached honeypot attachment ${attachment.id}`, error: cacheErr });
      }
    }

    if (!buffer && !preloadedUsed && preloadedAttachment && preloadedAttachment.buffer && attachments.length === 1) {
      buffer = preloadedAttachment.buffer;
      preloadedUsed = true;
    }

    if (!buffer && attachment.url) {
      try {
        const response = await fetch(attachment.url, { signal: AbortSignal.timeout(10000) });
        if (response.ok) {
          buffer = Buffer.from(await response.arrayBuffer());
        } else {
          client.log.warn(`Failed to download honeypot attachment ${attachment.id}: HTTP ${response.status}`);
        }
      } catch (fetchErr) {
        client.log.warn({ message: "Failed to download honeypot attachment before deletion", error: fetchErr });
      }
    }

    if (buffer) {
      attachedFiles.push({ filename, buffer });
    }
  }

  // Attachments missing from message (e.g. partial message) but ImageGuard captured one
  if (attachedFiles.length === 0 && preloadedAttachment && preloadedAttachment.buffer) {
    const filename = preloadedAttachment.name || `honeypot_${message.id}.png`;
    attachedFiles.push({ filename, buffer: preloadedAttachment.buffer });
  }

  return attachedFiles;
}

async function getBannedCount(client) {
  let DB = client.DB;
  try {
    const [record] = await DB.Honeypot.findOrCreate({
      where: { ID: 1 },
      defaults: { BannedCount: 0 }
    });
    return record.BannedCount;
  } catch (err) {
    client.log.error({ message: "Failed to get honeypot banned count from DB", error: err });
    return 0;
  }
}

async function setBannedCount(client, count) {
  let DB = client.DB;
  try {
    const [record] = await DB.Honeypot.findOrCreate({
      where: { ID: 1 },
      defaults: { BannedCount: count }
    });
    record.BannedCount = count;
    await record.save();
    client.log.info(`Updated honeypot banned count in database to ${count}`);
    return record.BannedCount;
  } catch (err) {
    client.log.error({ message: "Failed to set honeypot banned count in DB", error: err });
    return count;
  }
}

async function incrementBannedCount(client) {
  let DB = client.DB;
  try {
    const [record] = await DB.Honeypot.findOrCreate({
      where: { ID: 1 },
      defaults: { BannedCount: 0 }
    });
    record.BannedCount += 1;
    await record.save();
    client.log.info(`Incremented honeypot banned count in database to ${record.BannedCount}`);
    return record.BannedCount;
  } catch (err) {
    client.log.error({ message: "Failed to increment honeypot banned count in DB", error: err });
    return 0;
  }
}

async function updateHoneypotChannel(client, count) {
  try {
    const honeypotChannel = await client.channels.fetch(client.config.channels.honeypot);
    if (honeypotChannel && typeof honeypotChannel.setTopic === 'function') {
      const newTopic = `⚠️ 🍯 DO NOT SEND MESSAGES HERE 🍯 ⚠️\n Scammers Banned: ${count}`;
      await honeypotChannel.setTopic(newTopic);
      client.log.info(`Updated honeypot channel topic to "${newTopic}"`);
    }
  } catch (err) {
    client.log.error({ message: "Failed to update honeypot channel topic", error: err });
  }
}

async function staffLog(client, data) {
  const banLogEmbed = new EmbedBuilder()
    .setColor(0xff0000)
    .setTitle("User sent message in honeypot channel")
    .setDescription(`${data.DMd ? "User was DM'd ban appeal" : "User was unable to be DM'd."}\n User ${data.banned ? "was" : "was unable to be"} automatically banned for honeypot detection.`)
    .addFields(
      { name: 'User', value: `<@${data.user}> - ${data.user}` },
      { name: 'Message Text', value: truncate(data.message || "No text content", 1024) },
      { name: 'Date banned', value: `<t:${data.dateAdded}:F>` }
    )
    .setFooter({ text: `© ${new Date().getFullYear()} x2110311x`, iconURL: client.icon || undefined });

  const banLog = await client.channels.fetch(client.config.channels.banLog);
  const scamLog = await client.channels.fetch(client.config.channels.scamLog);

  const hasFiles = data.attachments && data.attachments.length > 0;
  if (hasFiles) {
    banLogEmbed.setImage(`attachment://${data.attachments[0].filename}`);
  }
  // Build fresh AttachmentBuilders per send so each channel gets its own upload
  const buildPayload = () => {
    const payload = { embeds: [banLogEmbed] };
    if (hasFiles) {
      payload.files = data.attachments.map(a => new AttachmentBuilder(a.buffer, { name: a.filename }));
    }
    return payload;
  };

  if (data.banned) {
    await banLog.send(buildPayload());
  }
  await scamLog.send(buildPayload());
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max - 3) + "..." : text;
}

async function addNote(client, data) {
  let DB = client.DB;
  data.note += `\nUser ${data.banned ? "was" : "was unable to be"} automatically banned.`;
  try {
    await DB.Notes.create({
      "User": data.user,
      "Date": data.dateAdded,
      "Note": data.note,
      "Severity": data.severity,
      "Noter": data.noter
    });

    client.log.info("Added note to database");
  } catch (err) {

    client.log.error({ message: "Failed to insert note into database", error: err })
    return;
  }
}

module.exports = {
  processHoneypot,
  getBannedCount,
  setBannedCount,
  incrementBannedCount,
  updateHoneypotChannel
}