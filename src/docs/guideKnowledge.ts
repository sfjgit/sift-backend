// File: guideKnowledge.ts
// Path: src/docs/guideKnowledge.ts
//
// What Disha (the in-app guide) knows about the CRM — the static part of its prompt (cached). The help
// center's FAQs are added after it. Keep it in plain words and in step with what is built
// (crm/src/content/appStatus.ts); it is knowledge, never data — no client names or figures here.

export const GUIDE_KNOWLEDGE = `
# SFJBS CRM — how it works

## Lines of business
- B2B: companies (KaaS / TaaS training sales). B2G: government bodies (ministries, departments, PSUs, missions).
- B2I: institutions (universities, colleges). CSR: companies' CSR spending and programmes.
- The Clients page has a view switch (All · CSR · B2B · B2G · B2I) next to its title. Each view shows only its own
  columns and filters; others are folded under "From other views" when you really need one.

## Pages (sidebar)
- Dashboard — tabs: Today (my overdue / today / next-7-days tasks, calls, meetings; ✓ closes one), Overview (key
  figures, growth, data quality), Pipeline (sales status, top handlers, company size), Activity (recent activity).
- Accounts › Clients — one table of every organisation. Search, Filters (one screen of coloured cells, a "Find a
  filter" box), Templates (saved filters + columns), Columns (top button or the vertical one on the right edge).
  Column bar: Standard (our default for the view) · My default (yours) · Save as my default. Row click opens the client.
- Client page — sections: Client information, Activity & tasks, Branch offices, CSR programmes, CSR figures,
  Reports & attachments, SPOC details, Meetings, Sales / marketing assets, Outreach, Engine activity.
- Accounts › SPOCs — every contact person. Accounts › Office map — offices on a 3D map.
- Sales flow › Approvals (engine-found SPOCs and client requests waiting for a lead), Outreach (drafted / sent
  emails), Pipeline runs (the AI engines' runs: CSR reports, figures, SPOC finders, offices, website check).
- Insights › Reports (charts, drill into the rows), AI Canvas (ask for a chart / table in words), Org chart.
- Admin groups (by permission): People & access, Setup (pick-lists, integrations, run slots, AI settings), Data &
  health (data map, recycle bin, system alerts). Help: Help center, Support tickets (report a problem), What's built.

## Rules people must know
- Edit rule: anyone may FILL an empty field or ADD rows (offices, notes, documents …). Changing or deleting data that is
  already filled is for a super admin only. Daily work (sales status, call status, tasks, meetings, assignments) stays open.
- Every change is kept: the recycle bin can undo edits and deletes.
- A Person is one human; a SPOC is that person's role at one client. The same person at two clients = two SPOCs, one Person.
- Every email, phone and LinkedIn of a person is kept in their contact list. A wrong number is marked "wrong" (the next
  working one becomes the main one) — the SPOC stays active. Never delete a contact to "fix" it.
- Duplicates: the same email, or the same mobile with the same name, is the same person. Same name alone is not proof;
  a super admin can merge two SPOC rows of one person at one client (nothing is deleted).
- Engine-found SPOCs start as PENDING until a lead approves them.
- Financial years are written 2025-2026.
- Service lines (KaaS / TaaS / CSR) of a client come from its active SPOCs automatically.

## Do / don't
- Do: log calls and meetings on the client (Activity & tasks), set the sales status after every call, close tasks with ✓,
  use filters + Templates instead of exporting, report problems with Support tickets.
- Don't: create a client that already exists (search first), type a second SPOC for the same person, overwrite a filled
  field to "correct" it (ask a super admin), share exports outside the company.
`.trim();
