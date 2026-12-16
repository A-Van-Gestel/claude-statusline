/**
 * Renders statusline.cjs in a child process per frame, against a throwaway
 * config dir and a pinned clock. Run with `node --test`.
 */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { beforeEach, afterEach, test } = require('node:test');

const SCRIPT = path.join(__dirname, '..', 'statusline.cjs');
const CLOCK = path.join(__dirname, 'fake-clock.cjs');
const BUSY = path.join(__dirname, 'busy-read.cjs');
const T0 = 2_000_000_000;

let dir;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-test-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const CALLER_ENV = ['STATUSLINE_STATE_FILE', 'STATUSLINE_DEBUG_LOG', 'COLUMNS',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT'];

/** The child's env, without any caller variable that changes the output or points at a live file. */
function testEnv(extra) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir, ...extra };
  for (const key of CALLER_ENV) {
    if (!extra || !(key in extra)) delete env[key];
  }
  return env;
}

/** Renders one frame at [now] and returns the cache segment, ANSI stripped. */
function cache(now, promptCache) {
  const payload = { session_id: 's1', context_window: { used_percentage: 10 } };
  if (promptCache) payload.prompt_cache = promptCache;
  const result = spawnSync(process.execPath, ['--require', CLOCK, SCRIPT], {
    input: JSON.stringify(payload),
    env: testEnv({ STATUSLINE_TEST_NOW: String(now) }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const plain = result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
  const match = plain.match(/· cache (.{7}(?: ↻)?)/);
  return match ? match[1] : null;
}

/**
 * Renders [sid] with a 5h reading of [pct] (none when undefined) and returns
 * the shown 5h plus the one stored in the [account] slot.
 */
function fiveHour(sid, pct, { resetsAt = T0 + 3600, env = {}, account = 'default' } = {}) {
  const payload = { session_id: sid };
  if (pct !== undefined) payload.rate_limits = { five_hour: { used_percentage: pct, resets_at: resetsAt } };
  const result = spawnSync(process.execPath, ['--require', CLOCK, SCRIPT], {
    input: JSON.stringify(payload),
    env: testEnv({ STATUSLINE_TEST_NOW: String(T0), ...env }),
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const shown = result.stdout.replace(/\x1b\[[0-9;]*m/g, '').match(/5h \S+ +(\S+)%/)[1];
  return { shown, stored: storedFiveHour(env.STATUSLINE_STATE_FILE, account) };
}

function storedFiveHour(file = path.join(dir, '.statusline-state.json'), account = 'default') {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).accounts[account].five_hour.used_percentage;
  } catch {
    return null;
  }
}

/** A config dir logged in as [account], standing in for one OS's ~/.claude. */
function configDir(name, account) {
  const config = path.join(dir, name);
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: account } }));
  return config;
}

/** A 5m-tier reading whose expiry was last renewed at [renewedAt]. */
function fiveMinute(renewedAt, requests) {
  return { caching_observed: true, warm: true, ttl: '5m', expires_at: renewedAt + 300, requests };
}

function writeJson(name, value) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

/** Renders a context reading and returns the text between the ctx percentage and the next separator. */
function context(total, pct, { size = 1_000_000, env = {}, model = 'claude-opus-5-5' } = {}) {
  const result = spawnSync(process.execPath, ['--require', CLOCK, SCRIPT], {
    input: JSON.stringify({
      session_id: 's1',
      model: { id: model, display_name: 'Opus 5.5' },
      workspace: { project_dir: path.join(dir, 'project') },
      context_window: { total_input_tokens: total, context_window_size: size, used_percentage: pct },
    }),
    env: testEnv({ STATUSLINE_TEST_NOW: String(T0), ...env }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.replace(/\x1b\[[0-9;]*m/g, '').match(/ctx \S+ +\S+%(.*?) +│/)[1].trim();
}

/** Saves [window] for Opus 5.5, as /autocompact does. */
function saveWindow(window, file = 'settings.json') {
  writeJson(file, { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: window } } });
}

function setWindow(minutes) {
  const flags = { cachedGrowthBookFeatures: { tengu_sequential_cloud: { activityWindowMinutes: minutes } } };
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(flags));
}

test('a 1h reading without touches counts down its own expiry', () => {
  assert.equal(cache(T0, { caching_observed: true, warm: true, ttl: '1h', expires_at: T0 + 3600, requests: 1 }), ' 1h 00m');
  assert.equal(cache(T0 + 600, { caching_observed: true, warm: true, ttl: '1h', expires_at: T0 + 3600, requests: 1 }), ' 0h 50m');
});

test('a 5m reading before any touch counts down the plain TTL', () => {
  assert.equal(cache(T0, fiveMinute(T0, 1)), ' 5m 00s');
  assert.equal(cache(T0 + 20, fiveMinute(T0, 1)), ' 4m 40s');
});

test('touches switch to the countdown until the cache is cold after the window', () => {
  cache(T0, fiveMinute(T0, 1));
  assert.equal(cache(T0 + 30, fiveMinute(T0 + 30, 1)), ' 1h 04m ↻');
  // A frame between touches keeps the estimate rather than jumping back.
  assert.equal(cache(T0 + 50, fiveMinute(T0 + 30, 1)), ' 1h 04m ↻');
  assert.equal(cache(T0 + 3580, fiveMinute(T0 + 3580, 1)), ' 5m 20s ↻');
});

test('the window comes from the cached keepalive flag', () => {
  setWindow(10);
  cache(T0, fiveMinute(T0, 1));
  assert.equal(cache(T0 + 30, fiveMinute(T0 + 30, 1)), ' 0h 14m ↻');
});

test('a new request restarts the window', () => {
  cache(T0, fiveMinute(T0, 1));
  cache(T0 + 30, fiveMinute(T0 + 30, 1));
  cache(T0 + 1800, fiveMinute(T0 + 1800, 2));
  assert.equal(cache(T0 + 1830, fiveMinute(T0 + 1830, 2)), ' 1h 04m ↻');
});

test('without a touch for long, the icon drops and the plain expiry shows', () => {
  cache(T0, fiveMinute(T0, 1));
  cache(T0 + 30, fiveMinute(T0 + 30, 1));
  assert.equal(cache(T0 + 200, fiveMinute(T0 + 30, 1)), ' 2m 10s');
});

test('touches past the estimated window fall back to the live expiry', () => {
  cache(T0, fiveMinute(T0, 1));
  cache(T0 + 30, fiveMinute(T0 + 30, 1));
  assert.equal(cache(T0 + 3630, fiveMinute(T0 + 3630, 1)), ' 5m 00s ↻');
});

test('an evicted cache reads COLD and is not mistaken for a touch', () => {
  cache(T0, fiveMinute(T0, 1));
  assert.equal(cache(T0 + 400, { caching_observed: true, warm: false, ttl: '5m', expires_at: null, requests: 1 }), '   COLD');
  assert.equal(cache(T0 + 430, { caching_observed: true, warm: false, ttl: '5m', expires_at: null, requests: 1 }), '   COLD');
  assert.equal(cache(T0 + 460), '   COLD');
});

test('a resumed frame without a reading bridges the stored estimate', () => {
  cache(T0, fiveMinute(T0, 1));
  cache(T0 + 30, fiveMinute(T0 + 30, 1));
  assert.equal(cache(T0 + 60), ' 1h 04m ↻');
});

test('an idle session with an older reading shows and keeps the newer stored one', () => {
  fiveHour('active', 77);
  assert.deepEqual(fiveHour('idle', 70), { shown: '77', stored: 77 });
  assert.deepEqual(fiveHour('fresh', undefined), { shown: '77', stored: 77 });
});

test('a higher live reading in the same window replaces the stored one', () => {
  fiveHour('idle', 70);
  assert.deepEqual(fiveHour('active', 77), { shown: '77', stored: 77 });
});

test('a later window beats a higher reading from an earlier one', () => {
  fiveHour('old', 90, { resetsAt: T0 + 60 });
  assert.deepEqual(fiveHour('new', 5, { resetsAt: T0 + 18000 }), { shown: '5', stored: 5 });
  assert.deepEqual(fiveHour('old', 90, { resetsAt: T0 + 60 }), { shown: '5', stored: 5 });
});

test('two config dirs on one account share readings through a moved state file', () => {
  const shared = path.join(dir, 'shared.json');
  const windows = { CLAUDE_CONFIG_DIR: configDir('windows', 'acct-1'), STATUSLINE_STATE_FILE: shared };
  const wsl = { CLAUDE_CONFIG_DIR: configDir('wsl', 'acct-1'), STATUSLINE_STATE_FILE: shared };
  fiveHour('windows', 77, { env: windows, account: 'acct-1' });
  assert.deepEqual(fiveHour('wsl', 70, { env: wsl, account: 'acct-1' }), { shown: '77', stored: 77 });
  assert.equal(fs.existsSync(path.join(dir, '.statusline-state.json')), false);
});

test('a different account keeps its own readings in the shared file', () => {
  const shared = path.join(dir, 'shared.json');
  const windows = { CLAUDE_CONFIG_DIR: configDir('windows', 'acct-1'), STATUSLINE_STATE_FILE: shared };
  const wsl = { CLAUDE_CONFIG_DIR: configDir('wsl', 'acct-2'), STATUSLINE_STATE_FILE: shared };
  fiveHour('windows', 77, { env: windows, account: 'acct-1' });
  assert.deepEqual(fiveHour('wsl', 20, { env: wsl, account: 'acct-2' }), { shown: '20', stored: 20 });
  assert.deepEqual(fiveHour('wsl-idle', undefined, { env: wsl, account: 'acct-2' }), { shown: '20', stored: 20 });
  assert.deepEqual(fiveHour('windows', 77, { env: windows, account: 'acct-1' }), { shown: '77', stored: 77 });
});

test('an account whose windows have all reset is dropped from the file', () => {
  const shared = path.join(dir, 'shared.json');
  const gone = { CLAUDE_CONFIG_DIR: configDir('gone', 'acct-gone'), STATUSLINE_STATE_FILE: shared };
  const here = { CLAUDE_CONFIG_DIR: configDir('here', 'acct-here'), STATUSLINE_STATE_FILE: shared };
  fiveHour('old', 50, { env: gone, resetsAt: T0 - 60, account: 'acct-gone' });
  fiveHour('new', 10, { env: here, account: 'acct-here' });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(shared, 'utf8')).accounts), ['acct-here']);
});

test('a relative state-file override is ignored for the default path', () => {
  assert.deepEqual(fiveHour('s1', 40, { env: { STATUSLINE_STATE_FILE: 'relative.json' } }).shown, '40');
  assert.equal(storedFiveHour(), 40);
});

test('the caller\'s state-file override never reaches a test that did not set it', () => {
  const live = path.join(dir, 'live.json');
  process.env.STATUSLINE_STATE_FILE = live;
  try {
    fiveHour('s1', 40);
  } finally {
    delete process.env.STATUSLINE_STATE_FILE;
  }
  assert.equal(fs.existsSync(live), false);
});

test('a state file that cannot be read is not overwritten', () => {
  const file = path.join(dir, '.statusline-state.json');
  const state = JSON.stringify({ accounts: {}, cache: { other: { expires_at: T0 + 300, ttl: 300 } } });
  fs.writeFileSync(file, state);
  const result = spawnSync(process.execPath, ['--require', CLOCK, '--require', BUSY, SCRIPT], {
    input: JSON.stringify({ session_id: 's1', rate_limits: { five_hour: { used_percentage: 40, resets_at: T0 + 3600 } } }),
    env: testEnv({ STATUSLINE_TEST_NOW: String(T0) }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.replace(/\x1b\[[0-9;]*m/g, ''), /5h \S+ +40%/);
  assert.equal(fs.readFileSync(file, 'utf8'), state);
});

test('a debug log gets one line per payload, and only at an absolute path', () => {
  const log = path.join(dir, 'payloads.jsonl');
  fiveHour('s1', 40, { env: { STATUSLINE_DEBUG_LOG: log } });
  fiveHour('s1', 41, { env: { STATUSLINE_DEBUG_LOG: log } });
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.payload.rate_limits.five_hour.used_percentage), [40, 41]);
  fiveHour('s1', 42, { env: { STATUSLINE_DEBUG_LOG: 'relative.jsonl' } });
  assert.equal(fs.existsSync(path.join(dir, 'relative.jsonl')), false);
});

test('a corrupt state file is replaced on the next write', () => {
  fs.writeFileSync(path.join(dir, '.statusline-state.json'), '{not json');
  assert.deepEqual(fiveHour('s1', 40), { shown: '40', stored: 40 });
});

test('token counts are compact, padded and never read 1000k', () => {
  saveWindow(1_000_000);
  assert.equal(context(472_300, 47), '(472k / 1M)');
  assert.equal(context(47_000, 5), '( 47k / 1M)');
  assert.equal(context(850, 0), '( 850 / 1M)');
  assert.equal(context(999_499, 100), '(999k / 1M)');
  assert.equal(context(999_500, 100), '(  1M / 1M)');
  assert.equal(context(1_240_000, 62, { size: 2_000_000, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2M' } }), '(1.2M / 2M)');
});

test('an unmeasured context shows the window without a count', () => {
  saveWindow(500_000);
  assert.equal(context(0, null), '(  -- / 500k)');
});

test('a payload without a window size shows no counts', () => {
  assert.equal(context(1000, 10, { size: null }), '');
});

test('the maximum is the window saved for the model, else the one for every model', () => {
  writeJson('settings.json', { autoCompactWindow: 300_000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 500_000 } } });
  assert.equal(context(235_000, 47), '(235k / 500k)');
  assert.equal(context(235_000, 47, { model: 'claude-opus-5-5[1m]' }), '(235k / 500k)');
  assert.equal(context(141_000, 47, { model: 'claude-sonnet-5-5' }), '(141k / 300k)');
});

test('project settings beat user settings, and the env variable beats both', () => {
  saveWindow(1_000_000);
  saveWindow(500_000, 'project/.claude/settings.json');
  assert.equal(context(0, null), '(  -- / 500k)');
  saveWindow(600_000, 'project/.claude/settings.local.json');
  assert.equal(context(0, null), '(  -- / 600k)');
  assert.equal(context(0, null, { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200k' } }), '(  -- / 200k)');
  assert.equal(context(0, null, { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'lots' } }), '(  -- / 600k)');
});

test('without a saved window a 1M model uses the 400k default', () => {
  assert.equal(context(188_000, 47), '(188k / 400k)');
  saveWindow('auto');
  assert.equal(context(188_000, 47), '(188k / 400k)');
});

test('the maximum never exceeds the context size', () => {
  saveWindow(1_000_000);
  assert.equal(context(94_000, 47, { size: 200_000 }), '( 94k / 200k)');
});

test('with auto-compaction off the maximum is the context size', () => {
  writeJson('settings.json', { autoCompactEnabled: false, autoCompactWindow: 500_000 });
  assert.equal(context(0, null), '(  -- / 1M)');
  saveWindow(500_000);
  assert.equal(context(0, null, { env: { DISABLE_AUTO_COMPACT: '1' } }), '(  -- / 1M)');
});

test('a percentage that contradicts the saved window wins', () => {
  // A resumed session on "auto" runs at 1M; --autocompact 500k overrides a saved 1M.
  assert.equal(context(450_000, 45), '(450k / 1M)');
  saveWindow(1_000_000);
  assert.equal(context(235_000, 47), '(235k / 500k)');
});

test('a context past its window keeps that window', () => {
  saveWindow(400_000);
  assert.equal(context(430_000, 100), '(430k / 400k)');
  assert.equal(context(430_000, 108), '(430k / 400k)');
});

test('the settings file can hide the counts, and a broken one keeps the defaults', () => {
  saveWindow(1_000_000);
  writeJson('statusline-settings.json', { showContextTokens: false });
  assert.equal(context(472_000, 47), '');
  for (const broken of ['{not json', 'null', '{"showContextTokens":"no"}']) {
    writeJson('statusline-settings.json', broken);
    assert.equal(context(472_000, 47), '(472k / 1M)');
  }
});

test('the counts give way when the terminal is too narrow', () => {
  saveWindow(1_000_000);
  assert.equal(context(472_000, 47, { env: { COLUMNS: '200' } }), '(472k / 1M)');
  assert.equal(context(472_000, 47, { env: { COLUMNS: '80' } }), '');
});

test('the settings file turns the debug log on, and the env variable redirects it', () => {
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0);
  const standard = path.join(dir, 'statusline-debug.jsonl');
  const custom = path.join(dir, 'custom.jsonl');
  const fromEnv = path.join(dir, 'env.jsonl');
  writeJson('statusline-settings.json', { debugLog: false });
  fiveHour('s1', 40);
  assert.equal(lines(standard), 0);
  writeJson('statusline-settings.json', { debugLog: true });
  fiveHour('s1', 40);
  fiveHour('s1', 40, { env: { STATUSLINE_DEBUG_LOG: fromEnv } });
  writeJson('statusline-settings.json', { debugLog: custom });
  fiveHour('s1', 40);
  assert.deepEqual([standard, custom, fromEnv].map(lines), [1, 1, 1]);
});
