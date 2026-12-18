const fs = require('fs');
const path = require('path');

const configPath = path.resolve(__dirname, '../config.json');
const exampleConfigPath = path.resolve(__dirname, '../config.example.json');
let tempConfigCreated = false;
if (!fs.existsSync(configPath) && fs.existsSync(exampleConfigPath)) {
  fs.copyFileSync(exampleConfigPath, configPath);
  tempConfigCreated = true;
}

const assert = require('assert');
const { AttachmentBuilder } = require('discord.js');
const RedisCache = require('../structures/cache');

async function runTests() {
  console.log('--- Starting Attachment Cache Test Suite ---');

  // Create an in-memory mock Redis client to test RedisCache methods without external dependencies
  const memoryStore = new Map();
  const mockRedisClient = {
    async set(key, value, options) {
      memoryStore.set(key, { value, options });
      return 'OK';
    },
    async get(optionsOrKey, keyMaybe) {
      const key = keyMaybe || optionsOrKey;
      const entry = memoryStore.get(key);
      if (!entry) return null;
      return entry.value;
    },
    async exists(key) {
      return memoryStore.has(key) ? 1 : 0;
    },
    async incr(key) {
      const entry = memoryStore.get(key);
      const current = parseInt((entry && entry.value) || '0', 10);
      memoryStore.set(key, { value: String(current + 1) });
      return current + 1;
    }
  };

  const cache = new RedisCache();
  cache.client = mockRedisClient;

  // Test 1: Binary Buffer Roundtrip & Fidelity
  console.log('Test 1: Binary Buffer fidelity in cacheAttachment & getAttachment');
  const sampleBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7f]);
  await cache.cacheAttachment('att_123', sampleBinary, 86400);

  const storedEntry = memoryStore.get('attachment:att_123');
  assert(storedEntry, 'Key attachment:att_123 should exist in store');
  assert.strictEqual(storedEntry.options.EX, 86400, 'TTL should match 86400 seconds');

  const retrieved = await cache.getAttachment('att_123');
  assert(Buffer.isBuffer(retrieved), 'Retrieved value should be a Buffer');
  assert.strictEqual(Buffer.compare(retrieved, sampleBinary), 0, 'Retrieved buffer should match original exactly');
  console.log('✓ Binary Buffer roundtrip passed.');

  // Test 2: hasAttachment checks
  console.log('\nTest 2: hasAttachment verification');
  assert.strictEqual(await cache.hasAttachment('att_123'), true, 'Should return true for existing attachment');
  assert.strictEqual(await cache.hasAttachment('non_existent'), false, 'Should return false for non-existent attachment');
  console.log('✓ hasAttachment passed.');

  // Test 3: getAttachmentFiles with cached and uncached attachments
  console.log('\nTest 3: getAttachmentFiles functionality');
  const testAttachments = [
    { id: 'att_123', name: 'photo.png', url: 'https://cdn.discordapp.com/attachments/photo.png' },
    { id: 'att_456', name: 'missing.png', url: 'https://cdn.discordapp.com/attachments/missing.png' }
  ];

  const result = await cache.getAttachmentFiles(testAttachments);
  assert.strictEqual(result.files.length, 1, 'Should resolve 1 cached file');
  assert(result.files[0] instanceof AttachmentBuilder, 'Result should be an AttachmentBuilder');
  assert.strictEqual(result.files[0].name, 'photo.png', 'AttachmentBuilder name should match');
  assert(result.extraContent.includes('missing.png'), 'Uncached file should be reported in extraContent');
  assert(result.extraContent.includes('*(File not cached or expired)*'), 'Notice should be included for uncached file');
  console.log('✓ getAttachmentFiles passed.');

  // Test 4: Payload size and count limits in getAttachmentFiles
  console.log('\nTest 4: Payload limits in getAttachmentFiles');
  // Create an attachment that exceeds the 24MB payload ceiling
  const hugeBuffer = Buffer.alloc(25 * 1024 * 1024);
  await cache.cacheAttachment('att_huge', hugeBuffer, 86400);

  const payloadResult = await cache.getAttachmentFiles([
    { id: 'att_huge', name: 'huge.dat', url: 'https://cdn.discordapp.com/attachments/huge.dat' }
  ]);
  assert.strictEqual(payloadResult.files.length, 0, 'Oversized payload should not be included in files array');
  assert(payloadResult.extraContent.includes('Exceeded upload size/count limit'), 'Should note oversized file in extraContent');
  console.log('✓ Payload limits passed.');

  // Test 5: downloadAndCacheAttachments with size filtering and mock fetch
  console.log('\nTest 5: downloadAndCacheAttachments handles size limits and existing cache');
  let fetchCount = 0;
  const originalFetch = global.fetch;
  global.fetch = async (_url) => {
    fetchCount++;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from('dummy image content').buffer
    };
  };

  try {
    const attachmentsToDownload = [
      // Already cached from Test 1 (att_123) -> should NOT fetch
      { id: 'att_123', name: 'photo.png', url: 'https://cdn.discordapp.com/attachments/photo.png' },
      // Too large (size > 26214400) -> should NOT fetch
      { id: 'att_giant', name: 'giant.iso', size: 30 * 1024 * 1024, url: 'https://cdn.discordapp.com/attachments/giant.iso' },
      // New normal attachment -> SHOULD fetch
      { id: 'att_new', name: 'new.png', size: 1000, url: 'https://cdn.discordapp.com/attachments/new.png' }
    ];

    await cache.downloadAndCacheAttachments(attachmentsToDownload);
    assert.strictEqual(fetchCount, 1, 'Only the new, within-limit attachment should trigger fetch');
    assert(await cache.hasAttachment('att_new'), 'New attachment should be stored in cache');
    console.log('✓ downloadAndCacheAttachments passed.');
  } finally {
    global.fetch = originalFetch;
  }

  // Test 6: cacheMessage integrates attachment caching
  console.log('\nTest 6: cacheMessage integrates attachments collection');
  const mockMessage = {
    id: 'msg_999',
    author: { id: 'user_111' },
    channelId: 'chan_222',
    content: 'Check out this file',
    createdTimestamp: Date.now(),
    attachments: {
      toJSON: () => [
        { id: 'att_msg', name: 'file.txt', size: 100, url: 'https://cdn.discordapp.com/attachments/file.txt' }
      ]
    }
  };

  let msgFetchCalled = false;
  global.fetch = async (_url) => {
    msgFetchCalled = true;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from('hello world').buffer
    };
  };

  try {
    await cache.cacheMessage(mockMessage);
    const cachedMsg = await cache.getMessage('msg_999');
    assert.strictEqual(cachedMsg.content, 'Check out this file', 'Message content should be cached');
    assert.strictEqual(cachedMsg.attachments.length, 1, 'Message attachments array should be cached');
    assert.strictEqual(msgFetchCalled, true, 'Attachment should be downloaded during cacheMessage');
    assert.strictEqual(await cache.hasAttachment('att_msg'), true, 'Attachment should be present in Redis');
    console.log('✓ cacheMessage integration passed.');
  } finally {
    global.fetch = originalFetch;
  }

  // Test 7: Race condition - getAttachment awaits in-flight download
  console.log('\nTest 7: getAttachment awaits in-flight attachment download');
  let resolveSlowFetch;
  const slowBytes = Uint8Array.from([1, 2, 3, 4, 5]);
  global.fetch = () => new Promise((resolve) => {
    resolveSlowFetch = () => resolve({
      ok: true,
      status: 200,
      arrayBuffer: async () => slowBytes.buffer
    });
  });

  try {
    const downloadPromise = cache.downloadAndCacheAttachments([
      { id: 'att_slow', name: 'slow.png', size: 5, url: 'https://cdn.discordapp.com/attachments/slow.png' }
    ]);
    // Give microtasks a tick so downloadTask registers in pendingAttachmentDownloads
    await new Promise((r) => setImmediate(r));
    const getPromise = cache.getAttachment('att_slow');
    resolveSlowFetch();
    const [raceBuf] = await Promise.all([getPromise, downloadPromise]);
    assert(Buffer.isBuffer(raceBuf), 'getAttachment should return a Buffer from in-flight download');
    assert.strictEqual(Buffer.compare(raceBuf, Buffer.from(slowBytes)), 0, 'Returned buffer should match downloaded bytes');
    assert.strictEqual(cache.pendingAttachmentDownloads.size, 0, 'pendingAttachmentDownloads should clean up after completion');
    console.log('✓ In-flight download race condition test passed.');
  } finally {
    global.fetch = originalFetch;
  }

  // Test 8: cacheMessage handles Redis write failures (e.g. MISCONF) gracefully
  console.log('\nTest 8: cacheMessage handles Redis write errors gracefully');
  const failingRedisClient = {
    async set() {
      throw new Error('MISCONF Redis is configured to save RDB snapshots');
    },
    async get() {
      return null;
    },
    async exists() {
      return 0;
    }
  };
  const failingCache = new RedisCache();
  failingCache.client = failingRedisClient;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => Uint8Array.from([9, 8, 7]).buffer
  });

  try {
    await failingCache.cacheMessage({
      id: 'msg_misconf',
      author: { id: 'user_1' },
      channelId: 'chan_1',
      content: 'test',
      createdTimestamp: Date.now(),
      attachments: [{ id: 'att_misconf', name: 'img.png', size: 3, url: 'https://cdn.discordapp.com/attachments/img.png' }]
    });
    console.log('✓ cacheMessage gracefully survived Redis MISCONF errors.');
  } finally {
    global.fetch = originalFetch;
  }

  // Test 9: messageDelete attachment-only fallback & 2000-char content truncation
  console.log('\nTest 9: messageDelete attachment-only cache-miss fallback and content truncation');
  const Sacarver = require('../structures/bot');
  const botClient = Sacarver.getInstance().client;
  const sentPayloads = [];
  const origCache = botClient.cache;
  const origConfig = botClient.config;
  const origLog = botClient.log;
  const origChannelsFetch = botClient.channels.fetch.bind(botClient.channels);

  botClient.cache = cache;
  botClient.config = {
    channels: { deleteLog: 'del_chan' },
    uncachedDeleteThrottle: { threshold: 2, windowMs: 30000, quietMs: 100, maxBurstMs: 60000 }
  };
  botClient.log = { debug() {}, warn() {}, error() {}, info() {} };
  botClient.channels.fetch = async () => ({
    async send(payload) {
      sentPayloads.push(payload);
    }
  });

  try {
    const messageDelete = require('../events/messageDelete');
    // Case A: Attachment-only message not cached in Redis, but present in discord.js cache (!partial)
    const cachedAttMap = new Map([
      ['att_123', { id: 'att_123', name: 'photo.png', url: 'https://cdn.discordapp.com/attachments/photo.png' }]
    ]);
    await messageDelete.execute({
      id: 'uncached_msg_att_only',
      partial: false,
      content: '',
      author: { id: 'user_42', bot: false },
      channelId: 'chan_42',
      attachments: cachedAttMap
    });
    assert.strictEqual(sentPayloads.length, 1, 'Delete log should be sent');
    const fieldsA = sentPayloads[0].embeds[0].data.fields;
    const hadAttField = fieldsA.find((f) => f.name === 'Had Attachments');
    const textField = fieldsA.find((f) => f.name === 'Message Text');
    assert.strictEqual(hadAttField.value, 'Yes', 'Attachment-only fallback should detect Had Attachments = Yes');
    assert.strictEqual(textField.value, '`Blank`', 'Attachment-only fallback should display `Blank` instead of `Message not cached`');
    assert.strictEqual(sentPayloads[0].files.length, 1, 'Cached attachment file should still be attached');

    // Case B: 10 long uncached attachment URLs must be truncated to <= 2000 chars
    const longAttachments = Array.from({ length: 10 }, (_, idx) => ({
      id: `missing_long_${idx}`,
      name: `image_${idx}.png`,
      url: `https://cdn.discordapp.com/attachments/123456789012345678/12345678901234567${idx}/very_long_filename_${idx}_${'a'.repeat(120)}.png?ex=6b00&is=6aff&hm=abcdef`
    }));
    await messageDelete.execute({
      id: 'uncached_msg_long_urls',
      partial: false,
      content: '',
      author: { id: 'user_42', bot: false },
      channelId: 'chan_42',
      attachments: longAttachments
    });
    assert.strictEqual(sentPayloads.length, 2, 'Second delete log should be sent');
    assert(sentPayloads[1].content.length <= 2000, `Delete log content must be <= 2000 chars (got ${sentPayloads[1].content.length})`);
    assert(sentPayloads[1].content.endsWith('...'), 'Truncated content should end with ellipsis');
    console.log('✓ messageDelete fallback and truncation tests passed.');

    // Case C: during an uncached-delete burst, cached messages must still log in full
    console.log('\nTest 10: cached deletes still log normally during an uncached-delete burst');
    sentPayloads.length = 0;
    const uncachedDelete = (i) => messageDelete.execute({
      id: `purged_${i}`, partial: true, content: null, channelId: 'chan_purge'
    });
    for (let i = 0; i < 6; i++) await uncachedDelete(i);
    assert.strictEqual(sentPayloads.length, 2, 'Only the first `threshold` uncached deletes should log individually');

    // Redis-cached message deleted mid-burst
    await mockRedisClient.set('redis_cached_msg', JSON.stringify({
      id: 'redis_cached_msg', content: 'hello from redis', author: 'user_7', channel: 'chan_purge', attachments: []
    }));
    await messageDelete.execute({ id: 'redis_cached_msg', partial: true, content: null, channelId: 'chan_purge' });
    // discord.js-cached (non-partial) message deleted mid-burst
    await messageDelete.execute({
      id: 'djs_cached_msg', partial: false, content: 'hello from discord.js',
      author: { id: 'user_8', bot: false }, channelId: 'chan_purge', attachments: new Map()
    });
    await uncachedDelete(99);

    const textOf = (p) => p.embeds[0].data.fields.find((f) => f.name === 'Message Text').value;
    assert.strictEqual(sentPayloads.length, 4, 'Both cached deletes should log, uncached ones stay suppressed');
    assert.strictEqual(textOf(sentPayloads[2]), 'hello from redis', 'Redis-cached delete should log its content');
    assert.strictEqual(textOf(sentPayloads[3]), 'hello from discord.js', 'discord.js-cached delete should log its content');

    await new Promise((r) => setTimeout(r, 250));
    assert.strictEqual(sentPayloads.length, 5, 'One summary should be sent after the burst goes quiet');
    const summary = sentPayloads[4].embeds[0].data;
    assert.strictEqual(summary.title, 'Multiple Uncached Messages Deleted');
    assert(summary.description.includes('**5**'), 'Summary should count only the 5 suppressed uncached deletes');
    console.log('✓ Cached deletes logged normally during burst; uncached ones summarized.');
  } finally {
    botClient.cache = origCache;
    botClient.config = origConfig;
    botClient.log = origLog;
    botClient.channels.fetch = origChannelsFetch;
  }

  console.log('\n--- All Attachment Cache Tests Passed Successfully! ---');
  if (tempConfigCreated && fs.existsSync(configPath)) {
    try {
      fs.unlinkSync(configPath);
    } catch (_err) {
      // ignore
    }
  }
  process.exit(0);
}

runTests()
  .catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
