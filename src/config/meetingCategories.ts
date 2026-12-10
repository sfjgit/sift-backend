// File: meetingCategories.ts
// Path: src/config/meetingCategories.ts
//
// The bridge between CASPA's meeting fields and the standard ones (10 Dec 2026).
// Both are written on every save, so the phone app keeps working on the old ones until it is
// moved across; when it is, delete this file and the two legacy columns with it.

/** CASPA's 23 category strings → the Lookup MEETING_CATEGORY codes that replaced them */
export const LEGACY_MEETING_CATEGORY: Record<string, string> = {
  "Enterprise -CSR": "ENT_CSR",
  "Enterprise -KaaS": "ENT_KAAS",
  "Enterprise -OEM": "ENT_OEM",
  "Enterprise -TaaS": "ENT_TAAS",
  "B2I -KaaS_Students": "B2I_KAAS_STUDENTS",
  "B2I -OEM": "B2I_OEM",
  "B2I -Faculty Deployment": "B2I_FACULTY_DEPLOYMENT",
  "B2I -Faculty Training": "B2I_FACULTY_TRAINING",
  "B2I -CSR": "B2I_CSR",
  // the one with nothing after the dash
  "B2G_Skilling -": "B2G_SKILLING_OTHER",
  "B2G_Skilling -CPSU Scheme Training": "B2G_SKILLING_CPSU",
  "B2G_Skilling -SPSU Scheme Training": "B2G_SKILLING_SPSU",
  "B2G_Skilling -OEM": "B2G_SKILLING_OEM",
  "B2G_Skilling -TaaS": "B2G_SKILLING_TAAS",
  "B2G_Skilling -CSR": "B2G_SKILLING_CSR",
  "B2G_PSU -KaaS": "B2G_PSU_KAAS",
  "B2G_PSU -OEM": "B2G_PSU_OEM",
  "B2G_PSU -TaaS": "B2G_PSU_TAAS",
  "B2G_PSU -CSR": "B2G_PSU_CSR",
  "Global -KaaS": "GLOBAL_KAAS",
  "Global -OEM": "GLOBAL_OEM",
  "Global -TaaS": "GLOBAL_TAAS",
  "Global -CSR": "GLOBAL_CSR",
};

/** the legacy string for a code, so the phone app still reads what it expects */
export const CODE_TO_LEGACY_CATEGORY: Record<string, string> = Object.fromEntries(
  Object.entries(LEGACY_MEETING_CATEGORY).map(([legacy, code]) => [code, legacy]),
);

/**
 * Read a rupee amount out of whatever CASPA accepted: "5 lakhs", "5L", "₹5,00,000", "1.2 Cr",
 * "25k", "TBD". Returns null when there is no number in it — which is most of the point:
 * "TBD" was being stored in a revenue field and nobody could tell.
 */
export function parseRupees(text: string | null | undefined): number | null {
  if (!text) return null;
  const digits = text.replace(/[^0-9.]/g, "");
  if (!/^[0-9]+(\.[0-9]+)?$/.test(digits)) return null;
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  const t = text.toLowerCase();
  if (/crore|\bcr\b/.test(t)) return n * 1e7;
  if (/lakh|lac|\bl\b/.test(t)) return n * 1e5;
  if (/thousand|\bk\b/.test(t)) return n * 1e3;
  return n;
}

/** the text form the phone app shows, kept in step with the number */
export const formatRupees = (n: number | null | undefined): string | null =>
  n == null ? null : `₹${new Intl.NumberFormat("en-IN").format(n)}`;
