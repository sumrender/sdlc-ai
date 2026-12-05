import type { MiddlewareHandler } from "hono";
import { parseCookies } from "./session.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface CsrfMiddlewareOptions {
  allowedOrigins: Iterable<string>;
  sessionCookieName: string;
}

export function createCsrfMiddleware(options: CsrfMiddlewareOptions): MiddlewareHandler {
  const allowedOrigins = new Set(options.allowedOrigins);

  return async (c, next) => {
    if (!MUTATING_METHODS.has(c.req.method.toUpperCase())) {
      await next();
      return;
    }

    const authHeader = c.req.header("authorization")?.trim();
    if (authHeader && /^Bearer\s+\S+/i.test(authHeader)) {
      await next();
      return;
    }

    const cookies = parseCookies(c.req.header("cookie"));
    const sessionToken = cookies.get(options.sessionCookieName);
    if (!sessionToken) {
      await next();
      return;
    }

    const originHeader = c.req.header("origin")?.trim();
    const refererHeader = c.req.header("referer")?.trim();

    if (originHeader !== undefined) {
      if (!allowedOrigins.has(originHeader)) {
        return c.json({ error: "Cross-site request blocked" }, 403);
      }
      await next();
      return;
    }

    if (refererHeader !== undefined && refererHeader.length > 0) {
      let refererOrigin: string;
      try {
        refererOrigin = new URL(refererHeader).origin;
      } catch {
        return c.json({ error: "Cross-site request blocked" }, 403);
      }
      if (!allowedOrigins.has(refererOrigin)) {
        return c.json({ error: "Cross-site request blocked" }, 403);
      }
      await next();
      return;
    }

    const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
    if (secFetchSite !== "same-origin") {
      return c.json({ error: "Cross-site request blocked" }, 403);
    }

    await next();
  };
}
