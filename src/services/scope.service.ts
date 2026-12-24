// File: scope.service.ts
// Path: src/services/scope.service.ts
//
// scope → visible user IDs → Prisma `where` per module.
// The owner field per module is structural, so it lives here in code.

import { PermissionScope, Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import type { AuthUser } from "@/types/express";
import { getUserPermissionMap } from "@/services/permission.service";

type ScopeUser = Pick<AuthUser, "id" | "departmentId">;

// null = no filter (ALL)
export const resolveScopeUserIds = async (
  user: ScopeUser,
  scope: PermissionScope,
): Promise<string[] | null> => {
  switch (scope) {
    case "ALL":
      return null;

    case "OWN":
      return [user.id];

    case "TEAM": {
      const rows = await prisma.user.findMany({
        where: { teamLeadId: user.id },
        select: { id: true },
      });
      return [user.id, ...rows.map((r) => r.id)];
    }

    case "REPORTING": {
      const rows = await prisma.user.findMany({
        where: { reportingToId: user.id },
        select: { id: true },
      });
      return [user.id, ...rows.map((r) => r.id)];
    }

    case "REPORTING_LINE":
      return [user.id, ...(await getReportingLineIds(user.id))];

    // CASPA b2ispoc_getVisibleUserIds: the user, plus the people they lead / manage
    case "ASSIGNED_CLIENTS": {
      const rows = await prisma.user.findMany({
        where: { isActive: true, OR: [{ teamLeadId: user.id }, { reportingToId: user.id }] },
        select: { id: true },
      });
      return [user.id, ...rows.map((r) => r.id)];
    }

    case "DEPARTMENT": {
      if (!user.departmentId) return [user.id];
      const rows = await prisma.user.findMany({
        where: { departmentId: user.departmentId },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    }

    case "BU": {
      const myBUs = await prisma.userBusinessUnit.findMany({
        where: { userId: user.id },
        select: { businessUnitId: true },
      });
      if (!myBUs.length) return [user.id];
      const rows = await prisma.user.findMany({
        where: {
          businessUnits: {
            some: { businessUnitId: { in: myBUs.map((b) => b.businessUnitId) } },
          },
        },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    }
  }
};

// Everyone below userId via reportingToId, any depth (excludes userId).
// UNION (not UNION ALL) stops infinite loops if a reporting cycle exists.
export const getReportingLineIds = async (userId: string): Promise<string[]> => {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE tree AS (
      SELECT id FROM "User" WHERE "reportingToId" = ${userId}
      UNION
      SELECT u.id FROM "User" u JOIN tree t ON u."reportingToId" = t.id
    )
    SELECT id FROM tree WHERE id <> ${userId}`;
  return rows.map((r) => r.id);
};

export const isUserInScope = async (
  user: ScopeUser,
  scope: PermissionScope,
  targetUserId: string,
) => {
  const ids = await resolveScopeUserIds(user, scope);
  return ids === null || ids.includes(targetUserId);
};

// ── per-module where builders ────────────────────────────────────────────────

export const userScopeWhere = async (
  user: ScopeUser,
  scope: PermissionScope,
): Promise<Prisma.UserWhereInput> => {
  const ids = await resolveScopeUserIds(user, scope);
  return ids ? { id: { in: ids } } : {};
};

// ── CASPA usertype 35 ("Associate") — combined_spoc_dashboard1.php, b2ispoc_buildUserScopeFor():
//   * the client's assign_to holds the user (sift: ClientAssignment role DEVELOPER), whoever added the SPOC
//   * CSR line only ($CSR_ONLY_USER_TYPES). B2B ("Enterprise") also needs the client tagged CSR-NEW
//     (b2ispoc_entClientCond); B2I SPOCs with no service line count under every line, so under CSR too
//   * the SPOC's e-mail validated good ($VALIDATION_GOOD_USER_TYPES)
// One AND key, so callers that spread it next to their own client / OR keys cannot overwrite it.
export const associateSpocWhere = (ids: string[]): Prisma.ClientSpocWhereInput => ({
  AND: [
    {
      emailStatus: "GOOD",
      client: { assignments: { some: { userId: { in: ids }, role: "DEVELOPER", endedAt: null } } },
    },
    {
      OR: [
        {
          businessUnit: { code: "B2B" },
          serviceLine: { code: "CSR" },
          slDefaulted: false,
          client: { company: { subCategory: { contains: "csr-new", mode: "insensitive" } } },
        },
        { businessUnit: { code: "B2G" }, serviceLine: { code: "CSR" }, slDefaulted: false },
        { businessUnit: { code: "B2I" }, OR: [{ serviceLine: { code: "CSR" } }, { slDefaulted: true }] },
      ],
    },
  ],
});

/** the same rule as SQL on "ClientSpoc" s / "Client" c, for the raw-SQL counters */
export const associateSpocSql = (ids: string[]): Prisma.Sql => Prisma.sql`(
  s."emailStatus" = 'GOOD'
  AND EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = s."clientId" AND a."userId" = ANY(${ids})
              AND a.role = 'DEVELOPER' AND a."endedAt" IS NULL)
  AND EXISTS (SELECT 1 FROM "BusinessUnit" b, "ServiceLine" l WHERE b.id = s."businessUnitId" AND l.id = s."serviceLineId" AND (
        (b.code = 'B2B' AND l.code = 'CSR' AND NOT s."slDefaulted"
          AND EXISTS (SELECT 1 FROM "ClientRegistration" cc WHERE cc."clientId" = s."clientId" AND cc."subCategory" ILIKE '%csr-new%'))
     OR (b.code = 'B2G' AND l.code = 'CSR' AND NOT s."slDefaulted")
     OR (b.code = 'B2I' AND (l.code = 'CSR' OR s."slDefaulted"))))
)`;

export const spocScopeWhere = async (
  user: ScopeUser,
  scope: PermissionScope,
): Promise<Prisma.ClientSpocWhereInput> => {
  const ids = await resolveScopeUserIds(user, scope);
  if (ids && scope === "ASSIGNED_CLIENTS") return associateSpocWhere(ids);
  return ids ? { handlerId: { in: ids } } : {};
};

/** spocScopeWhere as a SQL condition on "ClientSpoc" s; null = no limit */
export const spocScopeSql = async (user: ScopeUser, scope: PermissionScope): Promise<Prisma.Sql | null> => {
  const ids = await resolveScopeUserIds(user, scope);
  if (!ids) return null;
  return scope === "ASSIGNED_CLIENTS" ? associateSpocSql(ids) : Prisma.sql`s."handlerId" = ANY(${ids})`;
};

/** "Mine" / "My team" for these people: SPOCs they handle, or for an Associate the SPOCs of their assigned clients */
export const ownedSpocWhere = (scope: unknown, ids: string[]): Prisma.ClientSpocWhereInput =>
  scope === "ASSIGNED_CLIENTS" ? associateSpocWhere(ids) : { handlerId: { in: ids } };

// access: assigned to it, created it, or can see any of its SPOCs
export const clientScopeWhere = async (
  user: ScopeUser,
  scope: PermissionScope,
): Promise<Prisma.ClientWhereInput> => {
  const ids = await resolveScopeUserIds(user, scope);
  // Associate: the clients whose "assign to" they are (CASPA b2ispoc_clientScopeCols → assign_to)
  if (ids && scope === "ASSIGNED_CLIENTS")
    return { AND: [{ assignments: { some: { userId: { in: ids }, role: "DEVELOPER", endedAt: null } } }] }; // one AND key: see associateSpocWhere
  return ids
    ? {
        OR: [
          { assignments: { some: { userId: { in: ids }, endedAt: null } } },
          { createdById: { in: ids } },
          { spocs: { some: { handlerId: { in: ids } } } },
        ],
      }
    : {};
};

// SPOCs a user may see under spocs.read, looked up by id — for work done on
// their behalf (pipeline runs). No spocs.read = none.
export const spocWhereForUserId = async (userId: string): Promise<Prisma.ClientSpocWhereInput> => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, departmentId: true, isSuperAdmin: true, roleId: true },
  });
  if (!user) return { id: { in: [] } };
  const grant = (await getUserPermissionMap(user))["spocs.read"];
  if (!grant) return { id: { in: [] } };
  return grant === true ? {} : spocScopeWhere(user, grant);
};

// rows optionally tagged with a SPOC (activity, tasks): untagged ones are for everyone
// who sees the client; tagged ones only for those who may see that SPOC.
// Full access = no filter at all (an empty relation filter matches nothing here).
export const spocTaggedVisibleTo = async (
  userId: string,
): Promise<{ OR?: [{ spocId: null }, { spoc: Prisma.ClientSpocWhereInput }] }> => {
  const mine = await spocWhereForUserId(userId);
  return Object.keys(mine).length ? { OR: [{ spocId: null }, { spoc: mine }] } : {};
};

export const stepRunScopeWhere = async (
  user: ScopeUser,
  scope: PermissionScope,
): Promise<Prisma.StepRunWhereInput> => {
  const ids = await resolveScopeUserIds(user, scope);
  return ids ? { requestedById: { in: ids } } : {};
};
