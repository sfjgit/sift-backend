// File: guideTargets.ts
// Path: src/config/guideTargets.ts
//
// The elements the guide may POINT AT — the `data-tour` keys the web app tags with
// tourTarget('key'). The assistant names one of these and the browser puts a spotlight
// and an arrow on it, instead of only describing where to click.
//
// Why a list and not free text: a confident arrow pointing at the wrong button is worse
// than no arrow. Anything the model names that is not in here is dropped, and the answer
// falls back to its words. Keep it in step with the web app:
//   grep -rhoE "tourTarget\('[^']+'\)" crm/src | sed "s/tourTarget('//; s/')//" | sort -u

export const GUIDE_TARGETS = {
  // the shell — on every page
  sidebar: "the left navigation",
  "global-search": "the search box in the top bar (also ⌘K)",
  "quick-add": "the + New button in the top bar",
  notifications: "the bell in the top bar",
  "help-menu": "the help menu in the top bar",

  // the shared table — on EVERY list page (clients, SPOCs, meetings, campaigns, …)
  "table-search": "the search box above the table",
  "table-filters": "the Filters button",
  "table-columns": "the Columns button",
  "table-views": "the saved views / templates control",
  "table-bulk": "the bulk-actions bar that appears when rows are ticked",
  "table-row": "a row in the table",
  "table-more": "the ⋯ more menu on the table",

  // pages
  "clients-new": "the New client button",
  "spocs-new": "the New SPOC button",
  "spocs-quick": "the quick-mark buttons on the SPOCs list",
  "client-header": "the client's name and headline facts",
  "client-status": "the client's status control",
  "client-tabs": "the sections of the client page",
  "client-note": "the note box on a client",
  "dashboard-range": "the date-range control",
  "dashboard-kpis": "the headline figures",
  "dashboard-quality": "the data-quality panel",
  "dashboard-activity": "the recent-activity panel",
  "reports-entity": "the Count section of the report builder",
  "reports-group": "the Group & split section",
  "reports-filters": "the report's filters",
  "meetings-new": "the New meeting button",
  "campaigns-new": "the New campaign button",
  "weekly-save": "the week's save button",
} as const;

export type GuideTarget = keyof typeof GUIDE_TARGETS;

export const isGuideTarget = (v: unknown): v is GuideTarget =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(GUIDE_TARGETS, v);

/** the catalogue as the model sees it */
export const guideTargetList = () =>
  Object.entries(GUIDE_TARGETS)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
