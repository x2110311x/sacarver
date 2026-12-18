const assert = require('assert');
const { ActivityType } = require('discord.js');
const { getVersion } = require('../helpers/version');
const { updateMemberCountStatus } = require('../helpers/status');
const { analyzeText } = require('../helpers/imageGuard/heuristics');
const { UncachedDeleteThrottle, buildSummaryEmbed } = require('../helpers/uncachedDeleteThrottle');

async function runTests() {
  console.log('--- Starting Helper Functions Test Suite ---');

  // 1. Version helper tests
  console.log('\nTest 1: helpers/version.js');
  const originalCommit = process.env.GIT_COMMIT;
  try {
    process.env.GIT_COMMIT = 'test-sha-1234';
    const versionFromEnv = getVersion();
    assert.strictEqual(versionFromEnv, 'test-sha-1234', 'getVersion should respect GIT_COMMIT environment variable');

    delete process.env.GIT_COMMIT;
    const versionDynamic = getVersion();
    assert(typeof versionDynamic === 'string' && versionDynamic.length > 0, 'getVersion should return a string');
    console.log(`✓ getVersion passed (returned: "${versionDynamic}").`);
  } finally {
    if (originalCommit !== undefined) {
      process.env.GIT_COMMIT = originalCommit;
    } else {
      delete process.env.GIT_COMMIT;
    }
  }

  // 2. Status helper tests
  console.log('\nTest 2: helpers/status.js');
  let activitySet = null;
  let activityOptions = null;
  const mockClient = {
    config: { guildID: 'mock_guild_123' },
    user: {
      setActivity(name, options) {
        activitySet = name;
        activityOptions = options;
      }
    },
    guilds: {
      async fetch(id) {
        if (id === 'mock_guild_123') {
          return { memberCount: 42000 };
        }
        if (id === 'error_guild') {
          throw new Error('Guild fetch error');
        }
        return null;
      }
    },
    log: {
      debug() {},
      error() {}
    }
  };

  await updateMemberCountStatus(mockClient);
  assert.strictEqual(activitySet, '42000 members', 'Status activity should be formatted with member count');
  assert.strictEqual(activityOptions && activityOptions.type, ActivityType.Watching, 'Status activity should be Watching');
  console.log('✓ updateMemberCountStatus sets Watching status.');

  // Error resilience test
  activitySet = null;
  await assert.doesNotReject(
    async () => {
      await updateMemberCountStatus(mockClient, 'error_guild');
    },
    'updateMemberCountStatus should handle fetch errors without throwing'
  );
  assert.strictEqual(activitySet, null, 'Activity should not be set on fetch failure');
  console.log('✓ updateMemberCountStatus handles errors gracefully.');

  // 3. Heuristics edge case tests
  console.log('\nTest 3: helpers/imageGuard/heuristics.js edge cases');
  
  // Empty or invalid input
  const emptyResult = analyzeText('');
  assert.strictEqual(emptyResult.isScam, false, 'Empty text should not flag as scam');

  // Case insensitivity
  const uppercaseScam = analyzeText('FREE DISCORD NITRO AT DISCORD-GIFT.COM');
  assert.strictEqual(uppercaseScam.isScam, true, 'Uppercase scam phrases should be detected');

  // Benign messages with links
  const benignUrl = analyzeText('Check out the new music video on https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.strictEqual(benignUrl.isScam, false, 'Standard YouTube URLs should not be flagged as scams');

  const benignSpotify = analyzeText('Listening to Clancy album on https://open.spotify.com/album/123');
  assert.strictEqual(benignSpotify.isScam, false, 'Standard Spotify links should not be flagged as scams');

  console.log('✓ Heuristic edge cases and false-positive checks passed.');

  // 4. Uncached delete throttle
  console.log('\nTest 4: helpers/uncachedDeleteThrottle.js');
  let fakeNow = 1_000_000;
  const flushed = [];
  const throttle = new UncachedDeleteThrottle({
    threshold: 3, windowMs: 10000, quietMs: 50, maxBurstMs: 60000,
    now: () => fakeNow,
    onFlush: (s) => { flushed.push(s); }
  });

  // Under threshold: all logged individually
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(throttle.record({ channelId: 'c1' }), true, 'Deletes under threshold should log individually');
  }
  // Over threshold: suppressed and tallied
  assert.strictEqual(throttle.record({ channelId: 'c1', authorId: 'u1' }), false, 'Delete past threshold should be suppressed');
  assert.strictEqual(throttle.record({ channelId: 'c2', authorId: 'u1' }), false);
  assert.strictEqual(throttle.record({ channelId: 'c1' }), false);
  assert.strictEqual(flushed.length, 0, 'Summary should wait for quiet period');

  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(flushed.length, 1, 'Summary should flush after quiet period');
  assert.strictEqual(flushed[0].count, 3, 'Summary should count only suppressed deletes');
  assert.deepStrictEqual(flushed[0].channels, [['c1', 2], ['c2', 1]], 'Channels should be tallied and sorted');
  assert.deepStrictEqual(flushed[0].authors, [['u1', 2]], 'Known authors should be tallied');
  const embed = buildSummaryEmbed(flushed[0]);
  assert(embed.data.description.includes('**3**'), 'Summary embed should include the count');

  // Window still full right after a burst -> new deletes go straight into a new burst
  assert.strictEqual(throttle.record({ channelId: 'c1' }), false, 'Still within window after burst, should keep suppressing');
  await throttle.flush();
  assert.strictEqual(flushed.length, 2);

  // After the window expires, individual logging resumes
  fakeNow += 20000;
  assert.strictEqual(throttle.record({ channelId: 'c1' }), true, 'Individual logging should resume after window expires');

  // Long-running burst flushes periodically even without a quiet period
  const longFlushed = [];
  let t = 0;
  const longThrottle = new UncachedDeleteThrottle({
    threshold: 1, windowMs: 1e9, quietMs: 1e6, maxBurstMs: 1000,
    now: () => t, onFlush: (s) => { longFlushed.push(s); }
  });
  longThrottle.record({});
  for (let i = 0; i < 30; i++) { t += 100; longThrottle.record({}); }
  assert(longFlushed.length >= 2, 'Long bursts should flush at least every maxBurstMs');
  await longThrottle.flush();
  const totalSuppressed = longFlushed.reduce((a, s) => a + s.count, 0);
  assert.strictEqual(totalSuppressed, 30, 'No suppressed deletes should be lost across periodic flushes');
  console.log('✓ Uncached delete throttle passed.');

  console.log('\n--- All Helper Function Tests Passed ---');
}

if (require.main === module) {
  runTests().catch(err => {
    console.error('Helper functions test failed:', err);
    process.exit(1);
  });
}

module.exports = runTests;
