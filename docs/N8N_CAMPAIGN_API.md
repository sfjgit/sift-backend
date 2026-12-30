# Campaign API — for n8n (Chetan)

**The CRM owns campaigns and is the source of truth.** n8n *runs* the send; it does not hold the
stats. The email / WhatsApp **provider** reports delivery back to the CRM by webhook. So:

```
 CRM  ──(1) audience──▶  n8n  ──send──▶  provider (SendGrid / WhatsApp)
  ▲                       │                        │
  │                       └──(2) dispatched────────┘
  └──────────────(3) webhook events ◀──────────────┘   (delivered / opened / replied …)
```

n8n touches (1) and (2). The provider (or n8n relaying it) posts (3). **The CRM never asks n8n
for stats — they arrive from the provider.**

## Auth
Every call sends `X-Service-Key: <key>`. Ask the CRM admin for a key with scopes
`campaigns:read` (audience) and `campaigns:write` (dispatch + webhook). Base URL is the CRM API,
e.g. `https://<crm>/api`.

## A campaign's life
A person creates a campaign in the CRM (name, channel, the audience filter, and **a message for
each stage — Fresh + FU1..FU5**, usually from a reusable template) and sets it **SCHEDULED**.

**A campaign holds the whole sequence.** n8n sends one stage at a time: Fresh today, FU1 a few
days later, and so on — each run asks for the stage it is sending. Same campaign id throughout.

Templates use `{{firstName}}`, `{{lastName}}`, `{{client}}` — the CRM fills these per recipient,
so n8n receives ready-to-send text.

---

## 0. What is due  — `GET /svc/campaigns/due`  (added 19 Dec 2026)
Poll this (every few minutes). It lists campaigns that are `SCHEDULED` / `RUNNING`, due now
(`scheduledAt` empty or past), with how many recipients are still `pending`. Salespeople's
WhatsApp sends from the CRM (the 1:1 pop-up and "WhatsApp selected") arrive here as one
`WHATSAPP` campaign per click, with `templateSend: true` and their recipients already pending.

```json
{ "success": true, "data": [
  { "id": "uuid", "campaignNo": "CMP-2026-0412", "name": "WhatsApp · Kaas_sap_14-12-2026 · 2026-12-19",
    "channel": "WHATSAPP", "status": "SCHEDULED", "scheduledAt": "…", "templateSend": true, "pending": 3 } ] }
```
For each, pull the audience (step 1) and confirm the dispatch (step 2) as usual. A WhatsApp template campaign leaves
this list when nobody is pending any more; e-mail campaigns stay, because follow-ups come later.

This poll also makes the batches of the 🔁 daily WhatsApp plans that are due (2 days ahead; they wait for approval
and are listed here only once approved and due). A poll that finds a batch to make can take some seconds longer.

### WhatsApp template sends
WhatsApp only lets a business start a chat with a **provider-approved template**. When the
campaign is a template send, each recipient in step 1 also carries:

```json
"template": {
  "name": "kaas_sap_14_12_2026_g1_w3_c01",
  "provider": "emovur",
  "vars": { "1": "Asha", "2": "Head CSR", "3": "Acme Ltd" },
  "headerImageUrl": "https://…"
}
```
Send `name` with `vars` as the body parameters ({{1}} name, {{2}} designation, {{3}} organisation),
and the image header when `headerImageUrl` is set. `body` is the same wording for display only.
Use the `template` of **each recipient**: an approved copy is good for a fixed number of sends (100), so the CRM
spreads a bigger campaign over several copies and the names differ within one audience.
`template` is `null` when every approved copy of that template is used up: do not send those. Leave them pending,
or report them with a `FAILED` event in step 3 (by `recipientId`). Step 2 is only for messages that were sent.

## 1. Pull the audience  — `GET /svc/campaigns/:id/audience?stage=FRESH`
`stage` is `FRESH` or `FU1`..`FU5` — which message you are sending on this run (defaults to
`FRESH`). The CRM resolves the campaign's saved filter to live SPOCs (only **approved, active**
SPOCs with the right contact — an email for EMAIL, a phone for WHATSAPP), records one recipient
row **per SPOC per stage**, and returns the ones not yet sent for that stage.

If the campaign has `skipAlreadyCampaigned` on (the default), anyone the campaign's creator has
already written to in another campaign is left out.

For a follow-up (`FU1`..`FU5`) the CRM also leaves out every SPOC who has **booked a meeting**
since the campaign was made (a meeting logged in the CRM, the call outcome *Meeting fixed*, or a
Calendly booking on their mobile / email) or who **replied, unsubscribed or bounced** on this
campaign. `data.stopped` says how many: `{ "meeting": 3, "replied": 5 }`. Nothing to do on your side —
just send to `recipients`.

**Response**
```json
{
  "success": true,
  "data": {
    "channel": "EMAIL",
    "stage": "FRESH",
    "count": 2,
    "recipients": [
      { "recipientId": "uuid", "to": "asha@acme.com", "subject": "Hello Asha", "body": "Hi Asha, …" },
      { "recipientId": "uuid", "to": "ravi@acme.com", "subject": "Hello Ravi", "body": "Hi Ravi, …" }
    ]
  }
}
```
Keep each `recipientId` — you send it back in step 2. Recipients you **confirmed** in step 2 are not returned
again. Those you sent but have not confirmed yet ARE returned, so confirm in small batches right after sending and
never run the same campaign twice at the same time, or people get the message twice.

Refused with `409`: `NOT_SENDABLE` (draft, waiting for approval, paused, done) and `NOT_DUE` (its time has not come).
People who unsubscribed or reported us earlier on the same channel are left out and closed as failed;
`data.stopped.optedOut` says how many.

### 🔒 Test lock (`SEND_ONLY_TO`)
For the first real sends the server can be locked to named mobiles / e-mail addresses, comma separated:
`SEND_ONLY_TO=98xxxxxxxx,name@company.com`. Then `/svc/campaigns/due`, the audience and `/svc/replies/queued` only
hand out those; everybody else stays waiting. `GET /svc/health` and the audience say `"testOnly": true` while it is on.
Check that before every test. Empty or not set = normal sending.

## 2. Confirm the dispatch  — `POST /svc/campaigns/:id/dispatched`
After n8n hands a message to the provider, tell the CRM. Include the provider's message id if you
have it — that is how the webhook in step 3 is matched back.

**Body**
```json
{
  "sent": [
    { "recipientId": "uuid", "providerMessageId": "sg_abc123", "senderEmail": "outreach@sfjbs.com" },
    { "recipientId": "uuid", "providerMessageId": "sg_def456", "senderEmail": "outreach2@sfjbs.com" }
  ]
}
```
The CRM marks those recipients SENT and moves the campaign to RUNNING. Sending the same confirmation again is safe:
`data.marked` counts only the new ones. (`providerMessageId` is
optional — without it, step 3 must use `recipientId` instead. `senderEmail` is optional too; send
it if you rotate mailboxes, and we keep it for deliverability.)

## 3. Report delivery  — `POST /svc/webhooks/:channel`
`:channel` is `email` or `whatsapp` (for routing/logging only). The provider — or n8n relaying the
provider — posts events here. Match each event by **`providerMessageId`** (what you sent in step 2)
or by **`recipientId`** directly.

**Body**
```json
{
  "events": [
    { "providerMessageId": "sg_abc123", "type": "DELIVERED", "at": "2026-12-11T09:00:00Z" },
    { "providerMessageId": "sg_abc123", "type": "OPENED",    "at": "2026-12-11T09:03:00Z" },
    { "recipientId": "uuid",            "type": "REPLIED",   "at": "2026-12-11T10:00:00Z", "raw": { } }
  ]
}
```
`type` is one of: `SENT · DELIVERED · OPENED · CLICKED · REPLIED · BOUNCED · FAILED ·
UNSUBSCRIBED · COMPLAINED · QUEUED`.

The CRM appends every event (a recipient can open many times) and advances the recipient's
furthest-reached status. **A `REPLIED` event also flags the SPOC as Call Priority** — that is where
the CRM's "call them today" list comes from.

**Response** `{ "success": true, "data": { "applied": 3, "unmatched": 0 } }` — `unmatched` counts
events whose id we did not recognise (log these; usually a late event for a deleted campaign).

---

## What n8n does NOT do
- It does not compute or store open/reply rates — those live in the CRM, fed by step 3.
- It does not decide the audience — the CRM resolves the filter at pull time, so it is always
  current (a SPOC approved this morning is included; one deactivated is not).
- It does not hold the message text — ask for the stage and the CRM returns that stage's
  subject and body, already merged per person.
- It does not write to the SPOC or client records.

n8n is the runner and the scheduler. The CRM is the book of record.
