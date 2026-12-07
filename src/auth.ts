/**
 * Per-request credential resolution for calls to the Surf data API.
 *
 * Hosted (Streamable HTTP) deployments forward the caller's own
 * `Authorization` header so usage and billing attach to the caller's Surf
 * account. Only the local stdio command may use its process-level
 * SURF_API_KEY, because that key belongs to the person running the client.
 */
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
