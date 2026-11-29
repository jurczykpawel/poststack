import { jwtVerify } from "jose";
import { createHash, randomBytes, randomUUID } from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { apiKeys, oauthGrants, revokedTokens, workspaceMembers } from "@/db/schema";
import { env } from "@/lib/env";
import { BRAND } from "@/lib/brand";
import type { ApiScope } from "./scopes";
import { ApiError } from "@/lib/api/response";
import { hasFeature, ProRequiredError } from "@/lib/license/gate";

// The bearer prefix gate: a key is "sk_live_<secret>", so the cheap pre-check is "sk_". Derived
// from BRAND.idPrefix so the prefix and this gate can never drift.
const BEARER_PREFIX = `${BRAND.idPrefix.split("_")[0]}_`;

export interface AuthContext {
  userId: string;
  workspaceId: string;
  /** "session" = dashboard JWT cookie | "api_key" = Bearer token */
  authMethod: "session" | "api_key";
  /** API key scopes. Empty = full access. Session auth always has full access. */
  scopes: string[];
}

/** A verified dashboard session, including the identifier of the current login. */
export interface SessionAuthContext extends AuthContext {
  authMethod: "session";
  sessionId: string;
}

/**
 * Check if the authenticated user has a required scope.
 * Empty scopes = full access (backward compatible).
 */
export function hasScope(auth: AuthContext, scope: ApiScope): boolean {
  return auth.scopes.length === 0 || auth.scopes.includes(scope);
}

/**
 * Authenticate + check scope. Returns null for invalid credentials; throws 403 for missing scope.
 * Usage: const auth = await authenticateWithScope(request, "channels:read");
 */
export async function authenticateWithScope(
  request: Request,
  scope: ApiScope
): Promise<AuthContext | null> {
  const auth = await authenticate(request);
  if (!auth) return null;
  if (!hasScope(auth, scope)) throw new ApiError("insufficient_scope", `This operation requires ${scope}`, 403);
  return auth;
}

const JWT_SECRET = new TextEncoder().encode(env.JWT_SECRET);

export function hasBearerCredential(request: Request): boolean {
  return /^\s*bearer\b/i.test(request.headers.get("authorization") ?? "");
}

export function readApiKeyCredential(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  return authorization?.startsWith(`Bearer ${BEARER_PREFIX}`) ? authorization.slice(7) : null;
}

export const API_KEYS_PAUSED = "API access requires PRO. Your API keys are paused and work again as soon as PRO is active.";

/**
 * Authenticate a request using either:
 * 1. Session JWT cookie (dashboard frontend)
 * 2. Bearer API key (external integrations)
 *
 * Returns null when the credentials do not verify. Throws ProRequiredError (402) for a valid key
 * while the plan has no API access: the key is kept and works again once PRO is active.
 */
export async function authenticate(
  request: Request,
  requiredWorkspaceId?: string
): Promise<AuthContext | null> {
  const apiKey = readApiKeyCredential(request);
  if (apiKey === null) return authenticateSession(request, requiredWorkspaceId);
  const key = await authenticateApiKey(apiKey, requiredWorkspaceId).catch(() => null);
  if (!key) return null;
  // A paused key is refused, so it is not "used": last_used_at moves only for accepted requests.
  if (!(await hasFeature("api_access"))) throw new ProRequiredError("api_access", API_KEYS_PAUSED);
  void db.update(apiKeys).set({ last_used_at: new Date() }).where(eq(apiKeys.id, key.id)).catch(() => {});
  return key.auth;
}

/**
 * Authenticate an interactive dashboard request using its session cookie only.
 * Any Bearer credential is refused so an API key can never pick the workspace or widen a page's scope.
 * Other schemes (e.g. Basic from an auth proxy in front of a self-hosted instance) are ignored.
 */
export async function authenticateDashboard(request: Request): Promise<SessionAuthContext | null> {
  if (hasBearerCredential(request)) return null;
  return authenticateSession(request);
}

async function authenticateApiKey(
  rawKey: string,
  requiredWorkspaceId?: string
): Promise<{ id: string; auth: AuthContext } | null> {
  const keyHash = createHash("sha256").update(rawKey).digest("hex");

  const apiKey = await db.query.apiKeys.findFirst({
    where: eq(apiKeys.key_hash, keyHash),
    columns: { id: true, workspace_id: true, scopes: true, expires_at: true, oauth_grant_id: true },
  });

  if (!apiKey) return null;
  if (apiKey.expires_at && apiKey.expires_at < new Date()) return null;
  if (requiredWorkspaceId && apiKey.workspace_id !== requiredWorkspaceId) {
    return null;
  }

  if (apiKey.oauth_grant_id) {
    const [grant] = await db.select({ id: oauthGrants.id }).from(oauthGrants)
      .innerJoin(workspaceMembers, and(eq(workspaceMembers.user_id, oauthGrants.user_id), eq(workspaceMembers.workspace_id, oauthGrants.workspace_id)))
      .where(and(eq(oauthGrants.id, apiKey.oauth_grant_id), eq(oauthGrants.workspace_id, apiKey.workspace_id), eq(oauthGrants.status, "active")));
    if (!grant) return null;
  }

  return {
    id: apiKey.id,
    auth: { userId: `api-key:${apiKey.id}`, workspaceId: apiKey.workspace_id, authMethod: "api_key", scopes: apiKey.scopes ?? [] },
  };
}

/** Read the session token from a Cookie header using the configured cookie name. */
export function readSessionCookie(cookieHeader: string | null): string | null {
  return parseCookie(cookieHeader, BRAND.cookieName);
}

/** Parse a specific cookie value from the Cookie header. */
function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  if (!match) return null;
  try {
    return decodeURIComponent(match.slice(name.length + 1));
  } catch {
    return null;
  }
}

export async function authenticateSession(
  request: Request,
  requiredWorkspaceId?: string
): Promise<SessionAuthContext | null> {
  const token = readSessionCookie(request.headers.get("cookie"));
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, JWT_SECRET, {
      issuer: BRAND.jwtIssuer,
      audience: BRAND.jwtIssuer,
      // Pin the verify algorithm to what signSession signs with (HS256). The symmetric Uint8Array
      // key already makes jose reject asymmetric (RS*/ES*) and `none` algs, so this is
      // defense-in-depth against a future refactor swapping the secret for a KeyObject/JWKS that
      // would otherwise re-open alg-confusion.
      algorithms: ["HS256"],
    });
    const userId = payload.sub as string;
    const workspaceId = payload.wid as string;
    const jti = typeof payload.jti === "string" ? payload.jti : null;

    if (!userId || !workspaceId || !jti) return null;
    if (requiredWorkspaceId && workspaceId !== requiredWorkspaceId) return null;

    // Check JWT denylist (invalidated on logout)
    const revoked = await db.query.revokedTokens.findFirst({ where: eq(revokedTokens.jti, jti) });
    if (revoked && revoked.expires_at > new Date()) return null;

    // Verify the user is STILL an active member of the workspace named in the token — not
    // just that the user row exists. Otherwise a JWT keeps full workspace access after the
    // membership is removed, until expiry. The FK also implies the user exists.
    const membership = await db.query.workspaceMembers.findFirst({
      where: and(eq(workspaceMembers.user_id, userId), eq(workspaceMembers.workspace_id, workspaceId)),
      columns: { user_id: true },
    });
    if (!membership) return null;
    if (!(await sessionGenerationMatches(userId, payload.gen))) return null;

    return { userId, workspaceId, sessionId: jti, authMethod: "session", scopes: [] };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// users.session_generation — written by a newer release (PostStack Cloud), which increments it to end
// every session of a user (e.g. after a password reset). This schema has no such column; when a database
// migrated by that release runs this version (rollback), honour it so ended sessions stay ended.
// ---------------------------------------------------------------------------

let generationColumn: Promise<boolean> | undefined;

function hasSessionGeneration(): Promise<boolean> {
  generationColumn ??= db.execute(sql`select 1 from information_schema.columns
    where table_schema = current_schema() and table_name = 'users' and column_name = 'session_generation'`)
    .then(result => result.rows.length > 0)
    .catch(error => { generationColumn = undefined; throw error; });
  return generationColumn;
}

/** Tests only: re-detect the column after altering the schema. */
export function __resetSessionGenerationSupport(): void {
  generationColumn = undefined;
}

async function currentSessionGeneration(userId: string): Promise<number | undefined> {
  if (!(await hasSessionGeneration())) return undefined;
  const result = await db.execute<{ gen: number }>(sql`select session_generation as gen from users where id = ${userId}`);
  return result.rows[0]?.gen;
}

async function sessionGenerationMatches(userId: string, claimed: unknown): Promise<boolean> {
  if (!(await hasSessionGeneration())) return true;
  return Number.isInteger(claimed) && claimed === (await currentSessionGeneration(userId));
}

/**
 * Issue a signed session JWT with a unique jti for revocation support.
 */
export async function signSession(
  userId: string,
  workspaceId: string
): Promise<string> {
  const { SignJWT } = await import("jose");
  const gen = await currentSessionGeneration(userId);
  return new SignJWT(gen === undefined ? { wid: workspaceId } : { wid: workspaceId, gen })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(BRAND.jwtIssuer)
    .setAudience(BRAND.jwtIssuer)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(env.JWT_EXPIRY)
    .sign(JWT_SECRET);
}

/**
 * Invalidate a session JWT by adding its jti to the Postgres denylist.
 * `expires_at` matches the JWT's expiry so entries can be pruned afterwards.
 */
export async function invalidateSession(token: string): Promise<void> {
  try {
    // Verify issuer/audience too (logout is an unauthenticated endpoint, so the caller controls
    // the token). Otherwise a token merely signed with this JWT_SECRET — e.g. one minted by a
    // sibling service that shares the secret — could push an arbitrary jti onto the denylist.
    const { payload } = await jwtVerify(token, JWT_SECRET, { issuer: BRAND.jwtIssuer, audience: BRAND.jwtIssuer, algorithms: ["HS256"] });
    const jti = payload.jti;
    const exp = payload.exp;

    if (!jti || !exp) return;

    const expires_at = new Date(exp * 1000);
    if (expires_at > new Date()) {
      await db
        .insert(revokedTokens)
        .values({ jti: jti as string, expires_at })
        .onConflictDoUpdate({ target: revokedTokens.jti, set: { expires_at } });
    }
  } catch {
    // Token already expired or invalid — no need to denylist
  }
}

/**
 * Build a `Set-Cookie` header value for the session cookie.
 * An empty token with maxAge 0 clears it.
 */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";
  return `${BRAND.cookieName}=${token}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

/**
 * Generate a new API key for a workspace.
 * Returns the plaintext key (shown once) and the prefix (stored).
 */
export function generateApiKey(): { plaintext: string; prefix: string; hash: string } {
  const secret = randomBytes(32).toString("hex");
  const plaintext = `${BRAND.idPrefix}${secret}`;
  const prefix = plaintext.slice(0, 16); // idPrefix (8) + first 8 chars of the secret
  const hash = createHash("sha256").update(plaintext).digest("hex");
  return { plaintext, prefix, hash };
}
