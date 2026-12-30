# n8n campaign runner — handover packet

Everything the n8n developer needs to start. Created 13 Dec 2026.

## 1. The service identity

| | |
|---|---|
| Service code | `N8N_CAMPAIGNS` |
| Name | n8n campaign runner (Chetan) |
| Scopes | `campaigns:read`, `campaigns:write` |
| Header | `X-Service-Key: <the key>` |

**The key is not in this file and must never be committed.** It was shown once
when it was minted. Send it to Chetan over something private (1Password, a DM —
not email, not a shared doc, not a ticket).

Lost it? Mint a new one — the old one dies the moment you do:

```bash
npx tsx src/scripts/serviceKey.ts --code N8N_CAMPAIGNS --rotate
```

To see what exists: `npx tsx src/scripts/serviceKey.ts --list`

## 2. What the key can and cannot do

It reaches **only** `/api/svc/*`, and within that only the campaign endpoints:

- `GET  /api/svc/health` — handshake
- `GET  /api/svc/campaigns/due` — what to send now
- `GET  /api/svc/campaigns/:id/audience?stage=FRESH|FU1..FU5` — pull recipients
- `POST /api/svc/campaigns/:id/dispatched` — confirm what was sent
- `GET  /api/svc/replies/queued` and `POST /api/svc/replies/:id/result` — answers to replies
- `POST /api/svc/webhooks/:channel` — provider delivery events (`email` | `whatsapp`)

It **cannot** sign in as a person, read clients, or touch the pipeline. It has no
access to the web app. Scope failures return `403`, bad keys `401`.

Full request and response shapes: **`docs/N8N_CAMPAIGN_API.md`** — send that file too.

## 3. Verified working

Tested 13 Dec 2026 against the service:

| Check | Result |
|---|---|
| `GET /api/svc/health` with the key | `200` — `{"service":"N8N_CAMPAIGNS"}` |
| same, no key | `401 NO_SERVICE_KEY` |
| same, wrong key | `401 INVALID_SERVICE_KEY` |
| `GET /campaigns/:id/audience?stage=FRESH` | `200` route live (`404` for an unknown campaign id, as expected) |

## 4. Base URL

`https://sift-backend-173405861722.asia-south1.run.app/api` (answers over HTTPS, checked 30 Dec 2026 without a key: `401`,
as it should). The first connection is a supervised test with the lock `SEND_ONLY_TO` on: `GET /svc/health` must
say `"testOnly": true` before anything is sent. If that field is missing, the server does not run the new version yet: stop.

## 5. What to send Chetan

1. The key (privately).
2. `docs/N8N_CAMPAIGN_API.md`.
3. The base URL (section 4).
4. This note: *the CRM is the source of truth. n8n pulls an audience per stage,
   sends, and reports back what it sent. It does not decide who gets mailed and it
   does not store campaign state.*

## 6. Worth agreeing with him early

CASPA's real sending behaviour, read from its database on 13 Dec:

- **40 sender domains, 103 sender addresses**, rotated.
- **1,000 campaigns of exactly 50 recipients** — a hard batch cap.
- Provider is **SendGrid** (`sg_message_id` on every row).

Our API does not implement rotation or the daily cap yet. **Ask him who owns the
throttle — n8n or the CRM.** If it is ours, it is the next piece of work; if it is
his, he needs the sender pool. Getting mail delivered depends on this.
