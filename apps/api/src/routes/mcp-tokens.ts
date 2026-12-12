import { Hono } from "hono";
import { API_PATHS, CreateMcpTokenSchema } from "@sdlc-ai/shared";
import { getAuth, hasOrgRole } from "../auth/middleware.js";
import { HttpError } from "../errors.js";
import type { McpTokenStore } from "../mcp/tokens.js";
import { parseBody } from "./body.js";

export function mcpTokensRoutes(store: McpTokenStore): Hono {
  const r = new Hono();

  // MCP token management is browser-only: `getAuth` rejects API-token callers on every route here.

  r.get("/", async (c) => {
    const auth = getAuth(c);
    const tokens = await store.listTokens(auth.orgId);
    return c.json({ tokens, mcpEndpointPath: API_PATHS.mcp });
  });

  r.post("/", async (c) => {
    const auth = getAuth(c);
    const input = await parseBody(c.req.raw, CreateMcpTokenSchema);
    if (input.role === "admin" || !input.projectIds || input.projectIds.length === 0) {
      if (!hasOrgRole(auth.role, "admin")) {
        throw new HttpError(403, "Creating an admin or unrestricted MCP token requires admin role or higher");
      }
    }
    const created = await store.createToken(auth.orgId, input, auth.user.id);
    return c.json(created, 201);
  });

  r.post("/:id/revoke", async (c) => {
    const auth = getAuth(c);
    if (!hasOrgRole(auth.role, "admin")) {
      throw new HttpError(403, "Requires admin role or higher");
    }
    const updated = await store.revokeToken(auth.orgId, c.req.param("id"));
    return c.json(updated);
  });

  r.delete("/:id", async (c) => {
    const auth = getAuth(c);
    if (!hasOrgRole(auth.role, "admin")) {
      throw new HttpError(403, "Requires admin role or higher");
    }
    const result = await store.deleteToken(auth.orgId, c.req.param("id"));
    return c.json(result);
  });

  return r;
}
