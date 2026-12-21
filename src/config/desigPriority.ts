// File: desigPriority.ts
// Path: src/config/desigPriority.ts
//
// SL12: CASPA's designation priority PER SERVICE LINE. The same file is kept in sift
// (src/features/campaigns/desigPriority.ts) and sift-backend (src/config/desigPriority.ts): edit both.
//
// • "Priority designations" (the Designation filter's default, ★ marks): a title counts when it has a
//   LEVEL word and a FUNCTION word, or one of the ALWAYS titles, and none of the EXCLUDE words.
//     CSR  view_spoc_csr_dashboard.php L441–487 (topic CSR / ESG / EHS / sustainability)
//     KaaS view_spoc_kaas_dashboard.php L460–533 (L&D, HR, tech, cloud, security, data, OEM vendors …)
//     TaaS view_spoc_taas_dashboard.php L464–503 (talent acquisition, recruitment, CHRO, CTO …)
//   The word lists below are copied out of the PHP by script, not by hand: lower-case POSIX regex pieces,
//   so Postgres `~` and JavaScript read them as MySQL REGEXP did.
// • Who is picked first (Create Campaign 25 / 50 / 100, WhatsApp auto-pick): b2ispoc_priorityOrderSql
//   (KaaS L2353: 39 L&D and tech ranks; TaaS L2266: talent-acquisition ranks); CSR keeps ccDesigRank.
// OEM is KaaS family (user, 21 Dec 2026) → the KaaS rules. ESG is filed under CSR.

export type DesigLine = "CSR" | "KAAS" | "TAAS";

/** the rules a service line uses: a service-line code or name (KAAS, KaaS, OEM, TAAS, CSR …) */
export function desigLine(sl?: string | null): DesigLine {
  const s = String(sl ?? "").trim().toUpperCase();
  if (s === "KAAS" || s === "OEM" || s.startsWith("KNOWLEDGE")) return "KAAS";
  if (s === "TAAS" || s.startsWith("TALENT")) return "TAAS";
  return "CSR";
}

const word = (ws: string[]) => `(^|[^a-z])(${ws.join("|")})([^a-z]|$)`;

const KAAS_LEVEL = ["vp", "vice[ -]?president", "svp", "avp", "evp", "dvp", "directors?", "head", "hod", "general manager", "gm", "chief", "agm", "dgm", "dy[.]? ?gen[.]? manager"];
const KAAS_FUNCTION = ["l ?&(amp;)? ?d", "learning", "trainings?", "academy", "academies", "universit(y|ies)", "capability", "capabilities", "competency", "competencies", "certifications?", "skilling", "talent", "organi[sz]ational development", "hr", "hrd", "human resources?", "people", "technolog(y|ies)", "tech", "engineering", "software", "it", "digital", "gcc", "global capability", "transformation", "cloud", "aws", "azure", "gcp", "google cloud", "devops", "sre", "platforms?", "finops", "security", "cyber", "cybersecurity", "infosec", "soc", "mss", "mdr", "siem", "grc", "iam", "pam", "appsec", "devsecops", "vulnerability", "threat", "internal audit", "audit", "risk", "compliance", "data", "analytics", "insights", "bi", "ai", "ml", "machine learning", "generative", "architecture", "business intelligence", "microsoft", "google", "cisco", "juniper", "aruba", "dell", "hpe", "netapp", "palo alto", "fortinet", "check ?point", "zscaler", "crowdstrike", "splunk", "okta", "cyberark", "sailpoint", "tenable", "qualys", "rapid7", "snowflake", "databricks", "informatica", "power ?bi", "tableau", "nvidia", "terraform", "ansible", "broadcom", "infrastructure", "infra", "networks?", "networking", "data cent(er|re)s?", "storage", "compute", "virtuali[sz]ation", "red ?hat", "vmware", "linux", "open ?source", "openshift", "itops", "it operations", "noc", "itsm", "servicenow", "automation", "aiops", "managed services", "erp", "sap", "s/4 ?hana", "oracle", "fusion", "netsuite", "dynamics", "d365", "power platform", "applications?", "finance systems", "finance transformation", "alliances?", "partners?", "partnerships?", "ecosystem", "coe", "cent(er|re) of excellence", "practices?", "delivery", "plant", "manufacturing", "industry 4([.]0)?", "smart factory", "operations", "operational excellence"];
const KAAS_ALWAYS = ["chro", "clo", "cio", "cto", "cdo", "ciso", "hrbp", "hr business partner", "training manager", "certification manager", "chief (learning|information|technology|digital|data|people|human resources?|hr|talent|information security|transformation|technical) officer", "(senior|sr[.]?)? ?(manager|lead|specialist|business partner|partner)[ ,&(:-]*((of|for|in) )?(the )?(l ?&(amp;)? ?d|learning( (&|&amp;|and) development)?|training( (&|&amp;|and) development)?|capability( building)?|academy|corporate university|certifications?|skilling|talent development|organi[sz]ational development|od|leadership development)", "(l ?&(amp;)? ?d|learning( (&|&amp;|and) development)?|training( (&|&amp;|and) development)?|capability( building)?|academy|corporate university|certifications?|skilling|talent development|organi[sz]ational development|od|leadership development)[ ,&(:-]*(senior |sr[.]? ?)?(manager|lead|specialist|business partner|partner)", "(senior|sr[.]?) ?manager[ ,&(:-]*((of|for|in) )?(the )?(it|information technology|technology|engineering|digital transformation|gcc|cloud|aws|azure|gcp|google cloud|devops|platform engineering|cyber ?security|information security|infosec|grc|soc|iam|appsec|devsecops|data (&|&amp;|and) analytics|data analytics|data engineering|bi|business intelligence|ai|ml|machine learning|artificial intelligence|it infra(structure)?|infrastructure|networks?|networking|itops|it operations|itsm|servicenow|enterprise applications?|erp|sap|oracle|ms dynamics|microsoft dynamics|dynamics|alliances?|partner programs?|partner ecosystem|coe|cent(er|re) of excellence|microsoft|cisco|red ?hat|vmware|splunk|fortinet|palo alto|zscaler|crowdstrike|okta|cyberark|snowflake|databricks|nvidia|industry 4([.]0)?|smart factory|automation|operational excellence|it risk|internal audit|finance systems|finance transformation)", "(it|information technology|technology|engineering|digital transformation|gcc|cloud|aws|azure|gcp|google cloud|devops|platform engineering|cyber ?security|information security|infosec|grc|soc|iam|appsec|devsecops|data (&|&amp;|and) analytics|data analytics|data engineering|bi|business intelligence|ai|ml|machine learning|artificial intelligence|it infra(structure)?|infrastructure|networks?|networking|itops|it operations|itsm|servicenow|enterprise applications?|erp|sap|oracle|ms dynamics|microsoft dynamics|dynamics|alliances?|partner programs?|partner ecosystem|coe|cent(er|re) of excellence|microsoft|cisco|red ?hat|vmware|splunk|fortinet|palo alto|zscaler|crowdstrike|okta|cyberark|snowflake|databricks|nvidia|industry 4([.]0)?|smart factory|automation|operational excellence|it risk|internal audit|finance systems|finance transformation)[ ,&(:-]*(senior|sr[.]?) ?manager", "((senior|sr|deputy|dy|assistant|asst|jr)[.]? ?)?manager.*[^a-z](engineering|it|information technology|information systems|mis|sap|r ?(&|&amp;) ?d|automation|manufacturing excellence)", "(engineering|it|information technology|information systems|mis|sap|r ?(&|&amp;) ?d|automation|manufacturing excellence)[^a-z].*manager"];
const KAAS_EXCLUDE = ["engineering stores?"];
const TAAS_LEVEL = ["vp", "vice[ -]?president", "svp", "avp", "evp", "dvp", "directors?", "head", "hod", "general manager", "gm", "chief"];
const TAAS_FUNCTION = ["talent", "talent acquisition", "acquisition", "recruitment", "recruiting", "hiring", "resourcing", "staffing", "contract staffing", "ta", "hr", "hrd", "human resources?", "people", "engineering", "technolog(y|ies)", "tech", "software", "software development", "product engineering", "it", "digital", "transformation", "gcc", "global capability", "capability cent(er|re)", "site", "captive", "enterprise architecture", "architecture", "applications?", "application development", "cloud", "aws", "azure", "gcp", "devops", "sre", "platforms?", "cyber", "cybersecurity", "security", "infosec", "soc", "mss", "data", "analytics", "bi", "ai", "ml", "erp", "sap", "oracle", "microsoft", "dynamics", "salesforce", "crm", "infrastructure", "infra", "networks?", "networking", "noc", "itops", "it operations", "managed services", "qa", "quality assurance", "testing", "delivery", "operations", "programs?", "programmes?", "projects?", "practices?", "business unit", "bu", "vendor management", "vendors?", "procurement", "sourcing", "rmg", "resource management", "alliances?", "partners?", "core banking", "digital banking", "plant it", "ot", "ot security", "industry 4([.]0)?", "clinical data", "quality systems", "validation", "regulatory it", "digital commerce", "e-?commerce", "supply chain technology", "supply chain systems", "oss", "bss", "e-?governance"];
const TAAS_ALWAYS = ["founder", "co-?founder", "ceo", "coo", "cfo", "md", "managing director", "cio", "cto", "cdo", "ciso", "chro", "hr manager", "it manager", "hrbp", "hr business partner", "partner manager", "alliance manager", "chief (executive|operating|financial|information|technology|technical|digital|data|people|human resources?|hr|talent|information security) officer", "(senior |sr[.]? ?)?(manager|lead|specialist|partner)[ ,&-]*(of )?(talent acquisition|talent|recruitment|recruiting|hiring|ta)", "(talent acquisition|talent|recruitment|recruiting|hiring|ta)[ ,&-]*(senior |sr[.]? ?)?(manager|lead|specialist|partner)", "recruiters?", "(senior|sr[.]?) ?manager[ ,&(:-]*((of|for|in) )?(the )?(it|information technology|technology|engineering|software development|software engineering|digital transformation|enterprise architecture|enterprise applications?|applications?|it infra(structure)?|networks?|networking|gcc|global capability cent(er|re)|cloud|devops|sre|cyber ?security|information security|infosec|data engineering|data (&|and) analytics|data analytics|bi|business intelligence|ai|ml|machine learning|artificial intelligence|sap|oracle|ms dynamics|microsoft dynamics|dynamics|erp|salesforce|crm|qa|quality assurance|testing|managed services|noc|talent acquisition|recruitment|recruiting|contract staffing|resource management|rmg|vendor management|plant it|ot security|core banking|digital banking|clinical data|regulatory it|supply chain systems|supply chain technology|e-?governance)", "(it|information technology|technology|engineering|software development|software engineering|digital transformation|enterprise architecture|enterprise applications?|applications?|it infra(structure)?|networks?|networking|gcc|global capability cent(er|re)|cloud|devops|sre|cyber ?security|information security|infosec|data engineering|data (&|and) analytics|data analytics|bi|business intelligence|ai|ml|machine learning|artificial intelligence|sap|oracle|ms dynamics|microsoft dynamics|dynamics|erp|salesforce|crm|qa|quality assurance|testing|managed services|noc|talent acquisition|recruitment|recruiting|contract staffing|resource management|rmg|vendor management|plant it|ot security|core banking|digital banking|clinical data|regulatory it|supply chain systems|supply chain technology|e-?governance)[ ,&(:-]*(senior|sr[.]?) ?manager"];

/** regex sources per line; `always` / `exclude` empty = not used */
export const DES_PRIORITY_RE: Record<DesigLine, { level: string; topic: string; always: string; exclude: string }> = {
  CSR: {
    topic: "(^|[^a-z])(csr|esg|ehs)([^a-z]|$)|sustainab|social responsib",
    level:
      "(^|[^a-z])(head|director|general manager|gm|dgm|agm|lead|senior manager|sr[.]? ?manager|chief|cso|program manager|programme manager|vice[ -]?president|vp|svp|avp|dvp|committee|chairman|chairperson)([^a-z]|$)",
    always: "",
    exclude: "",
  },
  KAAS: { level: word(KAAS_LEVEL), topic: word(KAAS_FUNCTION), always: word(KAAS_ALWAYS), exclude: word(KAAS_EXCLUDE) },
  TAAS: { level: word(TAAS_LEVEL), topic: word(TAAS_FUNCTION), always: word(TAAS_ALWAYS), exclude: "" },
};

const compiled = new Map<DesigLine, { level: RegExp; topic: RegExp; always: RegExp | null; exclude: RegExp | null }>();
const reOf = (line: DesigLine) => {
  let c = compiled.get(line);
  if (!c) {
    const r = DES_PRIORITY_RE[line];
    c = {
      level: new RegExp(r.level),
      topic: new RegExp(r.topic),
      always: r.always ? new RegExp(r.always) : null,
      exclude: r.exclude ? new RegExp(r.exclude) : null,
    };
    compiled.set(line, c);
  }
  return c;
};

/** CASPA b2ispoc_desIsPriority for one title */
export function isPriorityDesignation(line: DesigLine, designation?: string | null): boolean {
  const t = String(designation ?? "").trim().toLowerCase().replace(/&amp;/g, "&");
  if (!t) return false;
  const r = reOf(line);
  if (r.exclude?.test(t)) return false;
  if (r.always?.test(t)) return true;
  return r.level.test(t) && r.topic.test(t);
}

// ── who is picked first: bigger = first ─────────────────────────────────────────────────────────

/** CASPA ccDesigRank (CSR page, 16 Nov 2026) */
function csrScore(t: string) {
  const topic = /\bcsr\b|corporate social|social responsib|sustainab|\besg\b|\behs\b/.test(t) ? 50 : 0;
  if (/chief [a-z&,\s]*officer|\bc[a-z]o\b|executive director|whole[- ]time director|committee (chair|member)|chairman|chairperson/.test(t))
    return 200 + topic;
  if (/deputy general manager|assistant general manager|\bdgm\b|\bagm\b|chief manager|deputy head|senior manager|sr\.? manager|program(me)? manager|project manager|\blead\b/.test(t))
    return 300 + topic;
  if (/vice[- ]president|\bvp\b|\bsvp\b|\bavp\b|\bevp\b/.test(t)) return 100 + topic;
  if (/\bhead\b|\bdirector\b|general manager|\bgm\b/.test(t)) return 400 + topic;
  if (/manager/.test(t)) return 30;
  if (/executive|officer|coordinator|analyst|associate/.test(t)) return 10;
  return 0;
}

const has = (t: string, x: string) => t.includes(x);
const w = (t: string, re: string) => new RegExp(`(^|[^a-z])(${re})([^a-z]|$)`).test(t);

/** CASPA KaaS b2ispoc_priorityOrderSql: rank 1 (Chief Learning Officer) … 39 (any other L&D person), else none */
function kaasRank(t: string): number {
  const learn = has(t, "learning") || w(t, "l ?& ?d");
  const train = has(t, "training") && !has(t, "placement");
  const head = has(t, "head");
  const vp = has(t, "vice president") || w(t, "a?vp") || w(t, "svp") || w(t, "evp");
  const dir = has(t, "director") && !has(t, "managing director");
  const mgr = has(t, "manager");
  const it = w(t, "it") || has(t, "information technology");
  const tech = w(t, "technolog(y|ies)") && !has(t, "information technology");
  const biz = has(t, "sales") || has(t, "marketing") || has(t, "business development") || has(t, "media") || w(t, "gtm");
  const ai = (w(t, "ai") || has(t, "artificial intelligence")) && !biz;
  const data = w(t, "data") && !biz;
  const digi = has(t, "digital transformation") || (has(t, "digital") && !biz);
  const ent = has(t, "enterprise learning");
  const corp = has(t, "corporate training");
  const ttr = has(t, "technical training");
  const rules: boolean[] = [
    has(t, "chief learning") || w(t, "clo"), // 1 Chief Learning Officer
    head && learn && !ent, // 2 Head of L&D
    vp && learn && !ent, // 3 VP - L&D
    dir && learn, // 4 Director - L&D
    head && train && !corp && !ttr, // 5 Head of Training
    train && mgr && !corp && !ttr, // 6 Training Manager
    learn && mgr, // 7 L&D Manager
    corp && mgr, // 8 Corporate Training Manager
    head && corp, // 9 Head of Corporate Training
    head && ent, // 10 Head of Enterprise Learning
    vp && ent, // 11 VP - Enterprise Learning
    dir && train, // 12 Director - Training & Development
    head && ttr, // 13 Head of Technical Training
    ttr && mgr, // 14 Technical Training Manager
    head && it, // 15 Head of IT
    head && tech, // 16 Head of Technology
    head && ai, // 17 Head of AI
    head && data, // 18 Head of Data
    head && digi, // 19 Head of Digital Transformation
    vp && (it || tech), // 20 VP - IT / Technology
    vp && ai, // 21 VP - AI
    vp && digi, // 22 VP - Digital Transformation
    w(t, "cio") || has(t, "chief information officer"), // 23 CIO
    w(t, "chief ai") || has(t, "chief artificial intelligence") || w(t, "caio"), // 24 Chief AI Officer
    has(t, "chief data officer") || (w(t, "cdo") && !has(t, "digital")), // 25 Chief Data Officer
    (has(t, "chief data") && has(t, "analytic")) || w(t, "cdao"), // 26 Chief Data & Analytics Officer
    has(t, "chief digital") && !has(t, "marketing"), // 27 Chief Digital Officer
    has(t, "chief transformation"), // 28 Chief Transformation Officer
    w(t, "cto") || has(t, "chief technology officer") || has(t, "chief technical officer"), // 29 CTO
    head && has(t, "enterprise architect"), // 30 Head of Enterprise Architecture
    head && has(t, "enterprise system"), // 31 Head of Enterprise Systems
    dir && it, // 32 Director - IT
    dir && tech, // 33 Director - Technology
    dir && digi, // 34 Director - Digital Transformation
    w(t, "coo") || has(t, "chief operating officer"), // 35 COO
    has(t, "managing director") || w(t, "md"), // 36 Managing Director
    w(t, "ceo") || has(t, "chief executive officer"), // 37 CEO
    has(t, "founder"), // 38 Founder
    (learn || train || has(t, "skill")) && !has(t, "placement"), // 39 any other L&D / training / skilling person
  ];
  const i = rules.indexOf(true);
  return i < 0 ? 999 : i + 1;
}

/** CASPA TaaS b2ispoc_priorityOrderSql: 10 (Head of Talent Acquisition) … 110 (HR Manager), else none */
function taasRank(t: string): number {
  const ta = has(t, "talent acquisition");
  const hr = w(t, "hr") || has(t, "human resource");
  const it = w(t, "it") || has(t, "information technology");
  const top = has(t, "head") || has(t, "vice president") || w(t, "vp");
  if (has(t, "head") && (ta || w(t, "ta"))) return 10;
  if (has(t, "head") && has(t, "recruit")) return 20;
  if (ta && has(t, "manager") && (has(t, "senior") || w(t, "sr"))) return 30;
  if (ta && has(t, "lead") && !has(t, "specialist")) return 32;
  if (ta && has(t, "manager")) return 35;
  if (has(t, "recruit") && has(t, "manager")) return 40;
  if ((ta || has(t, "recruit")) && has(t, "specialist")) return 50;
  if (w(t, "cto") || has(t, "chief technology officer") || has(t, "chief technical officer") || (has(t, "technology") && !has(t, "information technology") && top))
    return 60;
  if (w(t, "chro") || has(t, "chief human resource") || (hr && top)) return 70;
  if (w(t, "cio") || has(t, "chief information officer") || (it && top)) return 80;
  if (w(t, "cpo") || has(t, "chief people officer") || has(t, "chief procurement officer")) return 90;
  if (has(t, "director") || has(t, "general manager") || w(t, "gm")) return 100;
  if (has(t, "manager") && hr) return 110;
  return 999;
}

/** bigger = picked first (CSR: ccDesigRank; KaaS / TaaS: 1000 − CASPA's rank, 0 when unranked) */
export function desigScore(line: DesigLine, designation?: string | null): number {
  const t = String(designation ?? "").toLowerCase().replace(/&amp;/g, "&");
  if (line === "CSR") return csrScore(t);
  const r = line === "KAAS" ? kaasRank(t) : taasRank(t);
  return r >= 999 ? 0 : 1000 - r;
}
