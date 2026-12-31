# KaaS personalised mails

Six mails (first contact + 5 follow-ups) for one KaaS SPOC, written by Claude from the client's **Tech Stack report**
(Word file on the client) and **Training Programs**. Same rules, wording and layout as CASPA. sift only saves them as
Saved Templates; it sends nothing.

## Switch

Off by default: nothing is queued, written or charged. Set `KAAS_MAILS_LIVE=1` in the server's environment and restart to
turn it on. While it is off, Create Campaign still shows which clients lack a file.

## Who gets mails

| Client has | Result |
|---|---|
| Both | written |
| Only one | written only after "Continue with what is there"; the mail is marked "check before sending" |
| Neither | never written |

Each person's own Claude key (🔑 My Claude key) is used and charged. TaaS mails come from AI Agent 3 (not connected).

## Our own rules (on top of CASPA's)

CASPA's prompt is unchanged in `config.ts`; ours are in `ownRules.ts`, added after reading the first real mails:

- a certificate stays only if it fits its row (no PMI, PRINCE2 or ITIL beside SAP); otherwise the cell is left empty
- a technology the report calls old or unconfirmed is not named as something the client has (we may still offer that training)
- "you already use" only for a technology confirmed in use
- a finance reader gets finance, reporting, risk and planning topics, no server or coding topics
- the client's name without capitals and "Private Limited"
- up to 5 weak mails of a set are rewritten one by one (was 3), and every open problem is shown as a warning

## Code

`src/services/ai/kaas/`: `config.ts` (facts, prompt), `techStack.ts` (reads the report), `factPack.ts` (what Claude is told),
`checks.ts` (rules and layout), `write.ts` (tries, repair, one mail again). The Claude call and prices are shared with the
CSR writer: `src/services/ai/mailClaude.ts`.
