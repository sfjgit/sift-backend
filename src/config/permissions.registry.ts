// File: permissions.registry.ts
// Path: src/config/permissions.registry.ts
//
// Source of truth for what modules + actions exist. The DB stores grants only
// (RolePermission.permissionKey = "spocs.assign"). One module per resource in
// schema.prisma; verbs follow read / create / update / delete, plus
// domain actions (approve, assign, export, ...).
//
// scoped: true   → works on records, OWN/TEAM/... applies
// scoped: false  → yes/no only (field visibility, global/admin actions)
// requires       → grants that must also be ticked; enforced when a role is saved
// reserved: true → defined so roles can be set up now, but no endpoint checks it yet
//
// Copy this file into the frontend at src/config/ for the PermissionKey type.

type Action = {
  label: string;
  scoped: boolean;
  requires?: readonly string[];
  reserved?: true;
};

type Module = {
  label: string;
  group: "CRM" | "Insights" | "Administration";
  order: number;
  description: string;
  actions: Record<string, Action>;
};

export const MODULES = {
  // ── CRM ────────────────────────────────────────────────────────────────────
  clients: {
    label: "Clients",
    group: "CRM",
    order: 1,
    description: "Company master. Visible if it is assigned to you, you created it, or you can see one of its SPOCs.",
    actions: {
      read: { label: "View", scoped: true },
      create: { label: "Add", scoped: false },
      update: { label: "Edit", scoped: true, requires: ["clients.read"] },
      delete: { label: "Delete", scoped: true, requires: ["clients.read"] },
      approve: { label: "Approve / change status", scoped: false, requires: ["clients.read"] },
      assign: { label: "Assign to people", scoped: true, requires: ["clients.read", "users.read"] },
      export: { label: "Export", scoped: true, requires: ["clients.read"], reserved: true },
    },
  },
  client_locations: {
    label: "Client locations",
    group: "CRM",
    order: 2,
    description: "Addresses, offices and plants of a client.",
    actions: {
      create: { label: "Add", scoped: true, requires: ["clients.read"] },
      update: { label: "Edit", scoped: true, requires: ["clients.read"] },
      delete: { label: "Remove", scoped: true, requires: ["clients.read"] },
    },
  },
  client_technologies: {
    label: "Client technologies",
    group: "CRM",
    order: 3,
    description: "Tech stack per category (cloud, ERP, CRM ...).",
    actions: {
      update: { label: "Add / edit", scoped: true, requires: ["clients.read"] },
      delete: { label: "Remove", scoped: true, requires: ["clients.read"] },
    },
  },
  client_notes: {
    label: "Client notes",
    group: "CRM",
    order: 4,
    description: "Notes are read with the client. Authors can always delete their own.",
    actions: {
      create: { label: "Add", scoped: true, requires: ["clients.read"] },
      delete_any: { label: "Delete others' notes", scoped: false, requires: ["clients.read"] },
    },
  },
  client_documents: {
    label: "Client documents",
    group: "CRM",
    order: 5,
    description: "CSR policies, annual reports and other filings.",
    actions: {
      read: { label: "View / download", scoped: true, requires: ["clients.read"] },
      upload: { label: "Upload / replace", scoped: true, requires: ["client_documents.read"] },
      delete: { label: "Delete", scoped: true, requires: ["client_documents.read"] },
    },
  },
  client_financials: {
    label: "Financials",
    group: "CRM",
    order: 6,
    description: "CSR figures (obligation, budget, spent, unspent) and company figures (revenue, profit, capital) per FY.",
    actions: {
      read: { label: "View", scoped: false, requires: ["clients.read"] },
      update: { label: "Edit / lock", scoped: true, requires: ["client_financials.read"] },
    },
  },
  client_programs: {
    label: "CSR programmes",
    group: "CRM",
    order: 7,
    description: "CSR projects a client funds per FY: sectors, where, how much, through which agency.",
    actions: {
      read: { label: "View", scoped: false, requires: ["clients.read"] },
      create: { label: "Add", scoped: true, requires: ["client_programs.read"] },
      update: { label: "Edit / lock", scoped: true, requires: ["client_programs.read"] },
      delete: { label: "Delete", scoped: true, requires: ["client_programs.read"] },
    },
  },
  spocs: {
    label: "Client SPOCs",
    group: "CRM",
    order: 8,
    description: "Contacts at clients. Ownership follows the handler.",
    actions: {
      read: { label: "View", scoped: true },
      create: { label: "Add", scoped: true, requires: ["spocs.read"] },
      update: { label: "Edit", scoped: true, requires: ["spocs.read"] },
      delete: { label: "Deactivate", scoped: true, requires: ["spocs.read"] },
      assign: { label: "Assign / reassign", scoped: true, requires: ["spocs.read"] },
      approve: { label: "Approve for outreach", scoped: true, requires: ["spocs.read"] },
      export: { label: "Export", scoped: true, requires: ["spocs.read"], reserved: true },
      view_contact: { label: "See email / phone", scoped: false, requires: ["spocs.read"] },
    },
  },
  outreach: {
    label: "Outreach",
    group: "CRM",
    order: 9,
    description: "Generated outreach packs and mail sequences.",
    actions: {
      read: { label: "View", scoped: true, requires: ["clients.read"] },
      generate: { label: "Generate", scoped: false, requires: ["outreach.read", "step_runs.run"] },
      manage: { label: "Review & track sending", scoped: true, requires: ["outreach.read"] },
    },
  },
  step_runs: {
    label: "Pipeline steps",
    group: "CRM",
    order: 10,
    description: "Enrichment runs sent to the CSR pipeline.",
    actions: {
      read: { label: "View runs", scoped: true },
      run: { label: "Run steps", scoped: false, requires: ["step_runs.read"] },
      cancel: { label: "Stop runs", scoped: true, requires: ["step_runs.read"] },
      rerun: { label: "Re-run a finished step early", scoped: false, requires: ["step_runs.run"] },
      unlimited: { label: "No run-slot limit", scoped: false, requires: ["step_runs.run"] },
    },
  },

  // ── Insights ───────────────────────────────────────────────────────────────
  reports: {
    label: "Reports",
    group: "Insights",
    order: 20,
    description: "Dashboards and activity feed. Figures stay limited to your client / SPOC scope.",
    actions: {
      read: { label: "View", scoped: false },
      export: { label: "Export", scoped: false, requires: ["reports.read"], reserved: true },
    },
  },
  ai_assistant: {
    label: "AI assistant",
    group: "Insights",
    order: 22,
    description:
      "Command mode opens pages, answers and proposes changes — only what the person's own role allows, and nothing changes until they confirm (deletes: a button press, never a typed yes). Canvas builds reports.",
    actions: {
      command_use: { label: "Use command mode", scoped: false },
      canvas_use: { label: "Use AI Canvas (beta)", scoped: false, requires: ["reports.read"] },
      canvas_export: { label: "Export canvas (Excel / PDF / PPT)", scoped: false, requires: ["ai_assistant.canvas_use"] },
      canvas_save_template: { label: "Save canvas templates", scoped: false, requires: ["ai_assistant.canvas_use"] },
      settings_manage: { label: "Manage AI settings, quotas, budget", scoped: false },
      usage_view: { label: "View AI usage & cost", scoped: false },
    },
  },
  views: {
    label: "Saved views",
    group: "Insights",
    order: 21,
    description: "Everyone can save personal views; sharing makes them visible to all.",
    actions: {
      share: { label: "Share with everyone", scoped: false },
    },
  },

  // ── Administration ─────────────────────────────────────────────────────────
  users: {
    label: "Users",
    group: "Administration",
    order: 30,
    description: "Accounts, reporting lines, BU / service line membership.",
    actions: {
      read: { label: "View", scoped: true },
      create: { label: "Add", scoped: false, requires: ["users.read"] },
      update: { label: "Edit", scoped: false, requires: ["users.read"] },
      deactivate: { label: "Activate / deactivate", scoped: false, requires: ["users.read"] },
      reset_password: { label: "Reset password", scoped: false, requires: ["users.read"] },
    },
  },
  roles: {
    label: "Roles & permissions",
    group: "Administration",
    order: 31,
    description: "Super admin always has every permission.",
    actions: {
      read: { label: "View", scoped: false },
      create: { label: "Add", scoped: false, requires: ["roles.read"] },
      update: { label: "Edit", scoped: false, requires: ["roles.read"] },
      delete: { label: "Delete", scoped: false, requires: ["roles.read"] },
      assign_permissions: { label: "Change permissions", scoped: false, requires: ["roles.read"] },
    },
  },
  org: {
    label: "Org structure",
    group: "Administration",
    order: 32,
    description: "Business units, service lines, departments, designations.",
    actions: {
      manage: { label: "Add / edit / deactivate", scoped: false },
    },
  },
  lookups: {
    label: "Lookups",
    group: "Administration",
    order: 33,
    description: "Pick-lists: industries, categories, sources, sales statuses ...",
    actions: {
      manage: { label: "Add / edit / deactivate", scoped: false },
    },
  },
  integrations: {
    label: "Integrations",
    group: "Administration",
    order: 34,
    description: "External services and pipeline step configuration.",
    actions: {
      manage: { label: "Configure", scoped: false },
    },
  },
  run_slots: {
    label: "Run slots",
    group: "Administration",
    order: 34.2,
    description: "How many pipeline runs people may start per day / week / month.",
    actions: {
      manage: { label: "Set run slots", scoped: false },
    },
  },
  system_alerts: {
    label: "System alerts",
    group: "Administration",
    order: 34.5,
    description: "Engine down, runs failing, server errors. Holders of View get the alert notifications.",
    actions: {
      read: { label: "View (and get alerts)", scoped: false },
      manage: { label: "Resolve", scoped: false, requires: ["system_alerts.read"] },
    },
  },
  audit: {
    label: "Audit",
    group: "Administration",
    order: 35,
    description: "Who did what, and login history.",
    actions: {
      view_login_history: { label: "View login history", scoped: false },
      view_audit_log: { label: "View audit log", scoped: false },
    },
  },
  recycle_bin: {
    label: "Recycle bin & undo",
    group: "Administration",
    order: 35.5,
    description: "Everything deleted or changed is kept — see it and put it back. Scope = whose changes.",
    actions: {
      read: { label: "View", scoped: true },
      restore: { label: "Restore / undo", scoped: true, requires: ["recycle_bin.read"] },
    },
  },
  support: {
    label: "Support tickets",
    group: "Administration",
    order: 35.8,
    description: "Anyone can report a problem or suggest a feature and follow their own tickets. These grants are for the people who fix them.",
    actions: {
      manage: { label: "See all tickets, triage, assign, ask to reproduce", scoped: false },
      diagnose: { label: "Run the AI diagnosis", scoped: false, requires: ["support.manage"] },
    },
  },
  notices: {
    label: "Notices",
    group: "Administration",
    order: 35.9,
    description: "Everyone receives notices. This grant is for sending them — a must-read notice opens at the person's next login and stays until they press “Got it”.",
    actions: {
      send: { label: "Send notices (incl. must-read) to people, a team, a role or everyone", scoped: false },
    },
  },
  help: {
    label: "Help & FAQs",
    group: "Administration",
    order: 36,
    description: "Reading help is open to everyone.",
    actions: {
      manage: { label: "Write / publish", scoped: false },
    },
  },
} as const satisfies Record<string, Module>;

type M = typeof MODULES;
export type ModuleKey = keyof M;
export type PermissionKey = {
  [K in ModuleKey]: `${K}.${keyof M[K]["actions"] & string}`;
}[ModuleKey];

const actionOf = (key: PermissionKey): Action => {
  const [mod, action] = key.split(".") as [ModuleKey, string];
  return (MODULES[mod].actions as Record<string, Action>)[action]!;
};

export const ALL_PERMISSION_KEYS = (Object.keys(MODULES) as ModuleKey[]).flatMap((mod) =>
  Object.keys(MODULES[mod].actions).map((a) => `${mod}.${a}` as PermissionKey),
);

export const isPermissionKey = (k: string): k is PermissionKey =>
  (ALL_PERMISSION_KEYS as string[]).includes(k);

export const isScopedAction = (key: PermissionKey): boolean => actionOf(key).scoped;

export const requiredBy = (key: PermissionKey): PermissionKey[] =>
  (actionOf(key).requires ?? []) as PermissionKey[];

// grants whose prerequisites aren't in the same set → [{ key, missing[] }]
export const findMissingRequirements = (keys: PermissionKey[]) => {
  const set = new Set(keys);
  return keys
    .map((key) => ({ key, missing: requiredBy(key).filter((r) => !set.has(r)) }))
    .filter((x) => x.missing.length);
};

export const SCOPE_DESCRIPTIONS = {
  OWN: "Only records I own",
  TEAM: "Me + users whose team lead is me",
  REPORTING: "Me + my direct reports",
  REPORTING_LINE: "Me + my entire reporting hierarchy",
  DEPARTMENT: "Everyone in my department",
  BU: "Everyone in my business units",
  ALL: "All records",
  ASSIGNED_CLIENTS: "CASPA Associate: every SPOC of the clients assigned to me (CSR line, validated e-mail)",
} as const;

// Keys renamed or split from the previous registry — used by
// scripts/permissions.migrate.ts to carry existing grants over.
export const LEGACY_KEY_MAP: Record<string, PermissionKey[]> = {
  "clients.view_financials": ["client_financials.read"],
  "admin.manage_users": ["users.create", "users.update", "users.deactivate", "users.reset_password"],
  "admin.manage_roles": ["roles.read", "roles.create", "roles.update", "roles.delete", "roles.assign_permissions"],
  "admin.manage_lookups": ["lookups.manage", "org.manage"],
  "admin.view_auth_logs": ["audit.view_login_history"],
  "admin.manage_help": ["help.manage"],
};

// What used to be covered implicitly by a broader key. A role holding the
// left key also gets the right keys, at the same scope.
export const IMPLIED_BY_LEGACY: Partial<Record<PermissionKey, PermissionKey[]>> = {
  "clients.read": [
    "client_notes.create",
    "client_documents.read",
    "client_programs.read",
    "outreach.read",
    "reports.read",
  ],
  "clients.update": [
    "client_locations.create",
    "client_locations.update",
    "client_locations.delete",
    "client_technologies.update",
    "client_technologies.delete",
  ],
};
