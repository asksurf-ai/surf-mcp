import { afterEach, describe, expect, test } from "bun:test";
import {
  buildAuthChallenge,
  buildInvalidTokenChallenge,
  buildOAuthOnlyChallenge,
  isBearerAuthorization,
  resolveAuthorization,
  validateCallerAuthorization,
} from "./auth.js";
import { buildProtectedResourceMetadata } from "./wellknown.js";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("resolveAuthorization", () => {
  test("forwards an HTTP caller's Authorization header verbatim", () => {
    process.env.SURF_API_KEY = "service-key";
    expect(
      resolveAuthorization({
        authorization: "Bearer sk-surf-user",
        transport: "http",
      })
    ).toBe("Bearer sk-surf-user");
  });

  test("HTTP never falls back to the deployment service key", () => {
    process.env.SURF_API_KEY = "service-key";
    expect(resolveAuthorization({ transport: "http" })).toBeUndefined();
    expect(
      resolveAuthorization({ authorization: "   ", transport: "http" })
    ).toBeUndefined();
  });

  test("stdio falls back to SURF_API_KEY when no header is sent", () => {
    process.env.SURF_API_KEY = "service-key";
    expect(resolveAuthorization({ transport: "stdio" })).toBe("Bearer service-key");
    expect(
      resolveAuthorization({ authorization: "   ", transport: "stdio" })
    ).toBe("Bearer service-key");
  });

  test("returns undefined without a header or local env key", () => {
    delete process.env.SURF_API_KEY;
    expect(resolveAuthorization({ transport: "stdio" })).toBeUndefined();
    expect(resolveAuthorization()).toBeUndefined();
  });
});

describe("buildProtectedResourceMetadata", () => {
  test("returns null until an authorization server is configured", () => {
    delete process.env.SURF_OAUTH_AUTHORIZATION_SERVER;
    expect(buildProtectedResourceMetadata()).toBeNull();
  });

  test("builds RFC 9728 metadata from environment", () => {
    process.env.SURF_OAUTH_AUTHORIZATION_SERVER = "https://api.ask.surf/muninn/v2/oauth/";
    process.env.SURF_MCP_RESOURCE_URL = "https://mcp.example.com";

    expect(buildProtectedResourceMetadata()).toEqual({
      resource: "https://mcp.example.com",
      // The issuer itself, trailing slash stripped: OIDC clients compare the
      // discovery document's issuer to this value by exact string match.
      authorization_servers: ["https://api.ask.surf/muninn/v2/oauth"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["data:read", "openid", "email"],
      resource_name: "Surf MCP",
      resource_documentation: "https://github.com/asksurf-ai/surf-mcp",
    });
  });

  test("defaults the resource URL to the hosted endpoint", () => {
    process.env.SURF_OAUTH_AUTHORIZATION_SERVER = "https://api.ask.surf";
    delete process.env.SURF_MCP_RESOURCE_URL;

    expect(buildProtectedResourceMetadata()?.resource).toBe(
      "https://mcp.asksurf.ai"
    );
  });
});

describe("buildAuthChallenge", () => {
  test("always challenges a credential-less request", () => {
    delete process.env.SURF_MCP_REQUIRE_AUTH;
    process.env.SURF_MCP_RESOURCE_URL = "https://mcp.example.com";
    expect(buildAuthChallenge(undefined)).toBe(
      'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"'
    );
  });

  test("defaults the resource URL to the hosted endpoint", () => {
    delete process.env.SURF_MCP_RESOURCE_URL;
    expect(buildAuthChallenge("")).toContain("https://mcp.asksurf.ai/.well-known");
  });

  test("requests carrying a Bearer credential pass through unchallenged", () => {
    expect(buildAuthChallenge("Bearer sk-surf-user")).toBeNull();
    expect(buildAuthChallenge("bearer eyJhbGciOiJSUzI1NiJ9.e30.sig")).toBeNull();
  });

  test("challenges malformed Authorization headers", () => {
    expect(buildAuthChallenge("Basic sk-surf-user")).not.toBeNull();
    expect(buildAuthChallenge("Bearer")).not.toBeNull();
    expect(buildAuthChallenge("Bearer ")).not.toBeNull();
  });
});

describe("validateCallerAuthorization", () => {
  test("accepts a data:read API key and requests the auth verifier without redirects", async () => {
    let request:
      | { url: string; authorization: string | null; redirect: RequestInit["redirect"] }
      | undefined;
    const result = await validateCallerAuthorization(
      "Bearer valid-api-key-auth-test",
      (async (input: string | URL | Request, init?: RequestInit) => {
        request = {
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
        };
        return Response.json({ data: { auth_type: "api_key" } });
      }) as unknown as typeof fetch
    );

    expect(result).toEqual({ status: "valid", authType: "api_key" });
    expect(request?.url).toBe("https://api.asksurf.ai/gateway/v1/auth/verify");
    expect(request?.authorization).toBe("Bearer valid-api-key-auth-test");
    expect(request?.redirect).toBe("error");
  });

  test("rejects a credential the Surf API does not authenticate", async () => {
    const result = await validateCallerAuthorization(
      "Bearer invalid-caller-auth-test",
      (async () =>
        Response.json(
          { error: { code: "UNAUTHORIZED", message: "invalid API key" } },
          { status: 401 }
        )) as unknown as typeof fetch
    );

    expect(result).toEqual({ status: "invalid" });
  });

  test("fails closed when the auth authority is unavailable", async () => {
    const result = await validateCallerAuthorization(
      "Bearer unavailable-caller-auth-test",
      (async () => {
        throw new Error("upstream unavailable");
      }) as unknown as typeof fetch
    );

    expect(result).toEqual({ status: "unavailable" });
  });

  test("builds an RFC 6750 invalid_token challenge", () => {
    process.env.SURF_MCP_RESOURCE_URL = "https://mcp.example.com";
    expect(buildInvalidTokenChallenge()).toContain('error="invalid_token"');
    expect(buildInvalidTokenChallenge()).toContain("https://mcp.example.com/.well-known");
  });

  test("preserves the OAuth auth type in the successful cache", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      return Response.json({ data: { auth_type: "oauth" } });
    }) as unknown as typeof fetch;

    expect(
      await validateCallerAuthorization("Bearer cached-oauth-auth-test", fetcher)
    ).toEqual({ status: "valid", authType: "oauth" });
    expect(
      await validateCallerAuthorization("Bearer cached-oauth-auth-test", fetcher)
    ).toEqual({ status: "valid", authType: "oauth" });
    expect(calls).toBe(1);
  });

  test("builds an OAuth-only challenge", () => {
    process.env.SURF_MCP_RESOURCE_URL = "https://mcp.example.com";
    const challenge = buildOAuthOnlyChallenge();
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain("requires a Surf OAuth sign-in");
  });
});

describe("isBearerAuthorization", () => {
  test("accepts RFC 6750 bearer credentials", () => {
    expect(isBearerAuthorization("Bearer abc.DEF-123_+/=")).toBe(true);
    expect(isBearerAuthorization("bearer opaque-token")).toBe(true);
  });

  test("rejects other schemes and missing credentials", () => {
    expect(isBearerAuthorization(undefined)).toBe(false);
    expect(isBearerAuthorization("Basic abc")).toBe(false);
    expect(isBearerAuthorization("Bearer a b")).toBe(false);
  });
});
