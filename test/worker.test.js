// Drives the worker through its public handlers with a fake clock and fetch.
// Nothing here touches the network or Slack.

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/index.js';

const SECRET = 'test-signing-secret';
const WEBHOOK = 'https://hooks.slack.test/webhook';
const RESPONSE_URL = 'https://hooks.slack.test/response';

const env = {
  MISSION_PEAK_SUMMIT_LAT: '1',
  MISSION_PEAK_SUMMIT_LON: '1',
  MISSION_PEAK_SUMMIT_ELEVATION: '767',
  TRAILHEAD_LAT: '2',
  TRAILHEAD_LON: '2',
  TRAILHEAD_ELEVATION: '115',
  SLACK_WEBHOOK_URL: WEBHOOK,
  SLACK_SIGNING_SECRET: SECRET,
};

// Monday Jan 12 2026 in Pacific time; every report should be about Tuesday 13th.
const MONDAY_NOON_PT = Date.parse('2026-01-12T20:00:00Z');
const CRON_TIME = Date.parse('2026-01-13T03:00:00Z'); // Monday 7pm PT
const DAYS = ['2026-01-12', '2026-01-13', '2026-01-14', '2026-01-15'];
const TUESDAY = '2026-01-13';

let conditions;
let sent;
let intercept;
let pending;
const ctx = { waitUntil: (promise) => pending.push(promise) };

const json = (data) => new Response(JSON.stringify(data), { status: 200 });

function hourly(valueAt) {
  const time = [];
  const values = [];
  for (const day of DAYS) {
    for (let hour = 0; hour < 24; hour++) {
      time.push(`${day}T${String(hour).padStart(2, '0')}:00`);
      values.push(valueAt(day, hour));
    }
  }
  return { time, values };
}

function weatherResponse(url) {
  const summit = url.searchParams.get('elevation') === env.MISSION_PEAK_SUMMIT_ELEVATION;
  const temp = summit ? conditions.summitTemp : conditions.baseTemp;
  const series = (value) =>
    hourly((day, hour) => (typeof value === 'function' ? value(day, hour) : value)).values;
  return json({
    hourly: {
      time: hourly(() => 0).time,
      temperature_2m: series(temp),
      relative_humidity_2m: series(80),
      wind_speed_10m: series(conditions.wind),
      wind_direction_10m: series(conditions.windDirection),
      cloud_cover: series(10),
      cloud_cover_low: series(10),
      cloud_cover_mid: series(20),
      cloud_cover_high: series(30),
      precipitation_probability: series(conditions.rain),
      shortwave_radiation: series(0),
    },
    daily: { time: DAYS, sunrise: DAYS.map((day) => `${day}T${conditions.sunrise(day)}`) },
  });
}

async function fakeFetch(input, init) {
  const url = new URL(input);
  const override = await intercept?.(url);
  if (override) return override;
  if (url.hostname === 'api.open-meteo.com') return weatherResponse(url);
  if (url.hostname === 'air-quality-api.open-meteo.com') {
    const { time, values } = hourly(conditions.aqi);
    return json({ hourly: { time, us_aqi: values } });
  }
  sent.push({ url: url.href, body: JSON.parse(init.body) });
  return new Response('ok', { status: 200 });
}

function slashCommand(text = '', { secret = SECRET, ageSeconds = 0, query = '', signed = true } = {}) {
  const body = new URLSearchParams({
    command: '/mission-weather',
    text,
    response_url: RESPONSE_URL,
  }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000) - ageSeconds);
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  return new Request(`https://worker.test/${query}`, {
    method: 'POST',
    body,
    headers: signed
      ? { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature }
      : {},
  });
}

async function runCron() {
  await worker.scheduled({}, env, ctx);
  await Promise.all(pending);
  assert.equal(sent.length, 1);
  return sent[0].body.text;
}

async function runSlash(text) {
  const response = await worker.fetch(slashCommand(text), env, ctx);
  await Promise.all(pending);
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
  return sent[0].body.text;
}

beforeEach(() => {
  sent = [];
  pending = [];
  intercept = null;
  conditions = {
    baseTemp: 50,
    summitTemp: 46,
    wind: 2,
    windDirection: 270,
    rain: 0,
    aqi: () => 20,
    sunrise: () => '07:22',
  };
  mock.timers.enable({ apis: ['Date'], now: MONDAY_NOON_PT });
  mock.method(globalThis, 'fetch', fakeFetch);
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('report contents', () => {
  test('includes temperatures, wind, clouds, sunrise and gloves', async () => {
    const report = await runCron();
    assert.match(report, /50°F base \/ 46°F summit, Humidity: 80%/);
    assert.match(report, /Wind: Calm from W/);
    assert.match(report, /Low 10%, Mid 20%, High 30%/);
    assert.match(report, /Sunrise: 7:22am/);
    assert.match(report, /Gloves Needed: Yes, recommended/);
  });

  test('shows rain only above 10%', async () => {
    conditions.rain = 10;
    assert.doesNotMatch(await runCron(), /Chance of Rain/);
    sent = [];
    conditions.rain = 11;
    assert.match(await runCron(), /Chance of Rain: 11%/);
  });

  test('shows air quality only above 100', async () => {
    conditions.aqi = () => 100;
    assert.doesNotMatch(await runCron(), /Air Quality/);
    sent = [];
    conditions.aqi = () => 151;
    assert.match(await runCron(), /Air Quality: 151 \(Unhealthy\)/);
  });

  for (const [temp, expected] of [
    [42, "Yes, it's cold!"],
    [43, 'Yes, recommended'],
    [50, 'Maybe'],
    [54, 'No'],
  ]) {
    test(`gloves at ${temp}°F: ${expected}`, async () => {
      conditions.baseTemp = conditions.summitTemp = temp;
      assert.ok((await runCron()).includes(`Gloves Needed: ${expected}\n`));
    });
  }

  test('asks for wind in mph, which the wind labels assume', async () => {
    const units = [];
    intercept = (url) => {
      if (url.hostname === 'api.open-meteo.com') units.push(url.searchParams.get('wind_speed_unit'));
    };
    await runCron();
    assert.deepEqual(units, ['mph', 'mph']);
  });
});

describe('forecast day at the scheduled time (Monday 7pm PT, already Tuesday in UTC)', () => {
  beforeEach(() => mock.timers.setTime(CRON_TIME));

  test('temperature is for Tuesday 5am', async () => {
    conditions.baseTemp = (day, hour) => (day === TUESDAY && hour === 5 ? 61 : 0);
    assert.match(await runCron(), /61°F base/);
  });

  test('air quality is for Tuesday', async () => {
    conditions.aqi = (day) => (day === TUESDAY ? 180 : 20);
    assert.match(await runCron(), /Air Quality: 180/);
  });

  test('sunrise is for Tuesday', async () => {
    conditions.sunrise = (day) => (day === TUESDAY ? '07:01' : '07:59');
    assert.match(await runCron(), /Sunrise: 7:01am/);
  });
});

describe('scheduled run', () => {
  test('still sends the report when air quality is down', async () => {
    intercept = (url) => url.hostname.startsWith('air-quality') && new Response('down', { status: 503 });
    const report = await runCron();
    assert.match(report, /50°F base/);
    assert.doesNotMatch(report, /Air Quality/);
  });

  test('posts to the webhook', async () => {
    await runCron();
    assert.equal(sent[0].url, WEBHOOK);
  });

  test('rejects when the forecast fails, so Cloudflare records it', async () => {
    intercept = () => new Response('down', { status: 503 });
    await assert.rejects(async () => {
      await worker.scheduled({}, env, ctx);
      await Promise.all(pending);
    });
  });
});

describe('slash command', () => {
  test('replies in channel via response_url', async () => {
    await runSlash('');
    assert.equal(sent[0].url, RESPONSE_URL);
    assert.equal(sent[0].body.response_type, 'in_channel');
  });

  for (const [text, hour, title] of [
    ['', 5, 'Tomorrow Morning'],
    ['7am', 7, 'Tomorrow at 7am'],
    ['6 pm', 18, 'Tomorrow at 6pm'],
    ['12am', 0, 'Tomorrow at 12am'],
    ['12pm', 12, 'Tomorrow at 12pm'],
    ['14', 14, 'Tomorrow at 2pm'],
    ['99', 5, 'Tomorrow Morning'],
  ]) {
    test(`"${text}" reports hour ${hour}`, async () => {
      conditions.baseTemp = (day, h) => (day === TUESDAY ? 40 + h : 0);
      const report = await runSlash(text);
      assert.ok(report.includes(`MP Weather for ${title}*`));
      assert.ok(report.includes(`${40 + hour}°F base`));
    });
  }

  for (const [name, options] of [
    ['wrong secret', { secret: 'wrong' }],
    ['stale timestamp', { ageSeconds: 301 }],
    ['missing signature', { signed: false }],
  ]) {
    test(`rejects ${name}`, async () => {
      const response = await worker.fetch(slashCommand('', options), env, ctx);
      assert.equal(response.status, 401);
      assert.equal(sent.length, 0);
    });
  }

  test('rejects unsigned requests even with ?test=true', async () => {
    const response = await worker.fetch(slashCommand('', { signed: false, query: '?test=true' }), env, ctx);
    assert.equal(response.status, 401);
    assert.equal(sent.length, 0);
  });

  test('rejects everything when the signing secret is not configured', async () => {
    const response = await worker.fetch(slashCommand('', { secret: '' }), { ...env, SLACK_SIGNING_SECRET: undefined }, ctx);
    assert.equal(response.status, 401);
  });

  test('tells only the caller when the forecast fails', async () => {
    intercept = (url) => url.hostname === 'api.open-meteo.com' && new Response('down', { status: 503 });
    const reply = await runSlash('');
    assert.match(reply, /couldn't get the forecast/);
    assert.equal(sent[0].body.response_type, 'ephemeral');
  });

  test('never logs signatures or the response URL', async () => {
    const request = slashCommand();
    const signature = request.headers.get('x-slack-signature');
    await worker.fetch(request, env, ctx);
    await Promise.all(pending);
    const logged = JSON.stringify([...console.log.mock.calls, ...console.error.mock.calls].map((c) => c.arguments));
    assert.ok(!logged.includes(signature));
    assert.ok(!logged.includes('hooks.slack.test'));
  });

  test('acknowledges before the forecast loads (Slack allows 3s)', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    intercept = async (url) => { if (url.hostname.endsWith('open-meteo.com')) await gate; };

    const handled = worker.fetch(slashCommand(), env, ctx);
    const first = await Promise.race([
      handled.then(() => 'acknowledged'),
      new Promise((resolve) => setTimeout(resolve, 100, 'still waiting')),
    ]);
    release();
    await handled;
    await Promise.all(pending);
    assert.equal(first, 'acknowledged');
  });
});

describe('other requests', () => {
  test('GET / is 404 and sends nothing', async () => {
    const response = await worker.fetch(new Request('https://worker.test/'), env, ctx);
    assert.equal(response.status, 404);
    assert.equal(sent.length, 0);
  });

  for (const path of ['test', '?test=true']) {
    test(`GET /${path} is 404 and sends nothing`, async () => {
      const response = await worker.fetch(new Request(`https://worker.test/${path}`), env, ctx);
      await Promise.all(pending);
      assert.equal(response.status, 404);
      assert.equal(sent.length, 0);
    });
  }
});
