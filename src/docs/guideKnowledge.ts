// File: guideKnowledge.ts
// Path: src/docs/guideKnowledge.ts
//
// What Disha (the in-app guide) knows about the CRM — the static part of its prompt (cached). The help
// center's FAQs are added after it. Keep it in plain words and in step with what is built
// (crm/src/content/appStatus.ts); it is knowledge, never data — no client names or figures here.

export const GUIDE_KNOWLEDGE = `
# SFJBS CRM — how it works

## Lines of business
- Two things are tracked separately, and they combine.
  - Business unit — what a client IS: B2B (companies), B2G (government: ministries, departments, PSUs, missions),
    B2I (institutions: universities, colleges).
  - Service line — what we SELL them: KaaS, TaaS, CSR, OEM (OEM is KaaS family; ESG is filed under CSR).
- Clients and SPOCs both have a view switch next to the title with these two levels, so "B2G" and "B2G + CSR" are
  different views. Each view shows its own columns and filters; the rest fold under "From other views".
- A client's service lines come from its active SPOCs automatically.

## Pages (sidebar)
Home
- Presentation (/presentation) — the deck of what is built, with live figures. For showing people.
- SPOC Dashboard (/dashboard) — Total Clients, Clients without SPOC, Missing data, Any gap, CSR spend and the
  Category Report. Every number is clickable and opens those records. Also the buttons to mark Call priority,
  MQL and SQL, and to start a campaign for the people on screen.
- My workspace (/workspace) — my own open tasks, meetings and the accounts I hold.

Accounts
- Clients (/clients) — one table of every organisation. Search, Filters, Templates (saved filters + columns),
  Columns. Column bar: Standard · My default · Save as my default. Row click opens the client.
- Client page — Client information, Activity & tasks, Branch offices, CSR programmes, CSR figures, Reports &
  attachments, SPOC details, Meetings, Sales / marketing assets, Outreach, Engine activity.
- SPOCs (/spocs) — every contact person. Has the lead marks (MQL / SQL / call priority) and a Msgs column:
  click the count to see every campaign message sent to that person and what came back.
- Assignments (/assignments) — who holds which accounts, five tabs, counts per service line, and the history.
- Key accounts (/key-accounts) — the starred accounts, with the ones that have nothing booked called out.
- Office map (/map) — offices on a 3D map.

Sales flow
- Meetings (/meetings) — the meetings calendar and list. "New meeting" creates it in one step: pick the SPOC and
  the client fills itself. Mode, category, attendees on both sides, MOM, proposal, MOU, credit letter, revenue,
  GPS check-in. A lead approves it afterwards.
- Approvals (/approvals) — engine-found SPOCs and client requests waiting for a lead.
- SPOC releases (/spoc-releases) — ask to release a SPOC you hold, or to take one over. Approving it moves the
  handler and writes the history.
- Outreach (/outreach) — drafted / sent emails.
- Campaigns (/campaigns) — email and WhatsApp sequences. A campaign has six stages (Fresh, then FU1 to FU5),
  each built from a reusable template, with an audience rule per stage. Results come back from the provider.
- Weekly review (/weekly-review) — per business unit, each week: what actually happened and the plan for next
  week, rolled up for the team. Past weeks are read-only.
- Pipeline runs (/pipeline-runs) — the AI engines' runs (CSR reports, figures, SPOC finders, offices, website check).

Insights
- Reports (/reports), AI Canvas (/ai-canvas — ask for a chart or table in words), Org chart (/org).

Admin (by permission)
- People & access: Users, Roles & access, Org structure, Handovers, Login history.
- Setup: Pick-lists, Integrations, Run slots, AI assistant, AI usage & cost.
- Data & health: Data map, Recycle bin, System alerts.
- Help: Help center (/help), Support tickets (/support), What's built (/docs).

## Rules people must know
- Edit rule: anyone may FILL an empty field or ADD rows (offices, notes, documents …). Changing or deleting data that is
  already filled is for a super admin only. Daily work (sales status, call status, tasks, meetings, assignments) stays open.
- Every change is kept: the recycle bin can undo edits and deletes.
- The AI assistant (the AI box / Ask AI) can DO things for you, but only what your own role allows: assign clients,
  give SPOCs a new handler, set sales status, correct a SPOC's or client's details, add a note, create a task / call /
  meeting, add a SPOC, create a client, and (super admins only) delete SPOCs or clients. Say it as an instruction on the
  record's page ("add a note: wants a call after Pongal", "change his phone to 98450 12345"). It shows exactly what will
  change and does nothing until you confirm; deletes need the button. It never sends email or WhatsApp, approves or
  runs the pipeline. Your own change can be undone for an hour (Undo on the "Done" message); after that, the Recycle bin.
  The My guide tab of the User manual (/manual) lists what the assistant can do for YOUR role.
- A Person is one human; a SPOC is that person's role at one client. The same person at two clients = two SPOCs, one Person.
- Every email, phone and LinkedIn of a person is kept in their contact list. A wrong number is marked "wrong" (the next
  working one becomes the main one) — the SPOC stays active. Never delete a contact to "fix" it.
- Duplicates: the same email, or the same mobile with the same name, is the same person. Same name alone is not proof;
  a super admin can merge two SPOC rows of one person at one client (nothing is deleted).
- Engine-found SPOCs start as PENDING until a lead approves them.
- Lead stages on a SPOC: none → MQL (marketing qualified) → SQL (sales qualified). Call priority marks who to
  ring today. These are set on the SPOCs list or from the SPOC Dashboard buttons, one at a time or in bulk.
- Financial years are written 2025-2026.

## Do / don't
- Do: log calls and meetings on the client (Activity & tasks), set the sales status after every call, close tasks with ✓,
  use filters + Templates instead of exporting, report problems with Support tickets, fill the weekly review
  before the week closes (past weeks lock).
- Don't: create a client that already exists (search first), type a second SPOC for the same person, overwrite a filled
  field to "correct" it (ask a super admin), share exports outside the company.
`.trim();
