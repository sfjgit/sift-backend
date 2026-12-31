// File: auth.ts
// Path: src/middleware/auth.ts

import { verifyAccessToken, type JWTPayLoad } from "@/utils/jwt";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";
import { runWithChanges } from "@/utils/prisma/changes";
import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { Request, Response, NextFunction } from "express";
import {
  JsonWebTokenError,
  NotBeforeError,
  TokenExpiredError,
} from "jsonwebtoken";
import { tag } from "@/docs/meta";

config();

export const AUTH_USER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  roleId: true,
  isSuperAdmin: true,
  departmentId: true,
  tenantId: true,
  isActive: true,
  caspaUserType: true, // CASPA per-type page defaults only (e.g. the Approvals segment tabs), never access
  tenant: { select: { status: true } },
} as const satisfies Prisma.UserSelect;

// The user row, held for a few seconds. A page opens ~30 requests at once and each one would
// otherwise spend a DB round trip (≈100 ms to Neon) re-reading the same row. A deactivation or
// role change therefore lands within AUTH_TTL_MS; logout/refresh is unaffected (tokens are
// checked above on every request).
const AUTH_TTL_MS = 10_000;
type AuthRow = Prisma.UserGetPayload<{ select: typeof AUTH_USER_SELECT }>;
const authRows = new Map<string, { row: AuthRow | null; at: number }>();
const authLoading = new Map<string, Promise<AuthRow | null>>();
async function loadAuthUser(id: string): Promise<AuthRow | null> {
  const hit = authRows.get(id);
  if (hit && Date.now() - hit.at < AUTH_TTL_MS) return hit.row && { ...hit.row };
  // the page's first ~30 requests arrive together: they share one lookup
  let p = authLoading.get(id);
  if (!p) {
    p = prisma.user.findUnique({ where: { id }, select: AUTH_USER_SELECT }).then((row) => {
      // forgotten meanwhile (role / status changed): answer, but don't keep the older row
      if (authLoading.get(id) === p) {
        if (authRows.size > 5000) authRows.clear();
        authRows.set(id, { row, at: Date.now() });
      }
      return row;
    }).finally(() => {
      if (authLoading.get(id) === p) authLoading.delete(id);
    });
    authLoading.set(id, p);
  }
  const row = await p;
  return row && { ...row };
}
/** forget a user's cached row — call after changing their role, status or tenant */
export const forgetAuthUser = (id?: string) => {
  for (const m of [authRows, authLoading]) if (id) m.delete(id); else m.clear();
};

// ─── Authenticate User ────────────────────────────────────────────────────────
// JWT contains only { id } — everything else fetched fresh from DB every request.
// The user lookup runs before any tenant is known (ids are unique everywhere).
export const authenticateUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const accessToken =
    req.cookies?.accessToken ||
    req.headers.authorization?.replace("Bearer ", "").trim();

  if (!accessToken) {
    res.status(401).json({
      success: false,
      message: "Access token not provided",
      code: "NO_TOKEN",
    });
    return;
  }

  // JWT failures are 401s, never 500s
  let decoded: JWTPayLoad | null = null;
  try {
    decoded = verifyAccessToken(accessToken);
  } catch (err) {
    if (err instanceof TokenExpiredError) {
      res.status(401).json({
        success: false,
        message: "Access token expired",
        code: "TOKEN_EXPIRED", // interceptor hook → call /auth/refresh
        expiredAt: err.expiredAt,
      });
      return;
    }
    if (err instanceof JsonWebTokenError || err instanceof NotBeforeError) {
      res.status(401).json({
        success: false,
        message: "Invalid access token",
        code: "INVALID_TOKEN",
      });
      return;
    }
    throw err;
  }

  // an enterprise-console token is not a CRM session
  if (!decoded?.id || decoded.scope === "platform") {
    res.status(401).json({
      success: false,
      message: "Invalid access token payload",
      code: "INVALID_TOKEN",
    });
    return;
  }

  const user = await loadAuthUser(decoded.id);

  if (!user) {
    res.status(401).json({
      success: false,
      message: "User not found",
      code: "USER_NOT_FOUND",
    });
    return;
  }

  if (!user.isActive) {
    res.status(403).json({
      success: false,
      message: "Account is deactivated",
      code: "ACCOUNT_DEACTIVATED",
    });
    return;
  }

  // a suspended company is locked out as a whole
  if (user.tenant.status !== "ACTIVE") {
    res.status(403).json({
      success: false,
      message: "Your company's CRM access is suspended. Contact your administrator.",
      code: "TENANT_SUSPENDED",
    });
    return;
  }

  const { isActive, tenant, ...authUser } = user;
  req.user = authUser;
  // everything after this runs as the user's tenant (every Prisma query is scoped)
  // …and every write it makes is one undoable batch (recycle bin)
  const batchId = randomUUID();
  res.setHeader("X-Change-Batch", batchId);
  runInTenant(user.tenantId, () => runWithChanges({ actorId: user.id, batchId, source: req.get("x-ai-action") ? "ai" : "web" }, next));
};

// ─── Set Token Cookies ────────────────────────────────────────────────────────
// prod: secure + sameSite none — required for cross-origin (frontend ≠ backend domain)
export const cookieBase = () => {
  const isProd = process.env.NODE_ENV === "production";
  return {
    secure: isProd,
    sameSite: isProd ? ("none" as const) : ("lax" as const),
    path: "/",
  };
};

export const setTokenCookies = (
  res: Response,
  accessToken: string,
  refreshToken: string,
) => {
  const base = cookieBase();

  res.cookie("accessToken", accessToken, {
    ...base,
    httpOnly: false,
    maxAge: 8 * 60 * 60 * 1000,
  });

  res.cookie("refreshToken", refreshToken, {
    ...base,
    httpOnly: true,
    maxAge: 9 * 60 * 60 * 1000,
  });
};

tag(authenticateUser, { auth: true });
