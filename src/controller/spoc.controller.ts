// File: spoc.controller.ts
// Path: src/controller/spoc.controller.ts

import { hiddenColumnsFor } from "@/controller/columnAccess.controller";
import { Request, Response } from "express";
import { CallStatus, Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { swr } from "@/utils/swrCache";
import { assertFillOnly, assertSuperAdmin } from "@/services/editLock.service";
import { getReportingLineIds, isUserInScope, ownedSpocWhere, spocScopeSql, spocScopeWhere } from "@/services/scope.service";
import { assertLookupIds, assertLookups } from "@/services/lookup.service";
import { logClientActivity } from "@/services/clientActivity.service";
import { toNameKey } from "@/utils/names";
import { notifyUsers } from "@/services/notification.service";
import { clientFilterWhere, workedClient, workedSpoc } from "@/controller/spocClientFilters";
import { idsetWhere } from "@/controller/spocIdList.controller";
import { calendlyFor } from "@/services/calendly.service";
import { emailUsers, workEmailHtml } from "@/services/email.service";
import type { PermissionMap } from "@/services/permission.service";
import { definedOnly, pageMeta, toSkipTake } from "@/utils/pagination";
import { ApiError, notFound } from "@/utils/httpError";
import { linkSpocPersons, otherRoles, syncPersonFromSpoc } from "@/services/person.service";
import { addContacts, mergeSpocs, setContactStatus, spocContacts } from "@/services/spocContact.service";
import type {
  BulkAssignSpocsInput,
  BulkUpdateSpocsInput,
  CreateSpocInput,
  ListSpocsQuery,
  SpocApprovalInput,
  UpdateSpocInput,
} from "@/validators/client.validators";
import { listSpocsQuery } from "@/validators/client.validators";
import { z } from "zod";

const listSpocsQueryForExport = listSpocsQuery.omit({ page: true, limit: true });

const PERSON = { id: true, firstName: true, lastName: true } as const;
const LOOKUP = { id: true, code: true, label: true } as const;

const SPOC_SELECT = {
  id: true,
  // the human behind this role — one person can be a SPOC at several clients (send to a person once)
  personId: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  designation: true,
  department: true,
  linkedinUrl: true,
  seniority: true,
  totalExpYears: true,
  currentOrgExpYears: true,
  emailStatus: true,
  validationScore: true,
  validationBand: true,
  validatedAt: true,
  validationChecks: true,
  fieldSources: true,
  reviewFlag: true,
  reviewReason: true,
  approvalStatus: true,
  approvedAt: true,
  approvalNote: true,
  approvedBy: { select: { id: true, firstName: true, lastName: true } },
  isPrimary: true,
  isActive: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  // the client-level columns CASPA's roster carries: industry, category, employee size,
  // group, listed, CSR spend. Three small joins on a page of 50 — the column chooser decides
  // which of them are actually shown.
  client: {
    select: {
      id: true,
      name: true,
      company: {
        select: {
          industry: { select: LOOKUP },
          category: { select: LOOKUP },
          employeeSize: { select: LOOKUP },
          groupName: true,
          isListed: true,
          yearOfIncorporation: true,
          subCategory: true,
        },
      },
      csr: {
        select: {
          latestFy: true,
          latestSpentRs: true,
          csrEligible: true,
          // CASPA grid columns: CSR Category band, Authorised Category, IT Expenses
          caspaCsrCategory: true,
          authorisedCategory: true,
          itExpenses: true,
        },
      },
      // CASPA "State" / "Pincode" (client side — the SPOC's own are SPOC State / SPOC Pincode)
      locations: {
        select: { state: true, city: true, pincode: true },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        take: 1,
      },
      // SL14 — CASPA's Annual Revenue column (tbl_csr.annual_revenue): the latest year that has a figure
      corporateFinancials: {
        where: { revenueRs: { not: null } },
        select: { fy: true, revenueRs: true },
        orderBy: { fy: "desc" },
        take: 1,
      },
    },
  },
  handler: { select: PERSON },
  addedBy: { select: PERSON },
  businessUnit: { select: { id: true, name: true } },
  serviceLine: { select: { id: true, name: true } },
  location: { select: { id: true, name: true, city: true, state: true } },
  source: { select: LOOKUP },
  emailSource: { select: LOOKUP },
  salesStatus: { select: LOOKUP },
  // sales marks
  erp: true,
  dataFlag: true,
  dataFlagAt: true,
  dataFlagBy: { select: PERSON },
  keyAccountUser: { select: PERSON },
  // lead qualification (MQL / SQL / Call Priority)
  leadStage: true,
  leadStageAt: true,
  leadStageBy: { select: PERSON },
  callPriority: true,
  callPriorityAt: true,
  projectIds: true,
  projectSetAt: true,
  projectSetBy: { select: PERSON },
  // CASPA SPOC profile
  phone2: true,
  phone3: true,
  state: true,
  district: true,
  city: true,
  pincode: true,
  address: true,
  distanceKm: true, // CASPA "Distance (km)" from our nearest office
  callConnected: true,
  callStatus: true,
  callStatusAt: true,
  lastCallAt: true,
  roleCategory: { select: LOOKUP },
  decisionAuthority: { select: LOOKUP },
  orgType: { select: LOOKUP },
  revenueBand: { select: LOOKUP },
  // how many campaign messages this SPOC has had (CASPA's "WhatsApp Msgs" column)
  _count: { select: { campaignRecipients: true } },
} as const satisfies Prisma.ClientSpocSelect;

// field names as people say them, for the timeline ("Updated mobile 2, city")
const FIELD_LABELS: Record<string, string> = {
  firstName: "first name",
  lastName: "last name",
  phone: "mobile",
  phone2: "mobile 2",
  phone3: "mobile 3",
  linkedinUrl: "LinkedIn",
  totalExpYears: "total experience",
  currentOrgExpYears: "experience at this org",
  businessUnitId: "business unit",
  serviceLineId: "service line",
  locationId: "office",
  sourceId: "source",
  emailSourceId: "email source",
  isPrimary: "primary SPOC",
  erp: "ERP",
  dataFlag: "data flag",
  projectIds: "projects",
  callConnected: "call connected",
  roleCategoryId: "role category",
  decisionAuthorityId: "decision authority",
  orgTypeId: "organization type",
  revenueBandId: "SPOC revenue",
};
const fieldLabel = (k: string) => FIELD_LABELS[k] ?? k;

const fullNameOf = (p: { firstName: string; lastName: string | null }) => `${p.firstName} ${p.lastName ?? ""}`.trim();

// who set a mark and when — stamped whenever the mark itself is sent
const markStamps = (
  body: { dataFlag?: unknown; projectIds?: unknown },
  userId: string,
): Prisma.ClientSpocUncheckedUpdateInput => {
  const now = new Date();
  return {
    ...(body.dataFlag !== undefined && { dataFlagById: body.dataFlag ? userId : null, dataFlagAt: body.dataFlag ? now : null }),
    ...(body.projectIds !== undefined && { projectSetById: userId, projectSetAt: now }),
  };
};

// ── field mask ───────────────────────────────────────────────────────────────

export const toSpocResponse = <T extends { email: string | null; phone: string | null }>(
  spoc: T,
  map: PermissionMap,
): T =>
  map["spocs.view_contact"]
    ? spoc
    : { ...spoc, email: null, phone: null, ...("phone2" in spoc && { phone2: null, phone3: null }) };

const spocLookups = (body: UpdateSpocInput) =>
  assertLookups({
    sourceId: [body.sourceId, "SPOC_SOURCE"],
    emailSourceId: [body.emailSourceId, "EMAIL_SOURCE"],
    salesStatusId: [body.salesStatusId, "SALES_STATUS"],
    roleCategoryId: [body.roleCategoryId, "SPOC_ROLE"],
    decisionAuthorityId: [body.decisionAuthorityId, "DECISION_AUTHORITY"],
    orgTypeId: [body.orgTypeId, "ORG_TYPE"],
    revenueBandId: [body.revenueBandId, "REVENUE_BAND"],
  });

// location must be an active address of the SPOC's own client
const assertLocation = async (clientId: string, locationId: string | null | undefined) => {
  if (!locationId) return;
  const found = await prisma.clientLocation.count({
    where: { id: locationId, clientId, isActive: true },
  });
  if (!found) throw ApiError(400, "Location does not belong to this client", "INVALID_LOCATION");
};

// SPOC by id within the caller's scope for this action — out of scope = 404
const findSpocInScope = async (req: Request, id: string) => {
  const spoc = await prisma.clientSpoc.findFirst({
    where: { id, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: {
      id: true,
      clientId: true,
      firstName: true,
      lastName: true,
      handlerId: true,
      isActive: true,
      client: { select: { name: true } },
    },
  });
  if (!spoc) throw notFound("SPOC");
  return spoc;
};

// handler must be an active user inside the caller's scope
const assertAssignable = async (req: Request, userId: string) => {
  const target = await prisma.user.findUnique({
    where: { id: userId },
    select: { isActive: true },
  });
  if (!target?.isActive) throw ApiError(400, "Handler not found or inactive", "INVALID_HANDLER");
  if (!(await isUserInScope(req.user, req.scope!, userId))) {
    throw ApiError(403, "Cannot assign to this user", "FORBIDDEN");
  }
};

// data flag filter; with none picked, "both wrong" SPOCs stay out of lists (as in CASPA)
const dataFlagWhere = (picked: ListSpocsQuery["dataFlag"]): Prisma.ClientSpocWhereInput => {
  if (!picked?.length) return { OR: [{ dataFlag: null }, { dataFlag: { not: "BOTH_WRONG" } }] };
  const flags = picked.filter((f): f is Exclude<typeof f, "NONE"> => f !== "NONE");
  return {
    OR: [...(picked.includes("NONE") ? [{ dataFlag: null }] : []), ...(flags.length ? [{ dataFlag: { in: flags } }] : [])],
  };
};

// the list filters — shared by GET /spocs and GET /spocs/stats
/** who is asking: the route's req, or the assistant with the user's spocs.read grant */
export type Asker = { user: Request["user"]; scope?: Request["scope"] | true | null | undefined };
export const scopeOf = async (who: Asker) => (who.scope === true || who.scope == null ? {} : spocScopeWhere(who.user, who.scope));

/** email / phone / linkedin / designation as the column they actually live in */
const contactCol = (f: string) => (f === "linkedin" ? "linkedinUrl" : f);
const isBlank = (f: string): Prisma.ClientSpocWhereInput =>
  ({ OR: [{ [contactCol(f)]: null }, { [contactCol(f)]: "" }] }) as Prisma.ClientSpocWhereInput;
const isFilled = (f: string): Prisma.ClientSpocWhereInput =>
  ({ AND: [{ [contactCol(f)]: { not: null } }, { [contactCol(f)]: { not: "" } }] }) as Prisma.ClientSpocWhereInput;

/**
 * The SPOC Dashboard's chips — "Missing data", "Has data", "Duplicate email".
 * They are returned as a LIST, not merged into one object: each can contribute its own AND/OR,
 * and spreading several of them into a single object would have the last one silently win.
 * Several of either side are ANDed, so has=email,phone is CASPA's "Has email & mobile".
 */
const contactChips = async (q: ListSpocsQuery): Promise<Prisma.ClientSpocWhereInput[]> => {
  const out: Prisma.ClientSpocWhereInput[] = [];

  for (const m of q.missing ?? []) {
    // "any" = at least one way of reaching them is blank
    if (m === "any") out.push({ OR: [isBlank("email"), isBlank("phone"), isBlank("linkedin")] });
    else out.push(isBlank(m));
  }
  for (const h of q.has ?? []) out.push(isFilled(h));

  if (q.duplicateEmail) {
    // an address that belongs to more than one SPOC row. Counted across every SPOC, not just
    // the ones this user may see: an address shared by two people is shared whoever is looking.
    const dupes = await prisma.clientSpoc.groupBy({
      by: ["email"],
      where: { AND: [isFilled("email"), { isActive: true }] },
      _count: { email: true },
      having: { email: { _count: { gt: 1 } } },
    });
    out.push({ email: { in: dupes.map((d) => d.email).filter((e): e is string => !!e) } });
  }
  if (q.duplicateMobile) {
    // SL3: a number (its last 10 digits) on more than one active SPOC row, whoever is looking
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      WITH m AS (
        SELECT id, right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) AS n FROM "ClientSpoc"
        WHERE "isActive" AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
      )
      SELECT id FROM m WHERE n IN (SELECT n FROM m GROUP BY n HAVING count(*) > 1)`;
    out.push({ id: { in: rows.map((r) => r.id) } });
  }
  return out;
};

/**
 * CASPA's Worked / WhatsApp / Programmes chips, as roster filters.
 *
 * They sit as their own entries in the outer AND rather than inside the main object, because
 * "worked" is an OR across four tables and would collide with the search's OR.
 */
const chipWhere = (q: ListSpocsQuery): Prisma.ClientSpocWhereInput[] => {
  const out: Prisma.ClientSpocWhereInput[] = [];

  // CASPA's Worked chips (b2ispoc_workedCond) — see spocClientFilters.ts
  if (q.worked === "yes") out.push(workedSpoc);
  if (q.worked === "no") out.push({ NOT: workedSpoc });
  if (q.worked === "cyes") out.push({ client: workedClient });
  if (q.worked === "cno") out.push({ client: { NOT: workedClient } });

  // a campaign message actually went out (queued does not count as sent)
  const sent: Prisma.ClientSpocWhereInput = {
    campaignRecipients: { some: { sentAt: { not: null } } },
  };
  if (q.wa === "sent") out.push(sent);
  if (q.wa === "not") out.push({ NOT: sent });
  if (q.reached?.includes("mailed")) out.push({ campaignRecipients: { some: { campaign: { channel: "EMAIL" } } } });
  if (q.reached?.includes("whatsapp"))
    out.push({ campaignRecipients: { some: { sentAt: { not: null }, campaign: { channel: "WHATSAPP" } } } });
  if (q.csrCategory?.length) {
    const named = q.csrCategory.filter((v) => v !== "N/A");
    out.push({
      OR: [
        ...(named.length ? [{ client: { csr: { caspaCsrCategory: { in: named } } } }] : []),
        ...(q.csrCategory.includes("N/A")
          ? [{ client: { OR: [{ csr: { is: null } }, { csr: { caspaCsrCategory: null } }] } }]
          : []),
      ],
    });
  }

  // (CASPA's Programs chips, ?prog=, are applied in clientFilterWhere — they need a lookup)

  // drill-down from the "SPOCs by state" chart. "Not recorded" is the blank bar, and blanks are
  // NULL in this table (verified), so it asks for NULL rather than ''.
  if (q.state?.length) {
    const named = q.state.filter((v) => v !== "Not recorded");
    const or: Prisma.ClientSpocWhereInput[] = named.length ? [{ state: { in: named } }] : [];
    if (q.state.length !== named.length) or.push({ state: null });
    out.push({ OR: or });
  }

  // ── the filter panel. Each one is its own AND entry, so they stack. ──
  const sp: Prisma.ClientSpocWhereInput = {};
  if (q.district?.length) sp.district = { in: q.district };
  if (q.city?.length) sp.city = { in: q.city };
  if (q.pincode?.length) sp.pincode = { in: q.pincode };
  if (q.seniority?.length) sp.seniority = { in: q.seniority };
  if (q.designation) sp.designation = { contains: q.designation, mode: "insensitive" };
  if (q.roleCategoryId?.length) sp.roleCategoryId = { in: q.roleCategoryId };
  if (q.decisionAuthorityId?.length) sp.decisionAuthorityId = { in: q.decisionAuthorityId };
  if (q.orgTypeId?.length) sp.orgTypeId = { in: q.orgTypeId };
  if (q.revenueBandId?.length) sp.revenueBandId = { in: q.revenueBandId };
  if (q.sourceId?.length) sp.sourceId = { in: q.sourceId };
  if (Object.keys(sp).length) out.push(sp);

  // the client behind the SPOC (ClientCompany maps to the ClientRegistration table)
  const co: Prisma.ClientCompanyWhereInput = {};
  if (q.clientCategoryId?.length) co.categoryId = { in: q.clientCategoryId };
  if (q.industryId?.length) co.industryId = { in: q.industryId };
  if (q.employeeSizeId?.length) co.employeeSizeId = { in: q.employeeSizeId };
  if (q.groupName) co.groupName = { contains: q.groupName, mode: "insensitive" };
  if (q.listed) co.isListed = q.listed === "yes";
  if (Object.keys(co).length) out.push({ client: { company: co } });

  if (q.csrFy?.length) out.push({ client: { csr: { latestFy: { in: q.csrFy } } } });

  return out;
};

/**
 * CASPA's segment tabs, copied rule for rule from combined_spoc_dashboard.php:962–996.
 *
 *   IT        the client's industry matches one of these keywords …
 *   Non-IT    … and everything else, INCLUDING clients with no industry on file
 *   Implementor / Donor   the client's CSR role
 *
 * The exclusion is CASPA's own: "Telecommunications & Internet Services" contains the word
 * "internet" but is not an IT company, so it always lands in Non-IT.
 *
 * CASPA's fifth tab, IT-Expenses, is not here: we do not carry an IT-expenses figure at all.
 */
const IT_INDUSTRY_KEYWORDS = [
  "information technology",
  "it/computers",
  "software",
  "internet",
  "online classified",
];

const isItClient: Prisma.ClientSpocWhereInput = {
  client: {
    company: {
      AND: [
        {
          OR: IT_INDUSTRY_KEYWORDS.map((k) => ({
            industry: { label: { contains: k, mode: "insensitive" as const } },
          })),
        },
        {
          NOT: {
            AND: [
              { industry: { label: { contains: "telecommunications", mode: "insensitive" } } },
              { industry: { label: { contains: "internet services", mode: "insensitive" } } },
            ],
          },
        },
      ],
    },
  },
};

const csrRole = (code: string): Prisma.ClientSpocWhereInput => ({
  client: { csr: { csrRole: { code } } },
});

export const SEGMENTS = ["it", "nonit", "itexp", "impl", "donor"] as const;
export type Segment = (typeof SEGMENTS)[number];

export const segmentWhere = (seg: Segment | undefined): Prisma.ClientSpocWhereInput | null => {
  switch (seg) {
    case "it":
      return isItClient;
    // "or no industry on file" is deliberate — CASPA's `industry IS NULL OR NOT isIt`
    case "nonit":
      return { NOT: isItClient };
    // CASPA IT-Expenses tab: clients with tbl_csr.it_expenses on file
    case "itexp":
      return { client: { csr: { AND: [{ itExpenses: { not: null } }, { itExpenses: { not: "" } }] } } };
    case "impl":
      return csrRole("IMPLEMENTING_AGENCY");
    case "donor":
      return csrRole("DONOR");
    default:
      return null;
  }
};

export const spocListWhere = async (req: Asker, q: ListSpocsQuery): Promise<Prisma.ClientSpocWhereInput> => ({
    AND: [
      await scopeOf(req),
      ...(await contactChips(q)),
      ...chipWhere(q),
      ...(await clientFilterWhere(q)),
      ...(q.idset ? [await idsetWhere(req, q.idset)] : []),
      ...(segmentWhere(q.segment) ? [segmentWhere(q.segment)!] : []),
      {
        isActive: q.isActive,
        client: { deletedAt: null },
        ...(q.ids?.length && { id: { in: q.ids } }),
        ...(q.clientId && { clientId: q.clientId }),
        ...(q.handlerId?.length && { handlerId: { in: q.handlerId } }),
        ...(q.assignedTo?.length && { client: { deletedAt: null, assignments: { some: { endedAt: null, role: "SALES", userId: { in: q.assignedTo } } } } }),
        ...((q.modFrom || q.modTo) && {
          updatedAt: {
            ...(q.modFrom && { gte: new Date(`${q.modFrom}T00:00:00+05:30`) }),
            ...(q.modTo && { lt: new Date(new Date(`${q.modTo}T00:00:00+05:30`).getTime() + 86_400_000) }),
          },
        }),
        ...(q.callStatus?.length && {
          OR: [
            ...(q.callStatus.includes("NONE") ? [{ callStatus: null }] : []),
            { callStatus: { in: q.callStatus.filter((c) => c !== "NONE") as CallStatus[] } },
          ],
        }),
        // (the contact chips are applied in contactChips above)
        ...(q.businessUnitId?.length && { businessUnitId: { in: q.businessUnitId } }),
        ...(q.serviceLineId?.length && { serviceLineId: { in: q.serviceLineId } }),
        ...(q.salesStatusId?.length && { salesStatusId: { in: q.salesStatusId } }),
        ...(q.emailStatus?.length && { emailStatus: { in: q.emailStatus } }),
        ...(q.validationBand?.length && { validationBand: { in: q.validationBand } }),
        ...(q.approvalStatus?.length && { approvalStatus: { in: q.approvalStatus } }),
        ...(q.reviewFlag !== undefined && { reviewFlag: q.reviewFlag }),
        ...(q.leadStage?.length && { leadStage: { in: q.leadStage } }),
        ...(q.callPriority !== undefined && { callPriority: q.callPriority }),
        ...(q.keyAccount === "me" && { keyAccountUserId: req.user.id }),
        ...(q.keyAccount === "any" && { keyAccountUserId: { not: null } }),
        ...(q.keyAccount === "none" && { keyAccountUserId: null }),
        ...(q.projectId?.length && { projectIds: { hasSome: q.projectId } }),
        ...(q.erp && { erp: { contains: q.erp, mode: "insensitive" } }),
        ...(q.search && {
          // every word must be found somewhere: "Reliance head", or a first and a last name
          AND: q.search.split(/\s+/).filter(Boolean).slice(0, 8).map((word) => ({
            OR: [
              ...(["firstName", "lastName", "email", "designation"] as const).map((field) => ({
                [field]: { contains: word, mode: "insensitive" as const },
              })),
              { client: { name: { contains: word, mode: "insensitive" as const } } },
            ],
          })),
        }),
      },
      dataFlagWhere(q.dataFlag),
      // Mine / My team: SPOCs they handle — for an Associate, the SPOCs of their assigned clients
      ...(q.handledBy === "me" ? [ownedSpocWhere(req.scope, [req.user.id])] : []),
      ...(q.handledBy === "team" ? [ownedSpocWhere(req.scope, [req.user.id, ...(await getReportingLineIds(req.user.id))])] : []),
    ],
});

/**
 * Ordering for the roster.
 *
 * Two rules taken straight from CASPA's QueryBuilder::buildOrderBy:
 *   • blanks sink to the bottom whatever the direction — sorting by email should
 *     show you emails, not a screen of dashes
 *   • the id is always the final tiebreak, so paging can never repeat or skip a
 *     row when many share a value
 *
 * Every blank in this table is NULL (verified: zero empty strings across email,
 * phone, designation and state), so `nulls: "last"` is enough — no raw SQL.
 */
const SPOC_NULLABLE_SORTS = ["designation", "email", "phone", "state", "validationScore"] as const;

const spocOrderBy = (q: ListSpocsQuery): Prisma.ClientSpocOrderByWithRelationInput[] => {
  const dir = q.sortDir;
  const key = q.sortBy;
  // the grid's "Name" column shows first + last, so sorting it must use both —
  // otherwise every "A." lands in id order and the column looks unsorted
  if (key === "firstName")
    // a missing last name reads as "" inside the full name, so it leads in asc and trails in desc
    return [
      { firstName: dir },
      { lastName: { sort: dir, nulls: dir === "asc" ? "first" : "last" } },
      { id: "asc" },
    ];
  const primary: Prisma.ClientSpocOrderByWithRelationInput =
    key === "clientName"
      ? { client: { name: dir } }
      : (SPOC_NULLABLE_SORTS as readonly string[]).includes(key)
        ? ({ [key]: { sort: dir, nulls: "last" } } as Prisma.ClientSpocOrderByWithRelationInput)
        : ({ [key]: dir } as Prisma.ClientSpocOrderByWithRelationInput);
  return [primary, { id: "asc" }];
};

/**
 * CASPA's `filter_options` endpoint: what to put IN the filter dropdowns.
 *
 * State, district, city, seniority and CSR financial year are free text in the data, not
 * look-ups, so the only honest option list is the one the data actually contains. All of them
 * come back in one round trip, each capped, commonest first — a dropdown nobody can scroll is
 * not a filter.
 *
 * Deliberately NOT narrowed by the filters already applied: you pick from everything available
 * in your scope, otherwise choosing one filter silently empties the next dropdown.
 */
export const EMPTY_LIST_QUERY = {
  page: 1,
  limit: 1,
  sortBy: "createdAt",
  sortDir: "desc",
} as unknown as ListSpocsQuery;

// GET /spocs/segments — the segment tabs' sizes under the filters set (every filter but the tab
// itself), for when the panel narrows the list: "IT 21,275" above a UAE-only grid is wrong.
// Cached a short while like the other counts; keyed per user ("my key accounts" depends on who asks).
export const spocSegmentCounts = async (req: Request, res: Response) => {
  const q = { ...(req.validatedQuery as ListSpocsQuery), segment: undefined };
  const { value } = await swr(`seg:${req.user.tenantId}:${req.user.id}:${JSON.stringify(q)}`, async () => {
    const base = await spocListWhere(req, q);
    const [all, it, impl, donor, itexp] = await Promise.all([
      prisma.clientSpoc.count({ where: base }),
      prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("it")!] } }),
      prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("impl")!] } }),
      prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("donor")!] } }),
      prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("itexp")!] } }),
    ]);
    return { all, it, nonit: Math.max(0, all - it), itexp, impl, donor };
  });
  res.json({ success: true, data: value });
};

export const spocFilterOptions = async (req: Request, res: Response) => {
  // depends on scope only (no query), so everyone with ALL shares one entry
  const key = `fo:${req.user.tenantId}:${req.scope === "ALL" ? "*" : req.user.id}`;
  const { value } = await swr(key, () => computeFilterOptions(req));
  res.json({ success: true, data: value });
};

async function computeFilterOptions(req: Request) {
  const scope = await spocScopeSql(req.user, req.scope!);
  const mine = scope ? Prisma.sql`AND ${scope}` : Prisma.empty;

  const rows = await prisma.$queryRaw<{ dim: string; value: string; n: number }[]>`
    WITH scoped AS (
      SELECT s.state, s.district, s.city, s.seniority, s."clientId"
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId"
      WHERE s."isActive" = true AND c."deletedAt" IS NULL ${mine}
    )
    (SELECT 'state' AS dim, btrim(state) AS value, COUNT(*)::int AS n FROM scoped
      WHERE btrim(COALESCE(state, '')) <> '' GROUP BY 2 ORDER BY 3 DESC LIMIT 100)
    UNION ALL
    (SELECT 'district', btrim(district), COUNT(*)::int FROM scoped
      WHERE btrim(COALESCE(district, '')) <> '' GROUP BY 2 ORDER BY 3 DESC LIMIT 300)
    UNION ALL
    (SELECT 'city', btrim(city), COUNT(*)::int FROM scoped
      WHERE btrim(COALESCE(city, '')) <> '' GROUP BY 2 ORDER BY 3 DESC LIMIT 300)
    UNION ALL
    (SELECT 'seniority', btrim(seniority), COUNT(*)::int FROM scoped
      WHERE btrim(COALESCE(seniority, '')) <> '' GROUP BY 2 ORDER BY 3 DESC LIMIT 50)
    UNION ALL
    (SELECT 'csrFy', btrim(f."latestFy"), COUNT(*)::int
      FROM scoped sc JOIN "ClientCsr" f ON f."clientId" = sc."clientId"
      WHERE btrim(COALESCE(f."latestFy", '')) <> '' GROUP BY 2 ORDER BY 3 DESC LIMIT 30)
    UNION ALL
    (SELECT 'csrCategory', btrim(f."caspaCsrCategory"), COUNT(*)::int
      FROM scoped sc JOIN "ClientCsr" f ON f."clientId" = sc."clientId"
      WHERE btrim(COALESCE(f."caspaCsrCategory", '')) <> '' GROUP BY 2 ORDER BY 3 DESC LIMIT 60)`;

  const take = (dim: string) =>
    rows.filter((r) => r.dim === dim).map(({ value, n }) => ({ value, label: value, count: n }));

  // CASPA's TOTAL, and how big each segment tab is. Scope only — no filters — because TOTAL is
  // the number the FILTERED figure is measured against, and a tab that would open empty should
  // say so before it is clicked rather than after.
  const base = await spocListWhere(req, { ...EMPTY_LIST_QUERY } as ListSpocsQuery);
  const [total, it, impl, donor, itexp] = await Promise.all([
    prisma.clientSpoc.count({ where: base }),
    prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("it")!] } }),
    prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("impl")!] } }),
    prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("donor")!] } }),
    prisma.clientSpoc.count({ where: { AND: [base, segmentWhere("itexp")!] } }),
  ]);

  return {
      state: take("state"),
      district: take("district"),
      city: take("city"),
      seniority: take("seniority"),
      csrFy: take("csrFy"),
      csrCategory: take("csrCategory"),
      total,
      segments: { all: total, it, nonit: Math.max(0, total - it), itexp, impl, donor },
  };
}

// ── GET /spocs
// SL4 — CASPA stripSensitiveFields (view_spoc_csr_dashboard.php L827): a column an admin hid from a role
// (Column access, table "workspace") is not only off screen, it is not sent. Keys = the workspace column keys.
export const redactSpocRow = <T extends Record<string, unknown>>(row: T, hidden: Set<string>): T => {
  if (!hidden.size) return row;
  const r = row as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const client = r.client ? { ...r.client } : r.client;
  if (client && hidden.has("category") && client.company) client.company = { ...client.company, category: null };
  if (client && hidden.has("csrSpent")) client.csr = null;
  if (client && hidden.has("revenue")) client.corporateFinancials = [];
  // the newer CASPA columns, each hideable on its own
  const csrOff: [string, string][] = [["csrCategory", "caspaCsrCategory"], ["authorisedCategory", "authorisedCategory"], ["itExpenses", "itExpenses"], ["csrEligible", "csrEligible"]];
  if (client?.csr && csrOff.some(([k]) => hidden.has(k))) {
    client.csr = { ...client.csr };
    for (const [k, f] of csrOff) if (hidden.has(k)) client.csr[f] = null;
  }
  if (client && hidden.has("clientState")) client.locations = [];
  const caspaId = r.caspaId && {
    ...r.caspaId,
    ...(hidden.has("caspaClientId") && { client: null }),
    ...(hidden.has("caspaSpocId") && { spoc: null }),
  };
  const programs = r.programs && (hidden.has("skilling") || hidden.has("placement"))
    ? { skilling: hidden.has("skilling") ? null : r.programs.skilling, placement: hidden.has("placement") ? null : r.programs.placement }
    : r.programs;
  return { ...row, client, ...(r.caspaId && { caspaId }), ...(r.programs && { programs }) };
};

// The page's total, cached per (tenant, user, query) — COUNT(*) over ~300k rows is ~250 ms even on
// an index-only scan, so it must not sit on the critical path. Short TTL: the rows are always exact;
// only the "total / last-page" number can be up to a minute stale (e.g. right after a new SPOC).
const spocTotal = (req: Request, q: ListSpocsQuery, where: Prisma.ClientSpocWhereInput) =>
  swr(
    `spoc-count:${req.user.tenantId}:${req.user.id}:${JSON.stringify(q)}`,
    () => prisma.clientSpoc.count({ where }),
    { freshMs: 60_000, maxMs: 10 * 60_000 },
  ).then((r) => r.value);

export const listSpocs = async (req: Request, res: Response) => {
  const q = req.validatedQuery as ListSpocsQuery;
  const where = await spocListWhere(req, q);

  // Two steps: the page's ids (filter + sort + page), then those rows in full. In one query
  // (relationJoins) the planner mixed the filter into the joins and a client-country filter took
  // 4.8 s for 50 rows; ids 0.23 s + rows by id 0.43 s. Order and paging are step one's.
  const page = await prisma.clientSpoc.findMany({ where, select: { id: true }, orderBy: spocOrderBy(q), ...toSkipTake(q) });
  const at = new Map(page.map((p, i) => [p.id, i]));

  // Paint-first: the rows, the total and the column mask run in parallel — the total no longer
  // gates the rows. The per-row ENRICHMENT (CASPA's email/WhatsApp ticks, Calendly line, Assigned
  // Sales, Comments, Open tasks, CASPA ids, Programs, Campaigns-run) is NOT fetched here; the client
  // asks for it per visible page via POST /spocs/row-extras, so the table paints from this response
  // and fills those cells in a beat later. Every one of those columns is optional on the row type.
  const [spocs, total, hidden] = await Promise.all([
    page.length
      ? prisma.clientSpoc
          .findMany({ where: { id: { in: [...at.keys()] } }, select: SPOC_SELECT })
          .then((rows) => rows.sort((a, b) => at.get(a.id)! - at.get(b.id)!))
      : Promise.resolve([] as Awaited<ReturnType<typeof prisma.clientSpoc.findMany>>),
    spocTotal(req, q, where),
    hiddenColumnsFor("workspace", req.user),
  ]);

  res.json({
    success: true,
    data: spocs.map((s) => redactSpocRow(toSpocResponse(s, req.permissions!), hidden)),
    meta: pageMeta(total, q.page, q.limit),
  });
};

// POST /spocs/row-extras { ids } — the deferred enrichment for one visible page (paint-first, 29 Dec).
// CASPA's email/WhatsApp ticks, Calendly line, Assigned Sales, Comments, Open tasks, CASPA ids,
// Programs, Campaigns-run. Scoped exactly like the list, so only in-scope ids come back.
export const spocRowExtrasBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) });
export const spocRowExtras = async (req: Request, res: Response) => {
  const { ids } = req.validatedBody as z.infer<typeof spocRowExtrasBody>;
  const scoped = await prisma.clientSpoc.findMany({
    where: { AND: [await scopeOf(req), { id: { in: ids } }] },
    select: { id: true, phone: true, client: { select: { id: true } } },
  });
  if (!scoped.length) {
    res.json({ success: true, data: {} });
    return;
  }
  const [reach, extras, meet, hidden] = await Promise.all([
    reachFor(scoped.map((s) => s.id)),
    rowExtras(scoped),
    calendlyFor(scoped),
    hiddenColumnsFor("workspace", req.user),
  ]);
  // Only caspaId / programs are column-hideable in the enrichment set; redact them inline (NOT via
  // redactSpocRow — that injects a `client` key, which would blank the row's client on the merge).
  const redact = <T extends { caspaId?: unknown; programs?: unknown }>(e: T): T => {
    if (!hidden.size) return e;
    const c = e.caspaId as { spoc: number | null; client: number | null } | undefined;
    const p = e.programs as { skilling: number | null; placement: number | null } | undefined;
    return {
      ...e,
      ...(c && { caspaId: { spoc: hidden.has("caspaSpocId") ? null : c.spoc, client: hidden.has("caspaClientId") ? null : c.client } }),
      ...(p && { programs: { skilling: hidden.has("skilling") ? null : p.skilling, placement: hidden.has("placement") ? null : p.placement } }),
    };
  };
  const out: Record<string, unknown> = {};
  for (const s of scoped) {
    out[s.id] = redact({
      reach: { ...(reach.get(s.id) ?? EMPTY_REACH), meet: meet.get(s.id) ?? null },
      ...extras(s),
    });
  }
  res.json({ success: true, data: out });
};

// CASPA's ticks under email / mobile (L21587): "N campaign mails ›" with ✓ when one was delivered,
// "💬 N WhatsApp msgs ›" with ✓ when one went out. One grouped query for the page.
const EMPTY_REACH = { mails: 0, mailDelivered: false, mailReplied: false, wa: 0, waSent: false, waReplied: false };
const DELIVERED_LIKE = new Set(["DELIVERED", "OPENED", "CLICKED", "REPLIED", "UNSUBSCRIBED"]);
export const reachFor = async (spocIds: string[]) => {
  const out = new Map<string, typeof EMPTY_REACH>();
  if (!spocIds.length) return out;
  const rows = await prisma.campaignRecipient.findMany({
    where: { spocId: { in: spocIds }, sentAt: { not: null } },
    select: { spocId: true, status: true, campaign: { select: { channel: true } } },
  });
  for (const r of rows) {
    const o = out.get(r.spocId) ?? { ...EMPTY_REACH };
    if (r.campaign.channel === "EMAIL") {
      o.mails++;
      if (DELIVERED_LIKE.has(r.status)) o.mailDelivered = true;
      if (r.status === "REPLIED") o.mailReplied = true;
    } else {
      o.wa++;
      if (r.status !== "FAILED") o.waSent = true;
      if (r.status === "REPLIED") o.waReplied = true;
    }
    out.set(r.spocId, o);
  }
  return out;
};

// CASPA grid columns that need a look across tables, for the page only: Assigned Sales (the client's
// current assignees), Comments (count + newest, CASPA shows the newest inline), open Tasks, and the
// CASPA ids (Client ID / SPOC ID). Three grouped queries for the whole page.
const rowExtras = async (spocs: { id: string; client: { id: string } }[]) => {
  const spocIds = spocs.map((s) => s.id);
  const clientIds = [...new Set(spocs.map((s) => s.client.id))];
  const [assign, notes, latest, tasks, ids] = await Promise.all([
    prisma.clientAssignment.findMany({
      where: { clientId: { in: clientIds }, endedAt: null, role: "SALES" },
      select: { clientId: true, user: { select: { id: true, firstName: true, lastName: true } } },
    }),
    prisma.clientNote.groupBy({ by: ["spocId"], where: { spocId: { in: spocIds } }, _count: true }),
    prisma.clientNote.findMany({
      where: { spocId: { in: spocIds } },
      orderBy: { createdAt: "desc" },
      distinct: ["spocId"],
      select: { spocId: true, content: true, createdAt: true, author: { select: { firstName: true, lastName: true } } },
    }),
    prisma.workTask.groupBy({ by: ["spocId"], where: { spocId: { in: spocIds }, status: "OPEN" }, _count: true }),
    prisma.clientSpoc.findMany({ where: { id: { in: spocIds } }, select: { id: true, legacyCaspaId: true, client: { select: { legacyCaspaId: true } } } }),
  ]);
  // CASPA "Skilling Programs" / "Placement Execution": how many on file. Counted in SQL — the JSON
  // itself runs to megabytes for some clients and has no place in a page of 50 rows.
  // CASPA "Client Campaigns" / "SPOC Campaigns": distinct campaigns that reached the client / the SPOC.
  const [progs, campC, campS] = clientIds.length
    ? await Promise.all([
        prisma.$queryRaw<{ clientId: string; sk: number | null; pl: number | null }[]>`
          SELECT "clientId",
                 CASE WHEN jsonb_typeof("skillingPrograms") = 'array' THEN jsonb_array_length("skillingPrograms") END::int AS sk,
                 CASE WHEN jsonb_typeof("placementPrograms") = 'array' THEN jsonb_array_length("placementPrograms") END::int AS pl
            FROM "ClientCsr" WHERE "clientId" = ANY(${clientIds})`,
        prisma.$queryRaw<{ id: string; n: number }[]>`
          SELECT s."clientId" AS id, COUNT(DISTINCT r."campaignId")::int AS n
            FROM "CampaignRecipient" r JOIN "ClientSpoc" s ON s.id = r."spocId"
           WHERE s."clientId" = ANY(${clientIds}) AND r."sentAt" IS NOT NULL GROUP BY 1`,
        prisma.$queryRaw<{ id: string; n: number }[]>`
          SELECT r."spocId" AS id, COUNT(DISTINCT r."campaignId")::int AS n
            FROM "CampaignRecipient" r
           WHERE r."spocId" = ANY(${spocIds}) AND r."sentAt" IS NOT NULL GROUP BY 1`,
      ])
    : [[], [], []];
  const progN = new Map(progs.map((p) => [p.clientId, { skilling: p.sk ?? 0, placement: p.pl ?? 0 }]));
  const campClient = new Map(campC.map((c) => [c.id, c.n]));
  const campSpoc = new Map(campS.map((c) => [c.id, c.n]));
  const sales = new Map<string, { id: string; name: string }[]>();
  for (const a of assign) sales.set(a.clientId, [...(sales.get(a.clientId) ?? []), { id: a.user.id, name: `${a.user.firstName} ${a.user.lastName}`.trim() }]);
  const noteN = new Map(notes.map((n) => [n.spocId, n._count]));
  const noteLast = new Map(latest.map((n) => [n.spocId, { text: n.content.slice(0, 300), at: n.createdAt, by: `${n.author.firstName} ${n.author.lastName}`.trim() }]));
  const taskN = new Map(tasks.map((t) => [t.spocId, t._count]));
  const caspa = new Map(ids.map((i) => [i.id, { spoc: i.legacyCaspaId, client: i.client.legacyCaspaId }]));
  return (s: { id: string; client: { id: string } }) => ({
    assignedSales: sales.get(s.client.id) ?? [],
    comments: { count: noteN.get(s.id) ?? 0, latest: noteLast.get(s.id) ?? null },
    openTasks: taskN.get(s.id) ?? 0,
    caspaId: caspa.get(s.id) ?? { spoc: null, client: null },
    programs: progN.get(s.client.id) ?? { skilling: 0, placement: 0 },
    campaignsRun: { client: campClient.get(s.client.id) ?? 0, spoc: campSpoc.get(s.id) ?? 0 },
  });
};

// ── GET /spocs/export — CASPA "📥 Export CSV": the whole filtered roster (same filters as the grid,
// or ?ids= for "Export selected"), CASPA's column order plus ours. Contacts are masked exactly as on
// screen (toSpocResponse + view_contact). Capped at 50,000 rows, read in pages of 2,000.
const EXPORT_CAP = 50_000;
export const exportSpocs = async (req: Request, res: Response) => writeSpocCsv(req, res, req.validatedQuery as ListSpocsQuery);

/** POST /spocs/export { ids } — "📥 Export selected" (too many ids for a URL) */
export const exportSelectedBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(EXPORT_CAP) });
export const exportSelectedSpocs = async (req: Request, res: Response) => {
  const { ids } = req.validatedBody as z.infer<typeof exportSelectedBody>;
  // the same defaults the GET gets (isActive etc.), with only the ids set
  const q = { ...(listSpocsQueryForExport.parse({}) as ListSpocsQuery), ids };
  return writeSpocCsv(req, res, q);
};

const writeSpocCsv = async (req: Request, res: Response, q: ListSpocsQuery) => {
  const where = await spocListWhere(req, q);
  const hidden = await hiddenColumnsFor("workspace", req.user); // SL4: a hidden column is blank in the file too
  const off = (key: string, v: unknown) => (hidden.has(key) ? "" : v);
  const csvCell = (v: unknown) => {
    const t = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString().replace("T", " ").slice(0, 16) : String(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const head = [
    "Client ID", "Client", "Industry", "Category", "CSR Spent (Rs)", "CSR FY", "CSR Category", "Authorised Category",
    "IT Expenses", "CSR Eligible", "Client State", "Client Pincode", "Skilling Programs", "Placement Execution",
    "Client Campaigns", "SPOC Campaigns", "SPOC ID", "SPOC Name", "Designation",
    "Department", "Email", "Mobile", "Mobile 2", "LinkedIn", "State", "District", "City", "Pincode", "Distance (km)", "SPOC By",
    "Assigned Sales", "Lead stage", "Call status", "Sales status", "Business unit", "Service line",
    "Campaign mails", "Mail delivered", "WhatsApp msgs", "WhatsApp sent", "Comments", "Latest comment", "Open tasks", "Added", "Updated",
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="spocs-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.write("\ufeff" + head.join(",") + "\n");
  let cursor: string | undefined;
  let written = 0;
  while (written < EXPORT_CAP) {
    const page = await prisma.clientSpoc.findMany({
      where,
      select: { ...SPOC_SELECT, legacyCaspaId: true },
      orderBy: { id: "asc" },
      take: Math.min(2000, EXPORT_CAP - written),
      ...(cursor && { skip: 1, cursor: { id: cursor } }),
    });
    if (!page.length) break;
    const [reach, extras] = await Promise.all([reachFor(page.map((s) => s.id)), rowExtras(page)]);
    const name = (u: { firstName: string; lastName: string | null } | null | undefined) => (u ? `${u.firstName} ${u.lastName ?? ""}`.trim() : "");
    for (const raw of page) {
      const s = toSpocResponse(raw, req.permissions!);
      const x = extras(raw);
      const r = reach.get(raw.id) ?? EMPTY_REACH;
      res.write(
        [
          off("caspaClientId", x.caspaId.client), raw.client.name, raw.client.company?.industry?.label,
          off("category", raw.client.company?.category?.label), off("csrSpent", raw.client.csr?.latestSpentRs),
          off("csrSpent", raw.client.csr?.latestFy), off("csrCategory", raw.client.csr?.caspaCsrCategory),
          off("authorisedCategory", raw.client.csr?.authorisedCategory), off("itExpenses", raw.client.csr?.itExpenses),
          off("csrEligible", raw.client.csr?.csrEligible == null ? "" : raw.client.csr.csrEligible ? "Yes" : "No"),
          off("clientState", raw.client.locations[0]?.state), off("clientState", raw.client.locations[0]?.pincode),
          off("skilling", x.programs.skilling), off("placement", x.programs.placement), x.campaignsRun.client, x.campaignsRun.spoc,
          off("caspaSpocId", x.caspaId.spoc), name(raw), raw.designation,
          raw.department, s.email, s.phone, (s as { phone2?: string | null }).phone2, raw.linkedinUrl, raw.state, raw.district, raw.city, raw.pincode,
          raw.distanceKm,
          name(raw.handler), x.assignedSales.map((a) => a.name).join("; "), raw.leadStage, raw.callStatus, raw.salesStatus?.label,
          raw.businessUnit?.name, raw.serviceLine?.name, r.mails, r.mails ? (r.mailDelivered ? "Yes" : "No") : "", r.wa,
          r.wa ? (r.waSent ? "Yes" : "No") : "", x.comments.count, x.comments.latest?.text, x.openTasks, raw.createdAt, raw.updatedAt,
        ].map(csvCell).join(",") + "\n",
      );
    }
    written += page.length;
    cursor = page[page.length - 1]!.id;
    if (page.length < 2000) break;
  }
  res.end();
};

// ── GET /spocs/:id — includes handler history
export const getSpocById = async (req: Request, res: Response) => {
  const { id } = req.validatedParams;

  const spoc = await prisma.clientSpoc.findFirst({
    where: { id, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: {
      ...SPOC_SELECT,
      validationChecks: true,
      assignments: {
        select: {
          id: true,
          reason: true,
          assignedAt: true,
          endedAt: true,
          assignedTo: { select: PERSON },
          assignedBy: { select: PERSON },
        },
        orderBy: { assignedAt: "desc" },
      },
    },
  });
  if (!spoc) throw notFound("SPOC");

  // the same person's roles at other clients ("Also works with") — only clients this user may see
  const alsoWorksWith = await otherRoles(id, await spocScopeWhere(req.user, req.scope!));
  // every email / phone / LinkedIn known for the person (main ones marked)
  const contacts = await spocContacts(id);
  res.json({ success: true, data: { ...toSpocResponse(spoc, req.permissions!), alsoWorksWith, contacts } });
};

// ── POST /spocs — handler must be in the caller's spocs.create scope
export const createSpoc = async (req: Request, res: Response) => {
  const body = req.validatedBody as CreateSpocInput;

  const client = await prisma.client.findFirst({
    where: { id: body.clientId, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!client) throw notFound("Client");

  await assertAssignable(req, body.handlerId);
  await spocLookups(body);
  await assertLookupIds(body.projectIds, "PROJECT", "projectIds");
  await assertLocation(client.id, body.locationId);
  await assertEmailFreeAtClient(client.id, body.email);

  const spoc = await prisma.$transaction(async (tx) => {
    const s = await tx.clientSpoc.create({
      data: {
        ...definedOnly(body),
        ...(markStamps(body, req.user.id) as object),
        tenantId: req.user.tenantId,
        nameKey: toNameKey(body.firstName, body.lastName),
        addedById: req.user.id,
        // added by a person = already vetted; pipeline SPOCs start PENDING
        approvalStatus: "APPROVED",
        approvedById: req.user.id,
        approvedAt: new Date(),
        assignments: {
          create: { assignedToId: body.handlerId, assignedById: req.user.id },
        },
      },
      select: SPOC_SELECT,
    });

    const name = `${s.firstName} ${s.lastName ?? ""}`.trim();

    await logClientActivity(tx, {
      clientId: client.id,
      spocId: s.id,
      actorId: req.user.id,
      type: "SPOC_ADDED",
      summary: `SPOC ${name} added`,
    });

    await notifyUsers(tx, [body.handlerId], req.user.id, {
      type: "SPOC_ASSIGNED",
      title: `New SPOC assigned: ${name}`,
      body: `${client.name}`,
      referenceId: s.id,
      referenceType: "SPOC",
    });

    return s;
  });
  // the human behind it — an existing person when their personal email / name + mobile is already known
  await linkSpocPersons([spoc.id]);

  res.status(201).json({
    success: true,
    message: "SPOC added",
    data: toSpocResponse(spoc, req.permissions!),
  });
};

// ── PATCH /spocs/:id
/** one email = one SPOC row per client (the same person at another client is another row of the same Person) */
const assertEmailFreeAtClient = async (clientId: string, email?: string | null, exceptId?: string) => {
  const e = email?.trim();
  if (!e) return;
  const taken = await prisma.clientSpoc.findFirst({
    where: { clientId, isActive: true, email: { equals: e, mode: "insensitive" }, ...(exceptId && { id: { not: exceptId } }) },
    select: { firstName: true, lastName: true },
  });
  if (taken) throw ApiError(409, `${[taken.firstName, taken.lastName].filter(Boolean).join(" ")} at this client already has that email`, "DUPLICATE_EMAIL");
};

/** changeable by anyone allowed to update SPOCs — the rest is data (fill-only unless super admin) */
const SPOC_WORK_FIELDS = ["salesStatusId", "callConnected", "dataFlag", "isPrimary", "notes", "projectIds", "projectMode"] as const;

export const updateSpoc = async (req: Request, res: Response) => {
  const { id } = req.validatedParams;
  const body = req.validatedBody as UpdateSpocInput;

  const existing = await findSpocInScope(req, id);
  // filled contact data: only a super admin changes it; sales status / call status / flags / notes are work
  const full = await prisma.clientSpoc.findUnique({ where: { id } });
  if (full) assertFillOnly(req.user, full, body, SPOC_WORK_FIELDS);
  await spocLookups(body);
  await assertLookupIds(body.projectIds, "PROJECT", "projectIds");
  await assertLocation(existing.clientId, body.locationId);
  if (body.email !== undefined) await assertEmailFreeAtClient(existing.clientId, body.email, id);

  const data: Prisma.ClientSpocUncheckedUpdateInput = definedOnly(body);
  const stamps = markStamps(body, req.user.id);

  if (body.firstName !== undefined || body.lastName !== undefined) {
    data.nameKey = toNameKey(
      body.firstName ?? existing.firstName,
      body.lastName !== undefined ? body.lastName : existing.lastName,
    );
  }

  // status history: CASPA overwrote the status; here every change is a timeline row
  const before =
    body.salesStatusId !== undefined
      ? await prisma.clientSpoc.findUnique({
          where: { id },
          select: { salesStatusId: true, salesStatus: { select: { label: true } } },
        })
      : null;
  const statusChanged = !!before && before.salesStatusId !== (body.salesStatusId ?? null);

  const updated = await prisma.$transaction(async (tx) => {
    const s = await tx.clientSpoc.update({
      where: { id },
      data: { ...data, ...stamps, workedAt: new Date() }, // a person worked it (CASPA updated_at)
      select: SPOC_SELECT,
    });

    if (statusChanged) {
      await logClientActivity(tx, {
        clientId: existing.clientId,
        spocId: id,
        actorId: req.user.id,
        type: "SALES_STATUS_CHANGED",
        summary: `${before!.salesStatus?.label ?? "No status"} → ${s.salesStatus?.label ?? "No status"}`,
        meta: { from: before!.salesStatusId, to: s.salesStatus?.id ?? null },
      });
    }
    const others = Object.keys(data).filter((k) => k !== "nameKey" && k !== "salesStatusId");
    if (others.length) {
      await logClientActivity(tx, {
        clientId: existing.clientId,
        spocId: id,
        actorId: req.user.id,
        type: "SPOC_UPDATED",
        summary: `Updated ${others.map(fieldLabel).join(", ")}`,
      });
    }

    return s;
  });
  // same human, other clients: their name / email / phone / LinkedIn follow
  await syncPersonFromSpoc(id, {
    firstName: body.firstName, lastName: body.lastName, email: body.email, phone: body.phone, linkedinUrl: body.linkedinUrl,
  });

  res.json({
    success: true,
    message: "SPOC updated",
    data: toSpocResponse(updated, req.permissions!),
  });
};

// ── PATCH /spocs/:id/assign — record in scope AND target in scope
export const assignSpoc = async (req: Request, res: Response) => {
  const { id } = req.validatedParams;
  const { assignToId, reason } = req.validatedBody;

  const spoc = await findSpocInScope(req, id);
  if (!spoc.isActive) throw ApiError(400, "SPOC is inactive", "SPOC_INACTIVE");
  if (spoc.handlerId === assignToId) {
    throw ApiError(400, "SPOC is already assigned to this user", "SAME_HANDLER");
  }
  await assertAssignable(req, assignToId);

  const now = new Date();
  const name = `${spoc.firstName} ${spoc.lastName ?? ""}`.trim();

  const updated = await prisma.$transaction(async (tx) => {
    await tx.clientSpocAssignment.updateMany({
      where: { spocId: id, endedAt: null },
      data: { endedAt: now },
    });
    await tx.clientSpocAssignment.create({
      data: {
        spocId: id,
        assignedToId: assignToId,
        assignedById: req.user.id,
        reason: reason ?? null,
        assignedAt: now,
      },
    });

    const s = await tx.clientSpoc.update({
      where: { id },
      data: { handlerId: assignToId },
      select: SPOC_SELECT,
    });

    await logClientActivity(tx, {
      clientId: spoc.clientId,
      spocId: id,
      actorId: req.user.id,
      type: "SPOC_REASSIGNED",
      summary: `SPOC ${name} reassigned`,
      meta: { fromUserId: spoc.handlerId, toUserId: assignToId, reason: reason ?? null },
    });

    await notifyUsers(tx, [assignToId], req.user.id, {
      type: "SPOC_ASSIGNED",
      title: `SPOC assigned to you: ${name}`,
      body: spoc.client.name,
      referenceId: id,
      referenceType: "SPOC",
    });

    return s;
  });

  emailUsers([assignToId], `SPOC assigned to you: ${name}`, workEmailHtml({
    title: `${name} (${spoc.client.name}) is now your SPOC`,
    lines: [`${`${req.user.firstName} ${req.user.lastName}`.trim()} assigned this SPOC to you.`, ...(reason ? [`Reason: ${reason}`] : [])],
    link: `/spocs/${id}`,
    button: "Open the SPOC",
  }));
  res.json({
    success: true,
    message: "SPOC reassigned",
    data: toSpocResponse(updated, req.permissions!),
  });
};

// ── DELETE /spocs/:id — soft: deactivate, history stays
export const deleteSpoc = async (req: Request, res: Response) => {
  assertSuperAdmin(req.user, "delete a SPOC");
  const { id } = req.validatedParams;
  const spoc = await findSpocInScope(req, id);
  if (!spoc.isActive) throw ApiError(400, "SPOC is already inactive", "SPOC_INACTIVE");

  await prisma.$transaction(async (tx) => {
    await tx.clientSpoc.update({ where: { id }, data: { isActive: false } });
    await logClientActivity(tx, {
      clientId: spoc.clientId,
      spocId: id,
      actorId: req.user.id,
      type: "SPOC_UPDATED",
      summary: `SPOC ${`${spoc.firstName} ${spoc.lastName ?? ""}`.trim()} deactivated`,
    });
  });

  res.json({ success: true, message: "SPOC removed" });
};

// ── PATCH /spocs/bulk-assign — assignSpoc's rules per SPOC; one notification
export const bulkAssignSpocs = async (req: Request, res: Response) => {
  const { spocIds, assignToId, reason } = req.validatedBody as BulkAssignSpocsInput;

  // target is the same for every row — a bad target fails the whole request
  await assertAssignable(req, assignToId);

  const found = await prisma.clientSpoc.findMany({
    where: { id: { in: spocIds }, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: {
      id: true,
      clientId: true,
      firstName: true,
      lastName: true,
      handlerId: true,
      isActive: true,
    },
  });
  const byId = new Map(found.map((s) => [s.id, s]));

  const skipped: { id: string; reason: string }[] = [];
  const eligible: typeof found = [];
  for (const id of spocIds) {
    const s = byId.get(id);
    // out of scope looks the same as missing
    if (!s) skipped.push({ id, reason: "SPOC not found" });
    else if (!s.isActive) skipped.push({ id, reason: "SPOC is inactive" });
    else if (s.handlerId === assignToId) {
      skipped.push({ id, reason: "SPOC is already assigned to this user" });
    } else eligible.push(s);
  }

  if (eligible.length) {
    const now = new Date();
    const ids = eligible.map((s) => s.id);

    await prisma.$transaction(
      async (tx) => {
        await tx.clientSpocAssignment.updateMany({
          where: { spocId: { in: ids }, endedAt: null },
          data: { endedAt: now },
        });
        await tx.clientSpocAssignment.createMany({
          data: ids.map((spocId) => ({
            spocId,
            assignedToId: assignToId,
            assignedById: req.user.id,
            reason: reason ?? null,
            assignedAt: now,
          })),
        });
        await tx.clientSpoc.updateMany({
          where: { id: { in: ids } },
          data: { handlerId: assignToId },
        });

        for (const s of eligible) {
          await logClientActivity(tx, {
            clientId: s.clientId,
            spocId: s.id,
            actorId: req.user.id,
            type: "SPOC_REASSIGNED",
            summary: `SPOC ${`${s.firstName} ${s.lastName ?? ""}`.trim()} reassigned`,
            meta: {
              fromUserId: s.handlerId,
              toUserId: assignToId,
              reason: reason ?? null,
              bulk: true,
            },
          });
        }

        const first = eligible[0]!;
        await notifyUsers(tx, [assignToId], req.user.id, {
          type: "SPOC_ASSIGNED",
          title:
            eligible.length === 1
              ? `SPOC assigned to you: ${`${first.firstName} ${first.lastName ?? ""}`.trim()}`
              : `${eligible.length} SPOCs assigned to you`,
          body: reason ?? null,
          referenceId: first.id,
          referenceType: "SPOC",
        });
      },
      { timeout: 30_000 }, // up to 200 activity rows
    );
  }

  if (eligible.length)
    emailUsers([assignToId], `${eligible.length} SPOC${eligible.length === 1 ? "" : "s"} assigned to you`, workEmailHtml({
      title: `${eligible.length} SPOC${eligible.length === 1 ? " was" : "s were"} assigned to you`,
      lines: [`${`${req.user.firstName} ${req.user.lastName}`.trim()} assigned them to you.`, ...(reason ? [`Reason: ${reason}`] : [])],
      link: `/spocs?handlerId=${assignToId}`,
      button: "See my SPOCs",
    }));
  res.json({
    success: true,
    message: `${eligible.length} SPOC${eligible.length === 1 ? "" : "s"} reassigned`,
    data: { updated: eligible.length, skipped },
  });
};

// ── POST /spocs/approval — a person decides who gets outreach
export const decideSpocApproval = async (req: Request, res: Response) => {
  const body = req.validatedBody as SpocApprovalInput;

  const spocs = await prisma.clientSpoc.findMany({
    where: {
      id: { in: body.spocIds },
      isActive: true,
      ...(await spocScopeWhere(req.user, req.scope!)),
    },
    select: { id: true, clientId: true, firstName: true, lastName: true, approvalStatus: true },
  });

  const changed = spocs.filter((s) => s.approvalStatus !== body.decision);
  const decided = body.decision !== "PENDING";

  await prisma.$transaction(async (tx) => {
    await tx.clientSpoc.updateMany({
      where: { id: { in: changed.map((s) => s.id) } },
      data: {
        approvalStatus: body.decision,
        approvedById: decided ? req.user.id : null,
        approvedAt: decided ? new Date() : null,
        approvalNote: body.note ?? null,
      },
    });

    for (const s of changed) {
      if (!decided) continue;
      await logClientActivity(tx, {
        clientId: s.clientId,
        spocId: s.id,
        actorId: req.user.id,
        type: body.decision === "APPROVED" ? "SPOC_APPROVED" : "SPOC_REJECTED",
        summary: `${`${s.firstName} ${s.lastName ?? ""}`.trim()} ${body.decision === "APPROVED" ? "approved" : "rejected"} for outreach`,
        ...(body.note && { meta: { note: body.note } }),
      });
    }
  });

  res.json({
    success: true,
    message: `${changed.length} SPOC(s) set to ${body.decision.toLowerCase()}`,
    data: {
      updated: changed.length,
      unchanged: spocs.length - changed.length,
      notFound: body.spocIds.length - spocs.length, // out of scope or inactive
    },
  });
};

// ── POST /spocs/:id/key-account — star / unstar for me. One holder per SPOC:
// someone else's star is locked (an admin can take it over).
export const toggleSpocKeyAccount = async (req: Request, res: Response) => {
  const { id } = req.validatedParams;
  const spoc = await findSpocInScope(req, id);
  const current = await prisma.clientSpoc.findUnique({
    where: { id },
    select: { keyAccountUserId: true, keyAccountUser: { select: PERSON } },
  });
  const mine = current?.keyAccountUserId === req.user.id;
  if (current?.keyAccountUserId && !mine && !req.user.isSuperAdmin) {
    throw ApiError(409, `Key account of ${fullNameOf(current.keyAccountUser!)}`, "KEY_ACCOUNT_TAKEN");
  }

  const updated = await prisma.$transaction(async (tx) => {
    const s = await tx.clientSpoc.update({
      where: { id },
      data: { keyAccountUserId: mine ? null : req.user.id },
      select: SPOC_SELECT,
    });
    await logClientActivity(tx, {
      clientId: spoc.clientId,
      spocId: id,
      actorId: req.user.id,
      type: "SPOC_UPDATED",
      summary: `${fullNameOf(spoc)} ${mine ? "removed from" : "marked as"} key account`,
    });
    return s;
  });

  res.json({
    success: true,
    message: mine ? "Key account removed" : "Marked as your key account",
    data: toSpocResponse(updated, req.permissions!),
  });
};

// ── PATCH /spocs/bulk-update — set status / data flag / ERP / projects on many
export const bulkUpdateSpocs = async (req: Request, res: Response) => {
  const body = req.validatedBody as BulkUpdateSpocsInput;
  await assertLookups({ salesStatusId: [body.salesStatusId, "SALES_STATUS"] });
  if (body.projectIds) await assertLookupIds(body.projectIds, "PROJECT", "projectIds");

  const found = await prisma.clientSpoc.findMany({
    where: { id: { in: body.spocIds }, ...(await spocScopeWhere(req.user, req.scope!)) },
    select: { id: true, clientId: true, firstName: true, lastName: true, isActive: true, projectIds: true, erp: true, salesStatusId: true },
  });
  // ERP is data: a non-super-admin only fills it where it is empty
  if (body.erp !== undefined && !req.user.isSuperAdmin && found.some((s) => s.erp && s.erp !== body.erp)) {
    throw ApiError(403, "Only a super admin can change an ERP that is already filled. Pick only SPOCs without one.", "EDIT_LOCKED");
  }
  const byId = new Map(found.map((s) => [s.id, s]));
  const skipped: { id: string; reason: string }[] = [];
  const eligible: typeof found = [];
  for (const id of body.spocIds) {
    const s = byId.get(id);
    if (!s) skipped.push({ id, reason: "SPOC not found" });
    else if (!s.isActive) skipped.push({ id, reason: "SPOC is inactive" });
    else eligible.push(s);
  }

  const base: Prisma.ClientSpocUncheckedUpdateInput = {
    // a sales status set in bulk (or by the AI) is a person working the SPOC, like a single edit
    ...(body.salesStatusId !== undefined && { salesStatusId: body.salesStatusId, workedAt: new Date() }),
    ...(body.dataFlag !== undefined && { dataFlag: body.dataFlag }),
    ...(body.erp !== undefined && { erp: body.erp }),
    ...markStamps(body, req.user.id),
  };
  const fields = [
    body.salesStatusId !== undefined && "sales status",
    body.dataFlag !== undefined && "data flag",
    body.erp !== undefined && "ERP",
    body.projectIds !== undefined && "projects",
  ].filter(Boolean).join(", ");

  const nextProjects = (had: string[]) => {
    const picked = body.projectIds!;
    if (body.projectMode === "replace") return picked;
    if (body.projectMode === "remove") return had.filter((p) => !picked.includes(p));
    return [...new Set([...had, ...picked])];
  };

  if (eligible.length) {
    await prisma.$transaction(
      async (tx) => {
        if (body.projectIds === undefined) {
          await tx.clientSpoc.updateMany({ where: { id: { in: eligible.map((s) => s.id) } }, data: base as Prisma.ClientSpocUncheckedUpdateManyInput });
        } else {
          // projects merge per SPOC (add / remove keep the others)
          for (const s of eligible) {
            await tx.clientSpoc.update({ where: { id: s.id }, data: { ...base, projectIds: nextProjects(s.projectIds) } });
          }
        }
        const statusLabels =
          body.salesStatusId !== undefined
            ? new Map(
                (
                  await tx.lookup.findMany({
                    where: { id: { in: [...new Set([body.salesStatusId, ...eligible.map((s) => s.salesStatusId)].filter((x): x is string => !!x))] } },
                    select: { id: true, label: true },
                  })
                ).map((l) => [l.id, l.label]),
              )
            : null;
        for (const s of eligible) {
          await logClientActivity(tx, {
            clientId: s.clientId,
            spocId: s.id,
            actorId: req.user.id,
            type: "SPOC_UPDATED",
            summary: `Updated ${fields} on ${fullNameOf(s)}`,
            meta: { bulk: true },
          });
          if (statusLabels && (body.salesStatusId ?? null) !== s.salesStatusId) {
            const label = (x: string | null | undefined) => (x && statusLabels.get(x)) || "No status";
            await logClientActivity(tx, {
              clientId: s.clientId,
              spocId: s.id,
              actorId: req.user.id,
              type: "SALES_STATUS_CHANGED",
              summary: `${label(s.salesStatusId)} → ${label(body.salesStatusId)}`,
              meta: { from: s.salesStatusId, to: body.salesStatusId ?? null, bulk: true },
            });
          }
        }
      },
      { timeout: 30_000 },
    );
  }

  res.json({
    success: true,
    message: `${eligible.length} SPOC${eligible.length === 1 ? "" : "s"} updated`,
    data: { updated: eligible.length, skipped },
  });
};

// ── GET /spocs/stats — counts for the Stats view, same filters as the list.
// One light query, counted in memory (a tenant has thousands of SPOCs, not millions).
const STATS_CAP = 50_000;
export const computeSpocStats = async (who: Asker, q: ListSpocsQuery) => {
  const where = await spocListWhere(who, q);
  const rows = await prisma.clientSpoc.findMany({
    where,
    take: STATS_CAP,
    select: {
      clientId: true,
      email: true,
      phone: true,
      linkedinUrl: true,
      designation: true,
      approvalStatus: true,
      validationBand: true,
      emailStatus: true,
      dataFlag: true,
      keyAccountUserId: true,
      projectIds: true,
      salesStatus: { select: { id: true, label: true } },
      handler: { select: PERSON },
      businessUnit: { select: { id: true, name: true } },
      location: { select: { state: true } },
      client: {
        select: {
          company: { select: { category: { select: { id: true, label: true } } } },
          locations: { where: { isPrimary: true, isActive: true }, select: { state: true }, take: 1 },
        },
      },
    },
  });

  type Bucket = { key: string; label: string; count: number };
  const tally = () => new Map<string, Bucket>();
  const add = (m: Map<string, Bucket>, key: string | null | undefined, label: string | null | undefined) => {
    const k = key ?? "_none";
    const b = m.get(k) ?? { key: k, label: key ? (label ?? key) : "Not set", count: 0 };
    b.count++;
    m.set(k, b);
  };
  const by = {
    salesStatus: tally(),
    category: tally(),
    state: tally(),
    handler: tally(),
    businessUnit: tally(),
    approval: tally(),
    band: tally(),
  };
  const clients = new Set<string>();
  const has = { email: 0, phone: 0, linkedin: 0, designation: 0, salesStatus: 0, location: 0 };
  let keyAccounts = 0;
  let flagged = 0;
  let withProjects = 0;

  for (const r of rows) {
    clients.add(r.clientId);
    if (r.email) has.email++;
    if (r.phone) has.phone++;
    if (r.linkedinUrl) has.linkedin++;
    if (r.designation) has.designation++;
    if (r.salesStatus) has.salesStatus++;
    const state = (r.location?.state ?? r.client.locations[0]?.state ?? "").trim();
    if (state) has.location++;
    if (r.keyAccountUserId) keyAccounts++;
    if (r.dataFlag) flagged++;
    if (r.projectIds.length) withProjects++;
    add(by.salesStatus, r.salesStatus?.id, r.salesStatus?.label);
    add(by.category, r.client.company?.category?.id, r.client.company?.category?.label);
    add(by.state, state ? state.toLowerCase() : null, state);
    add(by.handler, r.handler.id, fullNameOf(r.handler));
    add(by.businessUnit, r.businessUnit.id, r.businessUnit.name);
    add(by.approval, r.approvalStatus, r.approvalStatus);
    add(by.band, r.validationBand, r.validationBand);
  }
  const sorted = (m: Map<string, Bucket>) => [...m.values()].sort((a, b) => b.count - a.count);

  return {
    total: rows.length,
    capped: rows.length === STATS_CAP,
    clients: clients.size,
    keyAccounts,
    flagged,
    withProjects,
    has,
    by: Object.fromEntries(Object.entries(by).map(([k, m]) => [k, sorted(m)])) as Record<keyof typeof by, Bucket[]>,
  };
};

/** ids of the SPOCs a list filter shows (for an AI action on "these"), capped */
export const spocIdsFor = async (who: Asker, q: ListSpocsQuery, cap: number) => {
  const where = await spocListWhere(who, q);
  const [total, rows] = await Promise.all([
    prisma.clientSpoc.count({ where }),
    prisma.clientSpoc.findMany({ where, select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: "asc" }, take: cap }),
  ]);
  return { total, rows: rows.map((r) => ({ id: r.id, name: `${r.firstName} ${r.lastName ?? ""}`.trim() })) };
};

export const spocStats = async (req: Request, res: Response) => {
  res.json({ success: true, data: await computeSpocStats(req, req.validatedQuery as ListSpocsQuery) });
};

// ── contact list & merge (25 Nov 2026) ───────────────────────────────────────

const spocInScope = async (req: Request, id: string) => {
  const s = await prisma.clientSpoc.findFirst({ where: { id, ...(await spocScopeWhere(req.user, req.scope!)) }, select: { id: true, tenantId: true, personId: true, clientId: true } });
  if (!s) throw notFound("SPOC");
  return s;
};

// GET /spocs/:id/contacts — every email / phone / LinkedIn known for the person: status, source, where found, isMain
export const listSpocContacts = async (req: Request, res: Response) => {
  const s = await spocInScope(req, req.validatedParams.id);
  res.json({ success: true, data: await spocContacts(s.id) });
};

// POST /spocs/:id/contacts — add a number / email / LinkedIn (adding is always allowed; nothing is replaced)
export const addSpocContact = async (req: Request, res: Response) => {
  const s = await spocInScope(req, req.validatedParams.id);
  const { kind, value, note } = req.validatedBody as { kind: "EMAIL" | "PHONE" | "LINKEDIN"; value: string; note?: string };
  await addContacts(prisma, s, [{ kind, value, note }], { source: "MANUAL", userId: req.user.id });
  // a SPOC with no main value of that kind gets this one
  const cur = await prisma.clientSpoc.findUniqueOrThrow({ where: { id: s.id }, select: { email: true, phone: true, linkedinUrl: true } });
  if (kind === "EMAIL" && !cur.email) await prisma.clientSpoc.update({ where: { id: s.id }, data: { email: value.toLowerCase() } });
  if (kind === "PHONE" && !cur.phone) await prisma.clientSpoc.update({ where: { id: s.id }, data: { phone: value } });
  if (kind === "LINKEDIN" && !cur.linkedinUrl) await prisma.clientSpoc.update({ where: { id: s.id }, data: { linkedinUrl: value } });
  await logClientActivity(prisma, { clientId: s.clientId, spocId: s.id, actorId: req.user.id, type: "SPOC_UPDATED", summary: `Added ${kind.toLowerCase()} ${value}` });
  res.status(201).json({ success: true, data: await spocContacts(s.id) });
};

// PATCH /spocs/contacts/:contactId — mark good / risky / WRONG (a wrong main value is replaced on the SPOC by the next working one; the SPOC stays active)
export const updateSpocContact = async (req: Request, res: Response) => {
  const { contactId } = req.validatedParams as { contactId: string };
  const c = await prisma.personContact.findUnique({ where: { id: contactId }, select: { personId: true } });
  if (!c) throw notFound("Contact");
  // in scope when the caller may see one of the person's SPOCs
  const one = await prisma.clientSpoc.findFirst({ where: { personId: c.personId, ...(await spocScopeWhere(req.user, req.scope!)) }, select: { id: true } });
  if (!one) throw notFound("Contact");
  const { status, note } = req.validatedBody as { status: "UNVERIFIED" | "GOOD" | "RISKY" | "WRONG"; note?: string | null };
  const r = await setContactStatus(contactId, status, req.user, note);
  res.json({ success: true, data: { ...r, contacts: await spocContacts(one.id) } });
};

// POST /spocs/:id/merge — super admin: { dropId } is the same person at the same client; it is merged into :id
export const mergeSpoc = async (req: Request, res: Response) => {
  assertSuperAdmin(req.user, "merge SPOCs");
  const keep = await spocInScope(req, req.validatedParams.id);
  const { dropId } = req.validatedBody as { dropId: string };
  await spocInScope(req, dropId);
  const r = await mergeSpocs(keep.id, dropId, req.user);
  res.json({ success: true, message: "SPOCs merged", data: r });
};
