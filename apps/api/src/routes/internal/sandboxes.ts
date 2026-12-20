import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { SandboxHeartbeatPayloadSchema, SandboxReadyPayloadSchema } from "@sdlc-ai/shared";
import type { RunTokenSecret } from "../../execution/run-tokens.js";
import {
  DEFAULT_MAX_CONTROL_JSON_BYTES,
  readLimitedJson,
  verifySandboxBearer,
  type InternalSandboxDeps,
} from "./shared.js";

export type { InternalSandboxDeps };

export interface InternalSandboxesDeps {
  runTokenSecret: RunTokenSecret;
  sandbox?: InternalSandboxDeps;
  streamKeepaliveMs?: number;
}

export function createInternalSandboxesRouter(deps: InternalSandboxesDeps): Hono {
  const router = new Hono();
  const keepaliveMs = deps.streamKeepaliveMs ?? 20_000;

  router.get("/internal/sandboxes/:sandboxId/spec", async (c) => {
    const auth = verifySandboxBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:bootstrap")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const spec = await deps.sandbox.getBootstrapSpec(sandboxId);
    if (!spec) {
      return c.json({ error: "SandboxBootstrapSpec not found" }, 404);
    }
    return c.json(spec, 200);
  });

  router.post("/internal/sandboxes/:sandboxId/ready", async (c) => {
    const auth = verifySandboxBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:heartbeat")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;
    const parsed = SandboxReadyPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.sandboxId !== sandboxId) {
      return c.json({ error: "Sandbox ready sandboxId mismatch" }, 400);
    }
    const accepted = await deps.sandbox.onSandboxReady(sandboxId, parsed.data);
    if (!accepted) {
      return c.json({ error: "Sandbox not found or stopped" }, 404);
    }
    return c.json({ ok: true }, 200);
  });

  router.post("/internal/sandboxes/:sandboxId/heartbeat", async (c) => {
    const auth = verifySandboxBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:heartbeat")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;
    const parsed = SandboxHeartbeatPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.sandboxId !== sandboxId) {
      return c.json({ error: "Sandbox heartbeat sandboxId mismatch" }, 400);
    }
    const accepted = await deps.sandbox.onSandboxHeartbeat(sandboxId, parsed.data);
    if (!accepted) {
      return c.json({ error: "Sandbox not found or stopped" }, 404);
    }
    return c.json({ ok: true }, 200);
  });

  router.get("/internal/sandboxes/:sandboxId/stream", async (c) => {
    const auth = verifySandboxBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:stream")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const active = await deps.sandbox.isSandboxActive(sandboxId);
    if (!active) {
      return c.json({ error: "Sandbox is not active" }, 404);
    }

    const sandboxDeps = deps.sandbox;
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let open = true;
      let finishResolver: (() => void) | null = null;
      const donePromise = new Promise<void>((resolve) => {
        finishResolver = resolve;
      });
      const finish = () => {
        if (!open) return;
        open = false;
        finishResolver?.();
      };

      const detach = sandboxDeps.attachStream(sandboxId, {
        send: async (cmd) => {
          if (!open) throw new Error("Stream closed");
          await stream.writeSSE({ event: "command", data: JSON.stringify(cmd) });
        },
        close: () => {
          finish();
        },
      });

      stream.onAbort(() => {
        detach();
        finish();
      });

      await stream.write(": connected\n\n").catch(() => finish());

      const keepaliveTimer = setInterval(() => {
        if (!open) return;
        void stream.write(": keepalive\n\n").catch(() => finish());
      }, keepaliveMs);
      keepaliveTimer.unref?.();

      try {
        await donePromise;
      } finally {
        clearInterval(keepaliveTimer);
        detach();
        await stream.close().catch(() => undefined);
      }
    });
  });

  router.post("/internal/sandboxes/:sandboxId/token/refresh", async (c) => {
    const auth = verifySandboxBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:refresh")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const refreshed = await deps.sandbox.refreshSandboxToken(sandboxId);
    if (!refreshed) {
      return c.json({ error: "Sandbox is not active" }, 403);
    }
    return c.json(refreshed, 200);
  });

  router.post("/internal/sandboxes/:sandboxId/runs/:runId/token/refresh", async (c) => {
    const auth = verifySandboxBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    const runId = c.req.param("runId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:refresh")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const refreshed = await deps.sandbox.refreshRunToken(sandboxId, runId);
    if (!refreshed) {
      return c.json({ error: "Run or sandbox is not active" }, 403);
    }
    return c.json(refreshed, 200);
  });

  return router;
}
