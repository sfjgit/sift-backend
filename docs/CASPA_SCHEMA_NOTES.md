# CASPA schema — what the old database actually does

Read from the CASPA **training/test** MySQL (MySQL 8.4) on 13 Dec 2026.
Credentials are not in this repo — ask the owner.

- `docs/caspa/index.txt` — every table with its real row count, biggest first
- `docs/caspa/schema.txt` — every column, type, key and comment, table by table

**311 base tables. 223 have data. 33 foreign keys in the entire database.**

---

## 1. The structural faults (what we are fixing)

| Fault | Evidence | What we do instead |
|---|---|---|
| One entity split across tables per business unit | `tbl_spoc_list` (164 cols, 143k rows) and `tbl_spoc_list_b2i` (157 cols, 209k rows) share **135 column names** | one `Spoc` table |
| Polymorphic FK as a string | `tbl_spoc_meeting.spoc_source varchar(10)` — comment: *"which SPOC table spocid refers to: b2b = tbl_spoc_list, b2i = tbl_spoc_list_b2i"* | one real `spocId` FK |
| Client split per vertical | `tbl_csr` (226 cols), `tbl_b2g_data` (183), `tbl_b2i_icp_info` (97), `tbl_b2i_college_info` (88) | thin `Client` + per-unit add-on rows |
| Keys are strings, relationships are conventions | `clientid`/`spocid` are `varchar(50)`; 33 FKs / 311 tables | real FKs |
| Copy-paste tables as version control | `tbl_b2i_faculty`, `_new`, `_new1`, `_test`, `_test1`, `tbl_b2i_icp_info_30_06_2026`, `tbl_csr1`, `tbl_spoc_dummy`, `tbl_spoc_list_test_brevo`, `admin_bkup_20feb21`, `tmp_nba` | migrations |
| No enums — free-text status | `tbl_campaign_log.status` holds `'queued'`, `'sent'`, `'sending'` **and `'0'` (8,873 rows)** | typed enums |

## 2. Campaigns — `tbl_campaign_log` (112,101 rows, 66 cols)

**The row is one recipient per campaign, not one per stage.** Verified: 112,101
rows across 112,101 distinct `(spocid, campaign_no)` pairs — exactly 1 row each.
All six stages' content lives **inline on that row** (`fm_sub`/`fm_body`,
`fu1_sub`/`fu1_body` … `fu5_sub`/`fu5_body`) and `follow_up_stage` (tinyint)
advances in place.

Stage spread today: `0` = 112,018 · `1` = 51 · `2` = 31 · `5` = 1.
So the follow-up machine is **built but barely used** — 83 follow-ups ever sent.

### Audience = Business Unit × Service Line
`record_type` × `category_1` — which is exactly the two-axis model we built:

| | KaaS | TaaS | CSR | ESG |
|---|---|---|---|---|
| **B2I** | 66,853 | — | 3 | — |
| **CSR** | 13,148 | 8,743 | 7,474 | 1 |
| **B2G** | 9,259 | 4,078 | 2,512 | — |

`ESG` is a service line we do not have.

### Sending is a sender-rotation machine, not a mailshot
**4,637 distinct campaigns.** Two shapes dominate:

- **1,000 campaigns of exactly 50 recipients**, named
  `Sendgrid-<BU>-<SL>__<batch>_<date>` — an automated batch generator pinned
  to a 50-per-batch cap.
- **3,257 campaigns of a single recipient** — one-off / manual sends.

The rest vary (484, 200, 48, 34 …).

Sending is spread over **40 sender domains and 103 sender addresses**, tracked
per row as `domain_id`/`domain_name`/`domain_email` — top domains
`employabilityhub.in` (12,513), `futurecareers.in` (9,266),
`techhirehub.co.in` (9,237). The provider is **SendGrid** (`sg_message_id`).

This is the real shape of the "3 per domain / 50 per sender per day" rule, and
it is **not optional decoration** — it is how CASPA avoids being marked spam.

### AI-generated copy with human approval, in the same table
`human_in_loop` + `hil_status` (`pending`/`approved`/`rejected`/`edited`),
`gen_status` (`generated`/`validation_failed`/`error`), `validation_score`,
`model_name`, `input_tokens`/`output_tokens`/`total_tokens`, `latency_ms`,
`plan_id`, `run_id` (UUID → `tbl_agentic_ai_b2g.id`).
Only 30 rows use it (10 approved, 18 rejected, 2 pending) — a live pilot.

### Other facts
- `channel` enum is `email` | `whatsapp` | **`linkedin`**.
- `template_type` `generic`|`personal`; `template_source` `template`|`manual`|`pending` (76k still `pending`).
- Dispatch handshake: `caspa_status` (`not_sent`/`queued`/`accepted`/`caspa_error`) + `caspa_response` JSON.
- Worker leases: `generation_claimed_at`, `send_claimed_at`, `fu_generation_claimed_at`, `fu_send_claimed_at`.
- `replied` / `last_reply_at` are **100% NULL** — reply tracking here is dead; WhatsApp replies live in `wa_spoc_messages` (27,716 rows).

## 3. Meetings — `tbl_spoc_meeting` (3,003 rows, 59 cols)

Beyond what we already have, CASPA carries on a meeting:
`sales_pitch`, `tentative_date`, `meeting_category_status`, `mql`,
`mou_status` / `mou_start_date` / `mou_end_date`, `credit_letter` /
`credit_signed_date`, and a **delivery block** — `semester`, `credit`,
`course_name`, `student_count`, `student_achieve`.
Feedback is four columns (`feedback1`…`feedback4`), files are three
(`files`, `files1`, `files2`), assignees are two (`assign_to`, `assign_to1`).
GPS check-in is real: `latitude`/`longitude`/`visit_photo`/`visit_address`/
`visit_distance`/`pincode`/`geo_date`.

## 4. Open questions for the team
1. `ESG` service line — in scope or dead?
2. `linkedin` channel — in scope?
3. Sender-domain rotation and the 50-per-batch cap: ours or n8n's? (See `N8N_CAMPAIGN_API.md`.)
4. Who generates campaign copy — the `human_in_loop` pilot, or n8n?
5. The meeting delivery block (semester/credit/course/student counts) — sales data, or training (out of scope)?
