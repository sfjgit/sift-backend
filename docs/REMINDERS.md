# Reminders: the timer in Google Cloud

The CRM server sleeps when nobody uses it, so it cannot keep its own clock. **Cloud Scheduler** calls one
address every few minutes; that call wakes the server, which puts the reminders in people's bells.

A Cloud Run **job** is not needed: it would start a second copy of the app every time, and it needs
Cloud Scheduler to start it anyway.

| What | When it is reminded | Who |
|---|---|---|
| Meeting | 30 minutes before | its owner + our people attending |
| Call follow-up, task | when it is due (up to a day late if the server slept) | the person it is assigned to |
| Any of them saved without a time (00:00) | 9:00 that day | same |

Cancelled, completed and rescheduled meetings, finished tasks and people who left are skipped. Each is said once;
moving a meeting to a later time reminds again. Rules: `src/services/reminder.service.ts`.

## Switch it on (once, after this version is deployed)
**Deploy first.** A server older than 31 Dec 2026 does not know the `REMINDER` type and its bell would fail on such a row.

1. Make the key, on a machine with the live `DATABASE_URL` in `.env`. It is shown once; only its hash is stored:
   ```
   npx tsx src/scripts/serviceKey.ts --code CLOUD_SCHEDULER --name "Google Cloud Scheduler" --scopes reminders:run
   ```
2. Google Cloud console → **Cloud Scheduler** → **Create job**
   - Name `sift-reminders`, region the same as the server
   - Frequency `*/5 7-21 * * *` (every 5 minutes, 7:00 to 21:55), time zone **Asia/Kolkata**
   - Target type **HTTP**, URL `https://<backend address>/api/svc/reminders/run`, method **POST**
   - Header `X-Service-Key` = the key from step 1
   - Attempt deadline `60s`, retries `1`
3. Open the job's menu → **Force run**. Result must be *Success*. Then book a meeting 20 minutes from now: the bell shows
   it at the next run.

Outside those hours the server may sleep: a follow-up due at night comes with the first run in the morning; a meeting
before 7:00 is not reminded. Change the hours in the frequency.

## Check by hand
```
curl -X POST -H "X-Service-Key: <key>" https://<backend address>/api/svc/reminders/run
{"success":true,"data":{"due":0,"sent":0}}
```
`due` = inside their reminder time now, `sent` = new ones put in bells. `busy: true` = another call was running.
401 = wrong key, 403 = the key lacks `reminders:run`.

New key: the same script with `--code CLOUD_SCHEDULER --rotate`, then change the header. Stop: pause the job.
