# Mission Peak Weather Worker

A Cloudflare Worker that provides detailed weather reports for Mission Peak trail runs, specifically for Tuesday and Thursday morning runs.

## Features

- Fetches weather data for both trailhead and summit locations
- Shows base and summit temperature, feels-like, wind and humidity in a table
- Reports conditions, cloud cover, sunrise and whether you need gloves
- Mentions rain and air quality only when they matter
- Sends formatted reports to Slack
- Supports on-demand weather reports via Slack slash command

## Setup

1. Login to Cloudflare:
```bash
npx wrangler login
```

2. Set up your secrets:
```bash
npx wrangler secret put SLACK_WEBHOOK_URL
npx wrangler secret put SLACK_SIGNING_SECRET
```

3. Deploy the worker:
```bash
npx wrangler deploy
```

4. Set up the Slack slash command:
   - Go to your Slack workspace settings
   - Navigate to "Slash Commands"
   - Click "Create New Command"
   - Set the following:
     - Command: `/mission-weather`
     - Request URL: `https://mission-weather.[your-worker-subdomain].workers.dev`
     - Short Description: "Get current weather conditions for Mission Peak"
   - Save the command
   - Go to "Basic Information" in your Slack App settings
   - Under "App Credentials", copy the "Signing Secret"
   - Set it as the `SLACK_SIGNING_SECRET` using wrangler

## Configuration

The worker sends a report on Monday and Wednesday evenings for the next morning's run.

### Schedule and Timezone Handling

The cron runs at 3am UTC on Tuesday and Thursday, which is Monday and Wednesday evening in Pacific time. Cron doesn't follow daylight saving time, so the local time shifts:
- During PST (November-March): 7pm PT
- During PDT (March-November): 8pm PT

Note: Cloudflare Workers cron uses a different day numbering system than standard cron:
- 1 = Sunday
- 2 = Monday
- 3 = Tuesday
- 4 = Wednesday
- 5 = Thursday
- 6 = Friday
- 7 = Saturday

## Usage

### Scheduled Reports
The worker automatically sends weather reports to your configured Slack channel at 7pm/8pm PT on Monday and Wednesday nights.

### On-Demand Reports
You can request a weather report at any time using the Slack slash command:
```
/mission-weather
```
This posts the forecast for 5am tomorrow to the channel. Add a time for a different hour, such as `/mission-weather 7am`.

## Testing

### Automated Tests

```bash
npm test
```

These use a fake clock and network, so they never contact Slack or Open-Meteo.

### Local Testing

1. Create a `.dev.vars` file in the project root with your secrets (coordinates come from `wrangler.toml`):
```
SLACK_WEBHOOK_URL=your_slack_webhook_url_here
SLACK_SIGNING_SECRET=your_slack_signing_secret_here
```

2. Start the development server:
```bash
npm run dev
```

3. Trigger the scheduled report. This posts to whichever Slack channel your webhook points at:
```bash
curl "http://localhost:8787/__scheduled"
```

### Production Testing

Run `/mission-weather` in Slack. There is no public test endpoint.

## Required API Keys

- Slack Webhook URL (create an incoming webhook in your Slack workspace)
- Slack Signing Secret (from your Slack App's Basic Information)

## Weather Data Sources

The worker uses Open-Meteo API to fetch:
- Temperature at trailhead and summit
- Wind conditions
- Cloud cover data
- Additional atmospheric conditions
