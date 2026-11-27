import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { resolveE2eEnv } from "../env";

export const API_BASE_URL = resolveE2eEnv().apiURL.replace(/\/+$/, "");

export interface RuntimeErrorMonitor {
  assertNoErrors: () => void;
}

/** Captures uncaught page errors and console errors for a Playwright page. */
export function attachRuntimeErrorMonitor(page: Page): RuntimeErrorMonitor {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  return {
    assertNoErrors: () => {
      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("; ")}`).toEqual([]);
    },
  };
}

/** Deletes a project by ID or slug via the control-plane API, ignoring 404 if already removed. */
export async function cleanupProjectBySlug(request: APIRequestContext, slug: string): Promise<void> {
  const res = await request.delete(`${API_BASE_URL}/api/projects/${encodeURIComponent(slug)}`);
  if (res.status() === 404) return;
  if (!res.ok()) {
    throw new Error(`Failed to clean up project "${slug}": ${res.status()} ${await res.text()}`);
  }
}

/** Deletes a task by ID via the control-plane API, ignoring 404 if already removed. */
export async function cleanupTaskById(request: APIRequestContext, taskId: string): Promise<void> {
  const res = await request.delete(`${API_BASE_URL}/api/tasks/${encodeURIComponent(taskId)}`, {
    data: {},
  });
  if (res.status() === 404) return;
  if (!res.ok()) {
    throw new Error(`Failed to clean up task "${taskId}": ${res.status()} ${await res.text()}`);
  }
}

interface TaskListEntry {
  id: string;
  title: string;
}

function isTaskList(value: unknown): value is TaskListEntry[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { id?: unknown }).id === "string" &&
        typeof (item as { title?: unknown }).title === "string",
    )
  );
}

/** Deletes any tasks in a project whose titles match `titles`, used as failure cleanup before taskId is known. */
export async function cleanupTasksByTitle(
  request: APIRequestContext,
  projectSlug: string,
  titles: readonly string[],
): Promise<void> {
  if (titles.length === 0) return;
  const titleSet = new Set(titles);
  const res = await request.get(`${API_BASE_URL}/api/tasks?projectId=${encodeURIComponent(projectSlug)}`);
  if (res.status() === 404) return;
  if (!res.ok()) {
    throw new Error(`Failed to list tasks for cleanup in "${projectSlug}": ${res.status()} ${await res.text()}`);
  }
  const body: unknown = await res.json();
  if (!isTaskList(body)) {
    throw new Error(`Unexpected response from /api/tasks during cleanup`);
  }
  for (const task of body) {
    if (titleSet.has(task.title)) {
      await cleanupTaskById(request, task.id);
    }
  }
}
