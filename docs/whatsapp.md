# WhatsApp reports (idea, not built)

Researched December 21, 2026. Meta changes its prices and rules often, so recheck the links before starting.

## Goal

Text "weather" or "7am" to a WhatsApp number and get the Mission Peak report back. On request only, with no scheduled posts.

## Cost

Expected cost: **$0 per month** in Meta fees.

- Each business number gets 1,000 free service messages (replies to someone who messaged first) per month. Unused ones don't roll over.
- One report is one message. Ten people asking twice a week is about 90 a month.
- No payment method is needed within the free tier. Without one, Meta stops delivering replies after 1,000.
- Past 1,000, replies cost the same as utility messages. A third-party guide lists $0.0034 each for the US, but that figure is undated and not confirmed against Meta's rate card.
- A dedicated phone number may cost extra, depending on where it comes from.

## Limits

- Direct chats only. Runners message the bot themselves, or someone forwards the reply to the group.
- Official group posting isn't practical: it needs Official Business Account status, groups are capped at 8 people, and they must be created through the API.
- Unofficial WhatsApp libraries break WhatsApp's terms and can get a number banned.
- Free-form replies are only allowed within 24 hours of the person's last message. Scheduled posts would need an approved template and are charged.

## Meta setup (manual)

1. Create a Meta developer account and an app with WhatsApp enabled. It comes with a test number.
2. Note the phone number ID and app secret.
3. Create a system user and generate an access token. Meta's guide uses a 60-day token for testing; find out what longer-lived option is available before relying on the bot.
4. Set the webhook to `https://mission-weather.[your-worker-subdomain].workers.dev/whatsapp`, choose a verify token, and subscribe to `messages`.
5. Try it with the test number.
6. For real use, add a number that can receive a verification text or call. It can't already be in use on WhatsApp, so don't use a personal number.

## Worker changes

- `GET /whatsapp`: answer Meta's webhook check. Return `hub.challenge` if `hub.verify_token` matches.
- `POST /whatsapp`: check `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app secret), return 200 right away, then reply using `ctx.waitUntil`.
- Ignore delivery-status events and anything that isn't a text message.
- Handle duplicates: Meta can send the same webhook more than once, so check the message ID.
- Allowlist phone numbers, and don't log numbers or message text.
- Reuse `parseTargetHour`. Split the forecast data out of `buildMessage` so Slack and WhatsApp can format it separately.
- Send with `POST https://graph.facebook.com/<version>/<phone-number-id>/messages`.
- Add tests for the webhook check, bad signatures, unknown numbers, duplicates and formatting.

New secrets: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ALLOWED_NUMBERS`.

## Message format

WhatsApp has no tables, so use fixed-width text inside triple backticks:

````
*Mission Peak: Tuesday, Dec 22 at 5am*
🌙 *Clear* and *Freezing*

```
            Base     Summit
Temp        38°F     32°F
Feels like  31°F     22°F
Wind        6 mph N  10 mph N
Humidity    66%      70%
```
*Sunrise:* 7:18am
*Gloves:* Yes, it's cold!
````

Check the width on a phone, since long lines wrap.

## Simpler alternative

A `/whatsapp-share` page that opens WhatsApp with the report already written (`https://wa.me/?text=...`). You pick the chat and tap send. It works with existing groups and needs no Meta account, number or tokens.

## Sources

- [Meta: pricing and free tier](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
- [Meta: service message pricing changes](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/non-template-messages)
- [Meta: getting started](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started)
- [Meta: phone numbers](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/phone-numbers)
- [Meta: Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/)
- [360dialog: group limits](https://docs.360dialog.com/docs/messaging/groups)
- [Courier: US rates](https://www.courier.com/guides/whatsapp-pricing)
