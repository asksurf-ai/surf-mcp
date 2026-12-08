/**
 * Per-request credential resolution for calls to the Surf data API.
 *
 * Hosted (Streamable HTTP) deployments forward the caller's own
 * `Authorization` header so usage and billing attach to the caller's Surf
 * account. Only the local stdio command may use its process-level
 * SURF_API_KEY, because that key belongs to the person running the client.
 */
import { createHash } from "node:crypto";

export interface RequestAuth {
  /** Verbatim `Authorization` header from the incoming request, if any. */
  authorization?: string;
  /** Where this request came from; controls whether the local key may apply. */
  transport: "http" | "stdio";
}

export function resolveAuthorization(auth?: RequestAuth): string | undefined {
  const trimmed = auth?.authorization?.trim();
  if (trimmed) return trimmed;

  if (auth?.transport !== "stdio") return undefined;

  const apiKey = process.env.SURF_API_KEY?.trim();
  return apiKey ? `Bearer ${apiKey}` : undefined;
}

const BEARER_AUTHORIZATION = /^Bearer +[^\s,]+$/i;

const CALLER_AUTH_CACHE_TTL_MS = 30_000;
const CALLER_AUTH_CACHE_MAX_ENTRIES = 1024;
const CALLER_AUTH_TIMEOUT_MS = 5_000;

export type CallerAuthType = "oauth" | "api_key";

export type CallerAuthorizationValidation =
  | { status: "valid"; authType: CallerAuthType }
  | { status: "invalid" }
  | { status: "unavailable" };

interface CachedCallerAuthorization {
  authType: CallerAuthType;
  expiresAt: number;
}

const validatedCallerAuthorizations = new Map<string, CachedCallerAuthorization>();

export function isBearerAuthorization(value?: string): boolean {
  return BEARER_AUTHORIZATION.test(value?.trim() ?? "");
}

/**
 * The login trigger for MCP clients: when the deployment requires auth and a
 * request arrives without credentials, /mcp answers 401 with this
 * WWW-Authenticate value. Compliant clients follow the referenced resource
 * metadata to the authorization server and open the OAuth login in the
 * user's browser, so subsequent calls bill the signed-in account.
 *
 * Returns the header value to challenge with, or null when the request carries
 * a Bearer credential. HTTP endpoints are fail-closed regardless of deployment
 * configuration; the Surf data API remains the credential validator.
 */
export function buildAuthChallenge(incoming?: string): string | null {
  if (isBearerAuthorization(incoming)) return null;
  return `Bearer resource_metadata="${resourceMetadataUrl()}"`;
}

export function buildInvalidTokenChallenge(): string {
  return (
    `${buildAuthChallenge(undefined)}, error="invalid_token", ` +
    'error_description="The Surf credential is invalid or expired. Sign in again."'
  );
}

export function buildOAuthOnlyChallenge(): string {
  return (
    `${buildAuthChallenge(undefined)}, error="invalid_token", ` +
    'error_description="This MCP endpoint requires a Surf OAuth sign-in; API keys are not accepted."'
  );
}

/**
 * Verifies that a syntactically valid Bearer credential authenticates to the
 * Surf data API. The API remains the credential authority; MCP only caches a
 * successful result briefly so initialize and metadata requests do not bypass
 * authentication before the first tool call reaches the API.
 */
export async function validateCallerAuthorization(
  authorization: string,
  fetcher: typeof fetch = globalThis.fetch
): Promise<CallerAuthorizationValidation> {
  const cacheKey = createHash("sha256").update(authorization).digest("hex");
  const now = Date.now();
  const cachedUntil = validatedCallerAuthorizations.get(cacheKey);
  if (cachedUntil !== undefined && cachedUntil.expiresAt > now) {
    return { status: "valid", authType: cachedUntil.authType };
  }
  if (cachedUntil !== undefined) validatedCallerAuthorizations.delete(cacheKey);

  const baseUrl = dataApiBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALLER_AUTH_TIMEOUT_MS);
  try {
    const response = await fetcher(`${baseUrl}auth/verify`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization,
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return { status: "invalid" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: "unavailable" };
    }
    const body = (await response.json()) as unknown;
    const authType = authTypeFromVerifyResponse(body);
    if (authType === undefined) {
      return { status: "unavailable" };
    }
    rememberValidCallerAuthorization(cacheKey, authType);
    return { status: "valid", authType };
  } catch {
    return { status: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

function dataApiBaseUrl(): string {
  const configured =
    process.env.SURF_API_BASE_URL ?? "https://api.asksurf.ai/gateway/v1";
  return configured.endsWith("/") ? configured : `${configured}/`;
}

function authTypeFromVerifyResponse(body: unknown): CallerAuthType | undefined {
  if (typeof body !== "object" || body === null || !("data" in body)) {
    return undefined;
  }
  const data = (body as { data?: unknown }).data;
  if (typeof data !== "object" || data === null || !("auth_type" in data)) {
    return undefined;
  }
  const authType = (data as { auth_type?: unknown }).auth_type;
  return authType === "oauth" || authType === "api_key" ? authType : undefined;
}

function rememberValidCallerAuthorization(
  cacheKey: string,
  authType: CallerAuthType
): void {
  const now = Date.now();
  for (const [key, entry] of validatedCallerAuthorizations) {
    if (entry.expiresAt <= now) validatedCallerAuthorizations.delete(key);
  }
  while (validatedCallerAuthorizations.size >= CALLER_AUTH_CACHE_MAX_ENTRIES) {
    const oldest = validatedCallerAuthorizations.keys().next().value;
    if (oldest === undefined) break;
    validatedCallerAuthorizations.delete(oldest);
  }
  validatedCallerAuthorizations.set(cacheKey, {
    authType,
    expiresAt: now + CALLER_AUTH_CACHE_TTL_MS,
  });
}

function resourceMetadataUrl(): string {
  const resource = process.env.SURF_MCP_RESOURCE_URL ?? "https://mcp.asksurf.ai";
  return `${resource}/.well-known/oauth-protected-resource`;
}

/**
 * Whether this deployment advertises an OAuth authorization server, i.e.
 * whether /.well-known/oauth-protected-resource is live (see wellknown.ts).
 */
export function oauthDiscoverable(): boolean {
  return Boolean(process.env.SURF_OAUTH_AUTHORIZATION_SERVER?.trim());
}

export type SignInError = "insufficient_scope" | "invalid_token";

/**
 * The WWW-Authenticate value a tool result carries in
 * _meta["mcp/www_authenticate"] to make ChatGPT open its account-linking UI
 * for that tool. ChatGPT requires both `error` and `error_description`.
 */
export function buildSignInChallenge(error: SignInError, description: string): string {
  return (
    `Bearer resource_metadata="${resourceMetadataUrl()}", ` +
    `error="${error}", error_description="${description}"`
  );
}
