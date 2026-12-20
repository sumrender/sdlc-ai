import { Hono } from "hono";
import { assertApiAccess, getApiAuth, tokenProjectScope } from "../auth/middleware.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import { messageProjectId, messageTaskId, type EventBus } from "../events/bus.js";
import { findProject, getTask } from "../pipeline/tasks.js";
import { keepSseAlive, streamSseResponse } from "./sse.js";

export function eventRoutes(eventBus: EventBus, dbScope: DbScope) {
  const r = new Hono();

  r.get("/", async (c) => {
    const auth = getApiAuth(c, "read");
    // Project-scoped tokens only ever receive events for their own projects (null = unrestricted).
    const scope = tokenProjectScope(auth);
    const taskId = c.req.query("taskId")?.trim() || undefined;
    const rawProjectId = c.req.query("projectId")?.trim() || undefined;

    let projectId: string | undefined;
    if (rawProjectId || taskId) {
      projectId = await dbScope.forOrg(auth.orgId).query(async (tx) => {
        let resolvedProjectId: string | undefined;
        if (rawProjectId) {
          const proj = await findProject(auth.orgId, rawProjectId, tx);
          if (!proj) {
            throw new HttpError(404, `Project not found: ${rawProjectId}`);
          }
          resolvedProjectId = proj.id;
        }
        if (taskId) {
          const task = await getTask(auth.orgId, taskId, tx, eventBus);
          if (!task) {
            throw new HttpError(404, "Task not found");
          }
          if (resolvedProjectId && task.projectId !== resolvedProjectId) {
            throw new HttpError(404, "Task not found");
          }
          assertApiAccess(auth, "read", task.projectId);
        }
        if (resolvedProjectId) {
          assertApiAccess(auth, "read", resolvedProjectId);
        }
        return resolvedProjectId;
      });
    }

    return streamSseResponse(c, async (stream) => {
      let open = true;
      const unsubscribe = eventBus.subscribe((message) => {
        if (!open) return;
        if (message.orgId !== auth.orgId) return;
        if (taskId && messageTaskId(message) !== taskId) return;
        if (projectId && messageProjectId(message) !== projectId) return;
        if (scope && !scope.includes(messageProjectId(message))) return;
        void stream.writeSSE({ event: message.kind, data: JSON.stringify(message) }).catch(() => undefined);
      });
      stream.onAbort(() => {
        open = false;
        unsubscribe();
      });
      await stream.writeSSE({
        event: "ready",
        data: JSON.stringify({ taskId: taskId ?? null, projectId: projectId ?? null, at: new Date().toISOString() }),
      });
      await keepSseAlive(stream, () => open);
    });
  });

  return r;
}
