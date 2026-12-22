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
      apparent_temperature: series(summit ? conditions.summitFeels : 45),
      weather_code: series(conditions.code),
      is_day: series(conditions.isDay),
      relative_humidity_2m: series(summit ? 85 : 80),
      wind_speed_10m: series(conditions.wind),
      wind_direction_10m: series(conditions.windDirection),
      cloud_cover: series(10),
      cloud_cover_low: series(conditions.clouds),
      cloud_cover_mid: series(15),
      cloud_cover_high: series(5),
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

// Flattens a Slack payload into lines, with table cells separated by " | "
function render({ text, blocks = [] }) {
  return [text, ...blocks.flatMap((block) => {
    if (block.type === 'table') return block.rows.map((row) => row.map((cell) => cell.text).join(' | '));
    if (block.type === 'context') return block.elements.map((element) => element.text);
    return block.text.text;
  })].join('\n');
}

async function runCron() {
  await worker.scheduled({}, env, ctx);
  await Promise.all(pending);
  assert.equal(sent.length, 1);
  return render(sent[0].body);
}

async function runSlash(text) {
  const response = await worker.fetch(slashCommand(text), env, ctx);
  await Promise.all(pending);
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
  return render(sent[0].body);
}

beforeEach(() => {
  sent = [];
  pending = [];
  intercept = null;
  conditions = {
    baseTemp: 50,
    summitTemp: 46,
    summitFeels: 39,
    clouds: 10,
    wind: 2,
    code: 0,
    isDay: 0,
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
  test('shows a table of base and summit conditions', async () => {
    const report = await runCron();
    assert.match(report, /^Mission Peak: Tuesday, Jan 13 at 5am$/m);
    assert.match(report, /^Conditions \| Base \| Summit$/m);
    assert.match(report, /^Temperature \| 50°F \| 46°F$/m);
    assert.match(report, /^Feels like \| 45°F \| 39°F$/m);
    assert.match(report, /^Wind \| 2 mph W \| 2 mph W$/m);
    assert.match(report, /^Humidity \| 80% \| 85%$/m);
    assert.match(report, /Low 10%, Mid 15%, High 5%/);
    assert.match(report, /Sunrise:\* 7:22am/);
    assert.match(report, /Gloves:\* Yes, recommended/);
  });

  test('has a tiny summary for notifications', async () => {
    await runCron();
    assert.equal(sent[0].body.text,
      'Mission Peak Tue 5am: Clear and Cold, 46°F at summit (feels like 39°F)');
  });

  test('table cells are never empty and rows match the column count', async () => {
    await runCron();
    const { rows } = sent[0].body.blocks.find((block) => block.type === 'table');
    for (const row of rows) {
      assert.equal(row.length, 3);
      for (const cell of row) assert.ok(cell.text.length > 0);
    }
  });

  for (const [changes, expected] of [
    [{}, '🌙 *Clear* and *Cold*'],
    [{ isDay: 1 }, '☀️ *Clear* and *Cold*'],
    [{ code: 2 }, '☁️ *Partly Cloudy* and *Cold*'],
    [{ code: 3 }, '☁️ *Overcast* and *Cold*'],
    [{ code: 45 }, '🌫️ *Foggy* and *Cold*'],
    [{ code: 61 }, '🌧️ *Clear* and *Cold* with *Light Rain*'],
    [{ code: 65, clouds: 100 }, '🌧️ *Overcast* and *Cold* with *Heavy Rain*'],
    [{ code: 73, clouds: 60 }, '🌨️ *Partly Cloudy* and *Cold* with *Snow*'],
    [{ code: 95, clouds: 100, wind: 25 }, '⛈️ *Overcast* and *Cold* with *Thunderstorms* and *High Winds*'],
    [{ wind: 14 }, '🌙 *Clear* and *Cold*'],
    [{ wind: 15 }, '🌙 *Clear* and *Cold* with *Strong Breeze*'],
    [{ wind: 20 }, '🌙 *Clear* and *Cold* with *High Winds*'],
    [{ summitFeels: 31 }, '🌙 *Clear* and *Freezing*'],
    [{ summitFeels: 32 }, '🌙 *Clear* and *Cold*'],
    [{ summitFeels: 45 }, '🌙 *Clear* and *Cool*'],
    [{ summitFeels: 55 }, '🌙 *Clear* and *Mild*'],
    [{ summitFeels: 68 }, '🌙 *Clear* and *Warm*'],
    [{ summitFeels: 80 }, '🌙 *Clear* and *Hot*'],
  ]) {
    test(`headline for ${JSON.stringify(changes)}: ${expected}`, async () => {
      Object.assign(conditions, changes);
      assert.ok((await runCron()).split('\n').includes(expected));
    });
  }

  test('shows rain only above 10%', async () => {
    conditions.rain = 10;
    assert.doesNotMatch(await runCron(), /Chance of rain/);
    sent = [];
    conditions.rain = 11;
    assert.match(await runCron(), /Chance of rain \| 11% \| 11%/);
  });

  test('shows air quality only above 100', async () => {
    conditions.aqi = () => 100;
    assert.doesNotMatch(await runCron(), /Air quality/);
    sent = [];
    conditions.aqi = () => 151;
    assert.match(await runCron(), /Air quality:\* 151 \(Unhealthy\)/);
  });

  for (const [temp, expected] of [
    [42, "Yes, it's cold!"],
    [43, 'Yes, recommended'],
    [50, 'Maybe'],
    [54, 'No'],
  ]) {
    test(`gloves at ${temp}°F: ${expected}`, async () => {
      conditions.baseTemp = conditions.summitTemp = temp;
      assert.ok((await runCron()).includes(`*Gloves:* ${expected}\n`));
    });
  }

  test('asks for wind in mph, which the report displays', async () => {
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
    assert.match(await runCron(), /Temperature \| 61°F/);
  });

  test('air quality is for Tuesday', async () => {
    conditions.aqi = (day) => (day === TUESDAY ? 180 : 20);
    assert.match(await runCron(), /Air quality:\* 180/);
  });

  test('sunrise is for Tuesday', async () => {
    conditions.sunrise = (day) => (day === TUESDAY ? '07:01' : '07:59');
    assert.match(await runCron(), /Sunrise:\* 7:01am/);
  });
});

describe('scheduled run', () => {
  test('still sends the report when air quality is down', async () => {
    intercept = (url) => url.hostname.startsWith('air-quality') && new Response('down', { status: 503 });
    const report = await runCron();
    assert.match(report, /Temperature \| 50°F/);
    assert.doesNotMatch(report, /Air quality/);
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
    ['', 5, '5am'],
    ['7am', 7, '7am'],
    ['6 pm', 18, '6pm'],
    ['12am', 0, '12am'],
    ['12pm', 12, '12pm'],
    ['14', 14, '2pm'],
    ['99', 5, '5am'],
  ]) {
    test(`"${text}" reports hour ${hour}`, async () => {
      conditions.baseTemp = (day, h) => (day === TUESDAY ? 40 + h : 0);
      const report = await runSlash(text);
      assert.ok(report.includes(`\nMission Peak: Tuesday, Jan 13 at ${title}\n`));
      assert.ok(report.includes(`Temperature | ${40 + hour}°F`));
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
