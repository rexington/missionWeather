// Mission Peak Weather Worker
// Fetches weather data for Mission Peak trail and sends to Slack

const OPEN_METEO_BASE_URL = 'https://api.open-meteo.com/v1/forecast';
const AIR_QUALITY_BASE_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality';

const TIME_ZONE = 'America/Los_Angeles';

async function fetchJson(name, baseUrl, params) {
  const url = `${baseUrl}?${new URLSearchParams(params)}`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'MissionPeakWeatherBot/1.0' }
  });
  if (!response.ok) {
    throw new Error(`${name} API error: ${response.status} ${await response.text()}`);
  }
  return response.json();
}

function fetchWeatherData(lat, lon, elevation) {
  return fetchJson('Open-Meteo', OPEN_METEO_BASE_URL, {
    latitude: lat,
    longitude: lon,
    elevation: elevation,
    hourly: 'temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation_probability',
    daily: 'sunrise',
    timezone: TIME_ZONE,
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph'
  });
}

// Air quality is an optional line, so an outage must not stop the report.
async function fetchAirQualityData(lat, lon) {
  try {
    return await fetchJson('Air Quality', AIR_QUALITY_BASE_URL, {
      latitude: lat,
      longitude: lon,
      hourly: 'us_aqi',
      timezone: TIME_ZONE
    });
  } catch (error) {
    console.error('Continuing without air quality:', error);
    return null;
  }
}

function getAQIDescription(aqi) {
  if (aqi <= 50) return "Good";
  if (aqi <= 100) return "Moderate";
  if (aqi <= 150) return "Unhealthy for Sensitive Groups";
  if (aqi <= 200) return "Unhealthy";
  if (aqi <= 300) return "Very Unhealthy";
  return "Hazardous";
}

// Tomorrow's date in Pacific time as YYYY-MM-DD, matching Open-Meteo's local dates.
// Workers run in UTC, where the evening report already falls on the next day.
function getTomorrowDate() {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function getMorningData(hourlyData, targetTime) {
  const index = hourlyData.time.indexOf(targetTime);
  if (index === -1) {
    throw new Error(`No weather data available for ${targetTime}`);
  }

  return {
    temperature: hourlyData.temperature_2m[index],
    humidity: hourlyData.relative_humidity_2m[index],
    windSpeed: hourlyData.wind_speed_10m[index],
    windDirection: hourlyData.wind_direction_10m[index],
    lowClouds: hourlyData.cloud_cover_low[index],
    midClouds: hourlyData.cloud_cover_mid[index],
    highClouds: hourlyData.cloud_cover_high[index],
    precipitationProbability: hourlyData.precipitation_probability[index]
  };
}

// Speed in mph
function formatWindSpeed(speed) {
  if (speed < 5) return "Calm";
  if (speed < 10) return "Light breeze";
  if (speed < 15) return "Moderate breeze";
  if (speed < 20) return "Strong breeze";
  return "High winds";
}

function getWindDirection(degrees) {
  const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const index = Math.round(degrees / 45) % 8;
  return directions[index];
}

function formatTime(hour) {
  if (hour === 0) return '12am';
  if (hour === 12) return '12pm';
  if (hour < 12) return `${hour}am`;
  return `${hour - 12}pm`;
}

async function sendToSlack(payload, url) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Slack API error: ${response.status} ${response.statusText}`);
  }
}

function formatSunriseTime(sunriseTimeString) {
  // Parse the sunrise time string (Open-Meteo returns in requested timezone)
  // Format: "2024-01-15T14:30" - already in Pacific Time since we specified timezone
  // Since the string doesn't include timezone, we need to parse it as Pacific Time
  // by appending the timezone offset or using a workaround
  
  // Extract time portion (HH:MM) from the string
  const timeMatch = sunriseTimeString.match(/T(\d{2}):(\d{2})/);
  if (!timeMatch) return 'N/A';
  
  const hours = parseInt(timeMatch[1]);
  const minutes = parseInt(timeMatch[2]);
  
  // Format as 12-hour time
  let displayHours = hours;
  const ampm = hours >= 12 ? 'pm' : 'am';
  if (hours > 12) displayHours -= 12;
  if (hours === 0) displayHours = 12;
  
  if (minutes === 0) {
    return `${displayHours}${ampm}`;
  }
  return `${displayHours}:${minutes.toString().padStart(2, '0')}${ampm}`;
}

function getGloveRecommendation(trailheadTemp, summitTemp) {
  const avgTemp = (trailheadTemp + summitTemp) / 2;
  if (avgTemp < 43) return "Yes, it's cold!";
  if (avgTemp < 50) return "Yes, recommended";
  if (avgTemp < 54) return "Maybe";
  return "No";
}


async function generateWeatherReport(env, targetHour = 5) {
  const [summitData, trailheadData, airQualityData] = await Promise.all([
    fetchWeatherData(
      env.MISSION_PEAK_SUMMIT_LAT,
      env.MISSION_PEAK_SUMMIT_LON,
      env.MISSION_PEAK_SUMMIT_ELEVATION
    ),
    fetchWeatherData(
      env.TRAILHEAD_LAT,
      env.TRAILHEAD_LON,
      env.TRAILHEAD_ELEVATION
    ),
    fetchAirQualityData(
      env.MISSION_PEAK_SUMMIT_LAT,
      env.MISSION_PEAK_SUMMIT_LON
    )
  ]);

  const targetDate = getTomorrowDate();
  const targetTime = `${targetDate}T${String(targetHour).padStart(2, '0')}:00`;

  const summitMorning = getMorningData(summitData.hourly, targetTime);
  const trailheadMorning = getMorningData(trailheadData.hourly, targetTime);
  const summitTemp = Math.round(summitMorning.temperature);
  const trailheadTemp = Math.round(trailheadMorning.temperature);

  const aqi = airQualityData?.hourly.us_aqi[airQualityData.hourly.time.indexOf(targetTime)];

  const sunrise = summitData.daily.sunrise[summitData.daily.time.indexOf(targetDate)];
  const sunriseTime = sunrise ? formatSunriseTime(sunrise) : 'N/A';

  const timeStr = targetHour === 5 ? 'Tomorrow Morning' : `Tomorrow at ${formatTime(targetHour)}`;
  
  // Only show air quality if it's unhealthy (AQI > 100)
  const airQualityLine = aqi > 100 ? 
    `• Air Quality: ${aqi} (${getAQIDescription(aqi)})\n` : '';
  
  // Only show precipitation chance if it's above 10%
  const precipitationLine = summitMorning.precipitationProbability > 10 ?
    `• Chance of Rain: ${summitMorning.precipitationProbability}%\n` : '';
  
  return `🌄 *MP Weather for ${timeStr}* 🌄\n\n` +
    `• Temp: ${trailheadTemp}°F base / ${summitTemp}°F summit, Humidity: ${trailheadMorning.humidity}%\n` +
    `• Wind: ${formatWindSpeed(summitMorning.windSpeed)} from ${getWindDirection(summitMorning.windDirection)}\n` +
    precipitationLine +
    airQualityLine +
    `• Cloud Cover: Low ${Math.round(summitMorning.lowClouds)}%, Mid ${Math.round(summitMorning.midClouds)}%, High ${Math.round(summitMorning.highClouds)}%\n` +
    `• Sunrise: ${sunriseTime}\n` +
    `• Gloves Needed: ${getGloveRecommendation(trailheadTemp, summitTemp)}\n\n` +
    `_Data provided by Open-Meteo API_`;
}

// Returns the request body if Slack signed it, otherwise null.
async function readSlackRequest(request, signingSecret) {
  if (!signingSecret) {
    console.error('SLACK_SIGNING_SECRET is not set');
    return null;
  }

  const timestamp = request.headers.get('x-slack-request-timestamp');
  const signature = request.headers.get('x-slack-signature')?.match(/^v0=([0-9a-f]{64})$/)?.[1];
  if (!timestamp || !signature) return null;

  // Reject anything more than 5 minutes old, including unparseable timestamps
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!(age <= 300)) return null;

  const body = await request.text();
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(signingSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const signatureBytes = Uint8Array.from(signature.match(/../g), byte => parseInt(byte, 16));
  const isValid = await crypto.subtle.verify(
    'HMAC', key, signatureBytes, encoder.encode(`v0:${timestamp}:${body}`)
  );
  return isValid ? body : null;
}

// Hour (0-23) from text like "7am", "6 pm" or "14"; defaults to 5am
function parseTargetHour(text) {
  const match = text.match(/(\d{1,2})(?:\s*(?:am|pm))?/i);
  if (!match) return 5;

  let hour = parseInt(match[1], 10);
  const isPM = text.toLowerCase().includes('pm');
  const isAM = text.toLowerCase().includes('am');
  if (isPM && hour < 12) hour += 12;
  if (isAM && hour === 12) hour = 0;

  return hour <= 23 ? hour : 5;
}

async function replyToSlashCommand(env, targetHour, responseUrl) {
  let reply;
  try {
    reply = { response_type: 'in_channel', text: await generateWeatherReport(env, targetHour) };
  } catch (error) {
    console.error('Error generating report for slash command:', error);
    reply = { response_type: 'ephemeral', text: "Sorry, I couldn't get the forecast. Please try again in a few minutes." };
  }
  await sendToSlack(reply, responseUrl);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      return new Response('Not found', { status: 404 });
    }

    const body = await readSlackRequest(request, env.SLACK_SIGNING_SECRET);
    if (body === null) {
      return new Response('Unauthorized', { status: 401 });
    }

    const formData = new URLSearchParams(body);
    if (formData.get('command')?.trim() !== '/mission-weather') {
      return new Response('Not found', { status: 404 });
    }

    // Slack allows 3 seconds, so acknowledge now and send the report when it's ready
    const targetHour = parseTargetHour(formData.get('text') || '');
    ctx.waitUntil(replyToSlashCommand(env, targetHour, formData.get('response_url')));
    return new Response(null, { status: 200 });
  },

  // Errors are left to propagate so Cloudflare records the run as failed
  async scheduled(event, env, ctx) {
    const message = await generateWeatherReport(env);
    await sendToSlack({ text: message }, env.SLACK_WEBHOOK_URL);
  },
};
