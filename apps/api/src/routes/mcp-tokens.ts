import { Hono } from "hono";
import { API_PATHS, CreateMcpTokenSchema } from "@sdlc-ai/shared";
import type { McpTokenStore } from "../mcp/tokens.js";
import { parseBody } from "./app.js";

export function mcpTokensRoutes(store: McpTokenStore): Hono {
  const r = new Hono();

  r.get("/", async (c) => {
    const tokens = await store.listTokens();
    return c.json({ tokens, mcpEndpointPath: API_PATHS.mcp });
  });

  r.post("/", async (c) => {
    const input = await parseBody(c.req.raw, CreateMcpTokenSchema);
    const created = await store.createToken(input);
    return c.json(created, 201);
  });

  r.post("/:id/revoke", async (c) => {
    const updated = await store.revokeToken(c.req.param("id"));
    return c.json(updated);
  });

  r.delete("/:id", async (c) => {
    const result = await store.deleteToken(c.req.param("id"));
    return c.json(result);
  });

  return r;
}
