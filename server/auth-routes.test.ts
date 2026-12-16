import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { sessionResponseSchema, type SessionUser } from "../shared/auth.ts";
import { createApp } from "./app.ts";
import { createAuthRoutes } from "./auth-routes.ts";
import { createRequestAuthenticator, type AuthenticateRequest } from "./auth.ts";
import type { BrowserAuth } from "./browser-auth.ts";
import {
  LOGIN_TRANSACTION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  sessionCookieName,
} from "./cookies.ts";

const appOrigin = "https://app.example.test";
// HTTPS origin, so the session cookie carries the __Host- prefix.
const SESSION_COOKIE = sessionCookieName(true);
const alice: SessionUser = {
  id: "user_alice",
  email: "alice@example.test",
  firstName: "Alice",
  lastName: null,
};
const transactionCookie = `${LOGIN_TRANSACTION_COOKIE_NAME}=txn; Path=/api/auth; HttpOnly; SameSite=Lax; Secure; Max-Age=600`;
const clearTransactionCookie = `${LOGIN_TRANSACTION_COOKIE_NAME}=; Path=/api/auth; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;
const sessionCookie = `${SESSION_COOKIE}=session_fixture; Path=/; HttpOnly; SameSite=Lax; Secure`;
const clearSessionCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;

type FakeOptions = {
  user?: SessionUser | null;
  authenticate?: AuthenticateRequest;
  startLogin?: BrowserAuth["startLogin"];
  completeLogin?: BrowserAuth["completeLogin"];
  cancelLogin?: BrowserAuth["cancelLogin"];
  readSession?: BrowserAuth["readSession"];
  logout?: BrowserAuth["logout"];
};

function fakeBrowserAuth(options: FakeOptions = {}): BrowserAuth {
  const user = options.user === undefined ? alice : options.user;
  return {
    authenticate: options.authenticate ?? (async () => (user ? { userId: user.id } : null)),
    readSession: options.readSession ?? (async () => user),
    startLogin:
      options.startLogin ??
      (async () => ({
        url: "https://auth.example.test/authorize?state=state_fixture",
        transactionCookie,
      })),
    completeLogin:
      options.completeLogin ??
      (async () => ({ ok: true, user: alice, sessionCookie, clearTransactionCookie })),
    cancelLogin:
      options.cancelLogin ??
      ((input) =>
        input.state === "state_fixture" && input.transaction === "txn"
          ? { ok: true, clearTransactionCookie }
          : { ok: false, error: "invalid_transaction" }),
    logout:
      options.logout ??
      (async () => ({
        redirectTo:
          "https://auth.example.test/user_management/sessions/logout?session_id=session_alice&return_to=https%3A%2F%2Fapp.example.test%2F",
        sessionCookie: clearSessionCookie,
      })),
  };
}

function createTestApp(
  auth: BrowserAuth,
  authenticateRequest: AuthenticateRequest = auth.authenticate,
) {
  return createApp(authenticateRequest, {
    appOrigin,
    authRoutes: createAuthRoutes(auth, { appOrigin }),
  });
}

function notesPath(method: string): string {
  return method === "POST" ? "/api/notes" : "/api/notes/note_fixture";
}

describe("public authentication routes", () => {
  it("redirects login to hosted AuthKit and sets the transaction cookie", async () => {
    const response = await createTestApp(fakeBrowserAuth()).request("/api/auth/login");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://auth.example.test/authorize?state=state_fixture",
    );
    expect(response.headers.getSetCookie()).toEqual([transactionCookie]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("restarts a sign-in opened on another host at the configured origin, once", async () => {
    const startLogin = vi.fn<BrowserAuth["startLogin"]>(async () => ({
      url: "https://auth.example.test/authorize?state=state_fixture",
      transactionCookie,
    }));
    const app = createTestApp(fakeBrowserAuth({ startLogin }));
    const login = (path: string, headers: Record<string, string>) => app.request(path, { headers });

    const foreign = await login(`/api/auth/login?returnTo=${encodeURIComponent("/notes/x")}`, {
      "X-Forwarded-Host": "other.example.test",
    });
    expect(foreign.status).toBe(302);
    expect(foreign.headers.get("Location")).toBe(
      `${appOrigin}/api/auth/login?canonical=1&returnTo=%2Fnotes%2Fx`,
    );
    // No transaction starts on a host that cannot finish it.
    expect(foreign.headers.get("Set-Cookie")).toBeNull();
    expect(startLogin).not.toHaveBeenCalled();
    // Without a forwarding proxy the browser's host arrives as Host.
    const direct = await login("/api/auth/login", { Host: "other.example.test" });
    expect(direct.headers.get("Location")).toBe(`${appOrigin}/api/auth/login?canonical=1`);

    for (const [path, headers] of [
      ["/api/auth/login", { "X-Forwarded-Host": "app.example.test" }],
      ["/api/auth/login", { Host: "127.0.0.1:3001" }],
      // A proxy that hides the browser's host must not loop.
      ["/api/auth/login?canonical=1", { "X-Forwarded-Host": "other.example.test" }],
    ] as const) {
      const response = await login(path, headers);
      expect(response.headers.get("Location")).toContain("https://auth.example.test/authorize");
    }
  });

  it("carries a safe note path through login and the callback", async () => {
    const returnTo = "/notes/11111111-1111-4111-8111-111111111111";
    const startLogin = vi.fn<BrowserAuth["startLogin"]>(async () => ({
      url: "https://auth.example.test/authorize?state=state_fixture",
      transactionCookie,
    }));
    const login = await createTestApp(fakeBrowserAuth({ startLogin })).request(
      `/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
    );
    expect(login.status).toBe(302);
    expect(startLogin).toHaveBeenCalledWith(returnTo);

    const completeLogin = vi.fn<BrowserAuth["completeLogin"]>(async () => ({
      ok: true,
      user: alice,
      sessionCookie,
      clearTransactionCookie,
      returnTo,
    }));
    const callback = await createTestApp(fakeBrowserAuth({ completeLogin })).request(
      "/api/auth/callback?code=code_fixture&state=state_fixture",
      { headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` } },
    );
    expect(callback.status).toBe(303);
    expect(callback.headers.get("Location")).toBe(`${appOrigin}${returnTo}`);
  });

  it("drops an external return path from login and callback", async () => {
    const startLogin = vi.fn<BrowserAuth["startLogin"]>(async () => ({
      url: "https://auth.example.test/authorize?state=state_fixture",
      transactionCookie,
    }));
    const login = await createTestApp(fakeBrowserAuth({ startLogin })).request(
      `/api/auth/login?returnTo=${encodeURIComponent("https://evil.example/notes/x")}`,
    );
    expect(login.status).toBe(302);
    expect(startLogin).toHaveBeenCalledWith(undefined);

    const completeLogin = vi.fn<BrowserAuth["completeLogin"]>(async () => ({
      ok: true,
      user: alice,
      sessionCookie,
      clearTransactionCookie,
      returnTo: "//evil.example/notes/x",
    }));
    const callback = await createTestApp(fakeBrowserAuth({ completeLogin })).request(
      "/api/auth/callback?code=code_fixture&state=state_fixture",
      { headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` } },
    );
    expect(callback.status).toBe(303);
    expect(callback.headers.get("Location")).toBe(`${appOrigin}/`);
  });

  it("drops a return path that normalizes to a protocol-relative URL", async () => {
    const startLogin = vi.fn<BrowserAuth["startLogin"]>(async () => ({
      url: "https://auth.example.test/authorize?state=state_fixture",
      transactionCookie,
    }));
    const login = await createTestApp(fakeBrowserAuth({ startLogin })).request(
      `/api/auth/login?returnTo=${encodeURIComponent("/.//evil.example/notes/x")}`,
    );
    expect(login.status).toBe(302);
    expect(startLogin).toHaveBeenCalledWith(undefined);
  });

  it("does not leak provider errors from login", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const response = await createTestApp(
      fakeBrowserAuth({
        startLogin: async () => {
          throw new Error("SYNTHETIC_SECRET");
        },
      }),
    ).request("/api/auth/login");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("SYNTHETIC_SECRET");
    expect(JSON.stringify(log.mock.calls)).not.toContain("SYNTHETIC_SECRET");
  });

  it("validates the callback, sets the session and clears the transaction", async () => {
    const completeLogin = vi.fn<BrowserAuth["completeLogin"]>(async () => ({
      ok: true,
      user: alice,
      sessionCookie,
      clearTransactionCookie,
    }));
    const response = await createTestApp(fakeBrowserAuth({ completeLogin })).request(
      "/api/auth/callback?code=code_fixture&state=state_fixture",
      { headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` } },
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(`${appOrigin}/`);
    expect(response.headers.getSetCookie()).toEqual([clearTransactionCookie, sessionCookie]);
    expect(completeLogin).toHaveBeenCalledWith({
      code: "code_fixture",
      state: "state_fixture",
      transaction: "txn",
    });
  });

  it("clears the transaction when the provider reports a cancelled login", async () => {
    const completeLogin = vi.fn(async () => {
      throw new Error("Callback must not be exchanged");
    });
    const response = await createTestApp(fakeBrowserAuth({ completeLogin })).request(
      "/api/auth/callback?error=access_denied&state=state_fixture",
      { headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` } },
    );
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([clearTransactionCookie]);
    expect(completeLogin).not.toHaveBeenCalled();
  });

  it("does not clear a pending transaction when a cancelled login has an invalid state", async () => {
    const completeLogin = vi.fn(async () => {
      throw new Error("Callback must not be exchanged");
    });
    const response = await createTestApp(fakeBrowserAuth({ completeLogin })).request(
      "/api/auth/callback?error=access_denied&state=wrong-state",
      { headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` } },
    );
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(completeLogin).not.toHaveBeenCalled();
  });

  it("rejects an incomplete callback before exchange", async () => {
    const completeLogin = vi.fn(async () => {
      throw new Error("Callback must not be exchanged");
    });
    const response = await createTestApp(fakeBrowserAuth({ completeLogin })).request(
      "/api/auth/callback?code=only-code",
      { headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` } },
    );
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(completeLogin).not.toHaveBeenCalled();
  });

  it.each(["invalid_transaction", "invalid_code"] as const)(
    "maps a %s callback result without exposing provider details",
    async (error) => {
      const result =
        error === "invalid_transaction"
          ? { ok: false as const, error: "invalid_transaction" as const }
          : { ok: false as const, error: "invalid_code" as const, clearTransactionCookie };
      const response = await createTestApp(
        fakeBrowserAuth({ completeLogin: async () => result }),
      ).request("/api/auth/callback?code=code_fixture&state=state_fixture", {
        headers: { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` },
      });
      expect(response.status).toBe(error === "invalid_transaction" ? 403 : 401);
      expect(response.headers.getSetCookie()).toEqual(
        error === "invalid_transaction" ? [] : [clearTransactionCookie],
      );
      expect(await response.text()).not.toContain("provider");
    },
  );

  it("preserves the transaction after a wrong-state callback and completes the valid callback", async () => {
    const completeLogin: BrowserAuth["completeLogin"] = vi.fn(async (input) => {
      if (input.state !== "state_fixture") {
        return { ok: false as const, error: "invalid_transaction" as const };
      }
      return { ok: true as const, user: alice, sessionCookie, clearTransactionCookie };
    });
    const app = createTestApp(fakeBrowserAuth({ completeLogin }));
    const headers = { Cookie: `${LOGIN_TRANSACTION_COOKIE_NAME}=txn` };
    const wrong = await app.request("/api/auth/callback?code=anything&state=wrong", {
      headers,
    });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.getSetCookie()).toEqual([]);
    const valid = await app.request("/api/auth/callback?code=code_fixture&state=state_fixture", {
      headers,
    });
    expect(valid.status).toBe(303);
    expect(valid.headers.getSetCookie()).toEqual([clearTransactionCookie, sessionCookie]);
    expect(completeLogin).toHaveBeenCalledTimes(2);
  });

  it("returns the browser session without tokens", async () => {
    const response = await createTestApp(fakeBrowserAuth()).request("/api/auth/session", {
      headers: { Cookie: `${SESSION_COOKIE}=session_fixture` },
    });
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(sessionResponseSchema.parse(body)).toEqual({ user: alice });
    expect(JSON.stringify(body)).not.toMatch(/token/i);
  });

  it("returns the existing 401 challenge without a browser session", async () => {
    const response = await createTestApp(fakeBrowserAuth({ user: null })).request(
      "/api/auth/session",
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="atlas"');
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  });

  it.each(["", "Bearer fake"])(
    "never falls back to the cookie when session receives Bearer credentials: %s",
    async (authorization) => {
      const readSession = vi.fn(async () => alice);
      const response = await createTestApp(fakeBrowserAuth({ readSession })).request(
        "/api/auth/session",
        {
          headers: {
            Cookie: `${SESSION_COOKIE}=session_fixture`,
            Authorization: authorization,
          },
        },
      );
      expect(response.status).toBe(401);
      expect(readSession).not.toHaveBeenCalled();
    },
  );

  it("applies a refreshed cookie from the session reader", async () => {
    const readSession: BrowserAuth["readSession"] = async (_request, headers) => {
      headers?.append("Set-Cookie", sessionCookie);
      return alice;
    };
    const response = await createTestApp(fakeBrowserAuth({ readSession })).request(
      "/api/auth/session",
    );
    expect(response.headers.getSetCookie()).toEqual([sessionCookie]);
  });

  it("uses the WorkOS logout flow for an origin-checked request", async () => {
    const logout = vi.fn(async () => ({
      redirectTo:
        "https://auth.example.test/user_management/sessions/logout?session_id=session_alice",
      sessionCookie: clearSessionCookie,
    }));
    const response = await createTestApp(fakeBrowserAuth({ logout })).request("/api/auth/logout", {
      method: "POST",
      headers: { Origin: appOrigin, Cookie: `${SESSION_COOKIE}=session_fixture` },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      "https://auth.example.test/user_management/sessions/logout?session_id=session_alice",
    );
    expect(response.headers.getSetCookie()).toEqual([clearSessionCookie]);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "https://evil.example.test"])(
    "rejects logout with a missing or mismatched origin: %s",
    async (origin) => {
      const logout = vi.fn(async () => ({
        redirectTo: appOrigin,
        sessionCookie: clearSessionCookie,
      }));
      const headers: Record<string, string> = {
        Cookie: `${SESSION_COOKIE}=session_fixture`,
      };
      if (origin) headers.Origin = origin;
      const response = await createTestApp(fakeBrowserAuth({ logout })).request(
        "/api/auth/logout",
        { method: "POST", headers },
      );
      expect(response.status).toBe(403);
      expect(logout).not.toHaveBeenCalled();
      expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    },
  );

  it.each(["", "Bearer fake"])(
    "does not use the cookie session for Bearer logout requests: %s",
    async (authorization) => {
      const logout = vi.fn(async () => ({
        redirectTo: appOrigin,
        sessionCookie: clearSessionCookie,
      }));
      const response = await createTestApp(fakeBrowserAuth({ logout })).request(
        "/api/auth/logout",
        {
          method: "POST",
          headers: {
            Origin: appOrigin,
            Cookie: `${SESSION_COOKIE}=session_fixture`,
            Authorization: authorization,
          },
        },
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="atlas"');
      expect(logout).not.toHaveBeenCalled();
    },
  );
});

describe("protected API origin boundary", () => {
  it.each(["POST", "PUT", "DELETE"] as const)(
    "rejects cookie-authenticated %s requests without the exact origin",
    async (method) => {
      const authenticateRequest = vi.fn(async () => ({ userId: alice.id }));
      const auth = fakeBrowserAuth({ authenticate: authenticateRequest });
      const app = createTestApp(auth, authenticateRequest);
      const unsafeRequests: Array<Record<string, string>> = [
        { Cookie: `${SESSION_COOKIE}=session_fixture` },
        {
          Cookie: `${SESSION_COOKIE}=session_fixture`,
          Origin: "https://evil.example.test",
        },
        // A leftover unprefixed cookie still counts as ambient identity.
        { Cookie: `${SESSION_COOKIE_NAME}=session_fixture`, Origin: "https://evil.example.test" },
      ];
      for (const headers of unsafeRequests) {
        const response = await app.request(notesPath(method), { method, headers });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
      }
      expect(authenticateRequest).not.toHaveBeenCalled();
    },
  );

  it.each(["POST", "PUT", "DELETE"] as const)(
    "allows a cookie-authenticated %s request from the configured origin",
    async (method) => {
      const authenticateRequest = vi.fn(async () => ({ userId: alice.id }));
      const app = createTestApp(
        fakeBrowserAuth({ authenticate: authenticateRequest }),
        authenticateRequest,
      );
      const response = await app.request(notesPath(method), {
        method,
        headers: {
          Cookie: `${SESSION_COOKIE}=session_fixture`,
          Origin: appOrigin,
        },
      });
      expect(response.status).toBe(503);
      expect(authenticateRequest).toHaveBeenCalledTimes(1);
    },
  );

  it("does not require an origin for safe methods", async () => {
    const response = await createTestApp(fakeBrowserAuth()).request("/api/notes", {
      headers: { Cookie: `${SESSION_COOKIE}=session_fixture` },
    });
    expect(response.status).toBe(503);
  });

  it.each(["POST", "PUT", "DELETE"] as const)(
    "exempts Bearer %s requests from the cookie origin check",
    async (method) => {
      const authenticateRequest = vi.fn(async () => ({ userId: alice.id }));
      const app = createTestApp(
        fakeBrowserAuth({ authenticate: authenticateRequest }),
        authenticateRequest,
      );
      const response = await app.request(notesPath(method), {
        method,
        headers: {
          Cookie: `${SESSION_COOKIE}=session_fixture`,
          Authorization: "Bearer fake",
        },
      });
      expect(response.status).toBe(503);
      expect(authenticateRequest).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["POST", "PUT", "DELETE"] as const)(
    "does not fall back to the cookie when a Bearer %s request has no origin",
    async (method) => {
      for (const authorization of ["", "Bearer invalid"]) {
        const app = createTestApp(
          fakeBrowserAuth(),
          createRequestAuthenticator(
            async () => null,
            async () => ({ userId: alice.id }),
          ),
        );
        const response = await app.request(notesPath(method), {
          method,
          headers: {
            Cookie: `${SESSION_COOKIE}=session_fixture`,
            Authorization: authorization,
          },
        });
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="atlas"');
      }
    },
  );

  it("applies refreshed cookies from the authenticator to protected responses", async () => {
    const authenticateRequest: AuthenticateRequest = async (_request, headers) => {
      headers?.append("Set-Cookie", sessionCookie);
      return { userId: alice.id };
    };
    const response = await createTestApp(
      fakeBrowserAuth({ authenticate: authenticateRequest }),
      authenticateRequest,
    ).request("/api/notes", {
      headers: { Cookie: `${SESSION_COOKIE}=old` },
    });
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([sessionCookie]);
  });
});
