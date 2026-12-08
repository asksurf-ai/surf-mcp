import { afterEach, describe, expect, test } from "bun:test";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleMcpHttpRequest } from "./http.js";
import type { OpenAPISpec } from "./spec.js";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
});

type Captured = { status?: number; headers?: Record<string, unknown>; body?: string };

function fakeExchange(
  method: string,
  headers: Record<string, string> = {},
  body?: Record<string, unknown>
) {
  const captured: Captured = {};
  const req = { method, headers, body } as unknown as IncomingMessage;
  const res = {
    writeHead(status: number, hdrs: Record<string, unknown>) {
      captured.status = status;
      captured.headers = hdrs;
      return res;
    },
    end(body?: string) {
      captured.body = body;
      return res;
    },
  } as unknown as ServerResponse;
  return { req, res, captured };
}

const SPEC: OpenAPISpec = {
  info: { title: "Surf", version: "test" },
  paths: {
    "/gateway/v1/market/price": {
      get: { operationId: "market-price", summary: "price", tags: ["Market"] },
    },
  },
};

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function postMcp(
  port: number,
  authorization: string,
  body: Record<string, unknown>
): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          authorization,
          "content-length": Buffer.byteLength(payload),
          "content-type": "application/json",
        },
      },
      (res) => {
        let responseBody = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          responseBody += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: responseBody });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

describe("handleMcpHttpRequest", () => {
  test("answers an authenticated GET with 405 instead of an empty SSE stream", async () => {
    globalThis.fetch = (async () =>
      Response.json({ data: { auth_type: "oauth" } })) as unknown as typeof fetch;
    const { req, res, captured } = fakeExchange("GET", {
      authorization: "Bearer valid-get-caller",
      accept: "text/event-stream",
    });

    await handleMcpHttpRequest(req, res, "chatgpt");

    expect(captured.status).toBe(405);
    expect(captured.headers?.allow).toBe("POST");
    expect(JSON.parse(captured.body ?? "{}").error.code).toBe(-32000);
  });

  test("still challenges a credential-less GET so OAuth discovery works", async () => {
    const { req, res, captured } = fakeExchange("GET");

    await handleMcpHttpRequest(req, res, "chatgpt");

    expect(captured.status).toBe(401);
    expect(String(captured.headers?.["www-authenticate"])).toContain("resource_metadata=");
  });

  const unauthenticatedRequests = [
    ["initialize", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }],
    ["tools/list", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }],
    [
      "tools/call",
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "surf_market", arguments: { command: "price" } },
      },
    ],
  ] as const;

  for (const [name, body] of unauthenticatedRequests) {
    test(`rejects unauthenticated HTTP ${name} even with a deployment key configured`, async () => {
      delete process.env.SURF_MCP_REQUIRE_AUTH;
      process.env.SURF_API_KEY = "deployment-service-key";
      process.env.SURF_MCP_RESOURCE_URL = "https://mcp.example.com";
      const { req, res, captured } = fakeExchange("POST", {}, body);

      await handleMcpHttpRequest(req, res, "default");

      expect(captured.status).toBe(401);
      expect(String(captured.headers?.["www-authenticate"])).toBe(
        'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"'
      );
      expect(JSON.parse(captured.body ?? "{}").error.code).toBe(-32001);
    });
  }

  test("rejects a malformed Authorization header on the ChatGPT route", async () => {
    process.env.SURF_API_KEY = "deployment-service-key";
    const { req, res, captured } = fakeExchange("POST", {
      authorization: "Basic deployment-service-key",
    });

    await handleMcpHttpRequest(req, res, "chatgpt");

    expect(captured.status).toBe(401);
    expect(String(captured.headers?.["www-authenticate"])).toContain("resource_metadata=");
  });

  test("rejects a well-formed token that Surf does not authenticate", async () => {
    globalThis.fetch = (async () =>
      Response.json(
        { error: { code: "UNAUTHORIZED", message: "invalid API key" } },
        { status: 401 }
      )) as unknown as typeof fetch;
    const { req, res, captured } = fakeExchange("POST", {
      authorization: "Bearer forged-caller-token",
    }, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });

    await handleMcpHttpRequest(req, res, "default");

    expect(captured.status).toBe(401);
    expect(String(captured.headers?.["www-authenticate"])).toContain(
      'error="invalid_token"'
    );
    expect(JSON.parse(captured.body ?? "{}").error.code).toBe(-32001);
  });

  test("forwards only the caller's token to the Surf data API", async () => {
    process.env.SURF_API_KEY = "deployment-service-key";
    let upstreamAuthorization: string | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/gateway/v1/auth/verify")) {
        return Response.json({ data: { auth_type: "api_key" } });
      }
      if (String(input) === "https://api.asksurf.ai/gateway/openapi.json") {
        return Response.json(SPEC);
      }
      upstreamAuthorization = new Headers(init?.headers).get("authorization") ?? undefined;
      return Response.json({ data: { price: 1 } });
    }) as typeof fetch;

    const server = createServer((req, res) => {
      void handleMcpHttpRequest(req, res, "default");
    });
    const port = await listen(server);

    try {
      const response = await postMcp(port, "Bearer valid-tool-caller", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "surf_market",
          arguments: { command: "price", params: { symbol: "BTC" } },
        },
      });

      expect(response.status).toBe(200);
      expect(upstreamAuthorization).toBe("Bearer valid-tool-caller");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  const acceptedCredentials = [
    { name: "OAuth on default MCP", profile: "default" as const, authType: "oauth" },
    { name: "OAuth on ChatGPT MCP", profile: "chatgpt" as const, authType: "oauth" },
    { name: "data:read API key on default MCP", profile: "default" as const, authType: "api_key" },
  ];
  for (const tc of acceptedCredentials) {
    test(`accepts ${tc.name}`, async () => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        if (String(input).endsWith("/gateway/v1/auth/verify")) {
          return Response.json({ data: { auth_type: tc.authType } });
        }
        if (String(input) === "https://api.asksurf.ai/gateway/openapi.json") {
          return Response.json(SPEC);
        }
        return Response.json({ data: {} });
      }) as typeof fetch;

      const server = createServer((req, res) => {
        void handleMcpHttpRequest(req, res, tc.profile);
      });
      const port = await listen(server);
      try {
        const response = await postMcp(
          port,
          `Bearer accepted-${tc.profile}-${tc.authType}-caller`,
          {
            jsonrpc: "2.0",
            id: 10,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          }
        );
        expect(response.status).toBe(200);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });
  }

  test("rejects an API key on the OAuth-only ChatGPT route", async () => {
    globalThis.fetch = (async () =>
      Response.json({ data: { auth_type: "api_key" } })) as unknown as typeof fetch;
    const { req, res, captured } = fakeExchange("POST", {
      authorization: "Bearer chatgpt-api-key-caller",
    }, {
      jsonrpc: "2.0",
      id: 11,
      method: "initialize",
      params: {},
    });

    await handleMcpHttpRequest(req, res, "chatgpt");

    expect(captured.status).toBe(401);
    expect(String(captured.headers?.["www-authenticate"])).toContain(
      "requires a Surf OAuth sign-in"
    );
  });
});
