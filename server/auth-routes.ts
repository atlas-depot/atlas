import { Hono } from "hono";
import type { Context } from "hono";
import { apiError } from "../shared/http.ts";
import { applyResponseHeaders } from "./auth.ts";
import type { BrowserAuth } from "./browser-auth.ts";
import { LOGIN_TRANSACTION_COOKIE_NAME, readCookie } from "./cookies.ts";

function unauthorized(c: Context) {
  c.header("WWW-Authenticate", 'Bearer realm="atlas"');
  return c.json(apiError("UNAUTHENTICATED", "Sign in to continue."), 401);
}

/** Only same-origin absolute paths survive the sign-in round trip. */
function safeReturnTo(value: string | undefined, appOrigin: string): string | undefined {
  if (!value || value.length > 2_048 || !value.startsWith("/") || value.startsWith("//")) {
    return undefined;
  }
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return undefined;
  }
  try {
    const url = new URL(value, appOrigin);
    if (url.origin !== new URL(appOrigin).origin) return undefined;
    const destination = `${url.pathname}${url.search}${url.hash}`;
    if (
      destination.length > 2_048 ||
      !destination.startsWith("/") ||
      destination.startsWith("//")
    ) {
      return undefined;
    }
    return destination;
  } catch {
    return undefined;
  }
}

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

/**
 * The host the browser asked for, when it is known to differ from the configured origin. The
 * transaction cookie is host-only, so a sign-in started on another host can never complete: the
 * provider returns to the configured origin, where that cookie does not exist.
 */
function foreignHost(c: Context, appOrigin: string): boolean {
  const forwarded = c.req.header("X-Forwarded-Host")?.split(",")[0]?.trim();
  const direct = c.req.header("Host")?.trim();
  // A loopback Host is a proxy hop or a local run, not the address the browser opened.
  const host = forwarded || (direct && !LOOPBACK_HOST.test(direct) ? direct : undefined);
  return host !== undefined && host.toLowerCase() !== new URL(appOrigin).host;
}

/**
 * Public authentication routes. They mount before the protected API router so
 * that login and callback requests never require an existing session.
 */
export function createAuthRoutes(browserAuth: BrowserAuth, options: { appOrigin: string }) {
  const routes = new Hono();
  const home = new URL("/", options.appOrigin).toString();

  routes.get("/login", async (c) => {
    const returnTo = safeReturnTo(c.req.query("returnTo"), options.appOrigin);
    // Restart on the configured origin, once: the marker stops a proxy that hides the host from looping.
    if (c.req.query("canonical") === undefined && foreignHost(c, options.appOrigin)) {
      const restart = new URL("/api/auth/login", options.appOrigin);
      restart.searchParams.set("canonical", "1");
      if (returnTo) restart.searchParams.set("returnTo", returnTo);
      return c.redirect(restart.toString(), 302);
    }
    const { url, transactionCookie } = await browserAuth.startLogin(returnTo);
    c.header("Set-Cookie", transactionCookie, { append: true });
    return c.redirect(url, 302);
  });

  routes.get("/callback", async (c) => {
    const transaction = readCookie(c.req.header("Cookie") ?? null, LOGIN_TRANSACTION_COOKIE_NAME);
    if (c.req.query("error")) {
      const state = c.req.query("state");
      const canceled = browserAuth.cancelLogin({ state, transaction });
      if (!canceled.ok) {
        return c.json(apiError("FORBIDDEN", "Sign in state is invalid or expired."), 403);
      }
      c.header("Set-Cookie", canceled.clearTransactionCookie, { append: true });
      return c.json(apiError("UNAUTHENTICATED", "Sign in could not be completed."), 401);
    }
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || !state) {
      const canceled = browserAuth.cancelLogin({ state, transaction });
      if (canceled.ok) {
        c.header("Set-Cookie", canceled.clearTransactionCookie, { append: true });
      }
      return c.json(apiError("VALIDATION_ERROR", "Sign in callback is incomplete."), 400);
    }

    const result = await browserAuth.completeLogin({ code, state, transaction });
    if (!result.ok) {
      if (result.error === "invalid_transaction") {
        return c.json(apiError("FORBIDDEN", "Sign in state is invalid or expired."), 403);
      }
      c.header("Set-Cookie", result.clearTransactionCookie, { append: true });
      return c.json(apiError("UNAUTHENTICATED", "Sign in could not be completed."), 401);
    }

    c.header("Set-Cookie", result.clearTransactionCookie, { append: true });
    c.header("Set-Cookie", result.sessionCookie, { append: true });
    const returnTo = safeReturnTo(result.returnTo, options.appOrigin);
    return c.redirect(returnTo ? new URL(returnTo, options.appOrigin).toString() : home, 303);
  });

  routes.get("/session", async (c) => {
    // Bearer credentials never fall back to the ambient cookie on this route.
    if (c.req.raw.headers.has("Authorization")) return unauthorized(c);
    const responseHeaders = new Headers();
    const user = await browserAuth.readSession(c.req.raw, responseHeaders);
    applyResponseHeaders(c, responseHeaders);
    if (!user) return unauthorized(c);
    return c.json({ user });
  });

  routes.post("/logout", async (c) => {
    // Logout is a browser-session operation; Bearer credentials never fall
    // back to the ambient cookie on this route.
    if (c.req.raw.headers.has("Authorization")) return unauthorized(c);
    const { redirectTo, sessionCookie } = await browserAuth.logout(c.req.raw);
    c.header("Set-Cookie", sessionCookie, { append: true });
    return c.redirect(redirectTo, 303);
  });

  return routes;
}
