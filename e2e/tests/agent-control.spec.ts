import { expect, test } from "@playwright/test";
import { API_BASE_URL, attachRuntimeErrorMonitor, cleanupTaskById, cleanupTasksByTitle } from "./helpers";

const PROJECT_SLUG = "acme-web";

test.describe("Agent logs, pause/resume/steer, and token/cost tracking", () => {
  const createdTaskIds: string[] = [];
  const createdTaskTitles: string[] = [];

  test.afterEach(async ({ request }) => {
    while (createdTaskIds.length > 0) {
      const taskId = createdTaskIds.pop()!;
      await cleanupTaskById(request, taskId);
    }
    if (createdTaskTitles.length > 0) {
      const titles = createdTaskTitles.splice(0, createdTaskTitles.length);
      await cleanupTasksByTitle(request, PROJECT_SLUG, titles);
    }
  });

  test("renders formatted logs, live token/cost usage, Pause -> Steer -> Resume, and 1-click Pause & Steer", async ({
    page,
    request,
  }) => {
    const monitor = attachRuntimeErrorMonitor(page);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const taskTitle = `E2E Control Task ${suffix}`;
    createdTaskTitles.push(taskTitle);

    // Pre-warm the app routes before starting the timed FAKE_PAUSEABLE run
    await page.goto(`/projects/${PROJECT_SLUG}`);
    await expect(page.getByRole("heading", { level: 1, name: "Acme Web" })).toBeVisible();

    const createRes = await request.post(`${API_BASE_URL}/api/tasks`, {
      data: {
        projectId: PROJECT_SLUG,
        title: taskTitle,
        description: "Verify meaningful logs, usage tracking, pause, resume, and steer. FAKE_PAUSEABLE",
      },
    });
    expect(createRes.status()).toBe(201);
    const created = (await createRes.json()) as { id: string };
    createdTaskIds.push(created.id);

    // The Task must not be started before this page is subscribed to its event
    // stream, or the first live lines are missed. The API registers the
    // subscriber before it sends the SSE response headers, so the 200 on the
    // task-scoped /events request is the exact "subscribed" signal (no sleep).
    // The listener is armed before navigating so the response cannot be missed.
    const taskStreamSubscribed = page.waitForResponse((res) => {
      const url = new URL(res.url());
      return (
        url.pathname.endsWith("/events") && url.searchParams.get("taskId") === created.id && res.status() === 200
      );
    });

    await page.goto(`/tasks/${created.id}`);
    await expect(page.getByRole("heading", { level: 1, name: taskTitle })).toBeVisible();
    await expect(page.getByRole("log", { name: "Agent activity" })).toBeVisible();
    await taskStreamSubscribed;

    const startRes = await request.post(`${API_BASE_URL}/api/tasks/${created.id}/start`);
    expect(startRes.ok()).toBe(true);

    // Verify formatted meaningful logs and category filter pills appear live
    const logPane = page.getByRole("log", { name: "Agent activity" });
    await expect(logPane).toContainText("Read src/index.ts (lines 1-42)");

    const activityFilterGroup = page.getByRole("group", { name: "Filter activity" });
    await activityFilterGroup.getByRole("button", { name: "Tools", exact: true }).click();
    await expect(logPane).toContainText("Read src/index.ts");
    await activityFilterGroup.getByRole("button", { name: "All", exact: true }).click();

    // Verify live token/cost usage readout updates via SSE
    await expect(page.getByTestId("agent-activity-usage")).toBeVisible();
    await expect(page.getByTestId("task-usage-summary")).toBeVisible();

    // Pause while PLANNING is RUNNING
    const pauseBtn = page.getByRole("button", { name: "Pause", exact: true });
    await expect(pauseBtn).toBeVisible();
    await pauseBtn.click();

    await expect(page.getByTestId("agent-paused-banner")).toBeVisible();
    await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    const steerBtn = page.getByRole("button", { name: "Send Steer & Resume", exact: true });
    await expect(steerBtn).toBeVisible();

    // Steer while PAUSED -> resumes and completes PLANNING into approval
    await page.getByLabel("Steering guidance").fill("Focus on edge-case coverage");
    await steerBtn.click();

    const approveBtn = page.getByTestId("approval-approve-btn");
    await expect(approveBtn).toBeVisible({ timeout: 20_000 });
    await expect(approveBtn).toContainText("Approve Plan");
    await approveBtn.click();

    // Now in DEVELOPMENT (FAKE_PAUSEABLE): test Pause -> Resume, then 1-click Pause & Steer
    await expect(pauseBtn).toBeVisible({ timeout: 15_000 });
    await pauseBtn.click();
    await expect(page.getByTestId("agent-paused-banner")).toBeVisible();

    const resumeBtn = page.getByRole("button", { name: "Resume", exact: true });
    await resumeBtn.click();
    await expect(page.getByTestId("agent-paused-banner")).toBeHidden();

    // 1-click Pause & Steer while RUNNING
    await page.getByRole("radio", { name: "Pause & Steer" }).click();
    const pauseAndSteerBtn = page.getByRole("button", { name: "Pause & Steer", exact: true });
    await expect(pauseAndSteerBtn).toBeVisible();
    await page.getByLabel("Steering guidance").fill("Run full verification checks");
    await pauseAndSteerBtn.click();

    // Wait for task to progress through DEVELOPMENT -> VERIFY -> AGENT_REVIEW -> HUMAN_REVIEW
    await expect(approveBtn).toContainText("Approve & Merge", { timeout: 25_000 });

    // Verify RunHistory shows per-run token/cost breakdown and EventTimeline recorded pause/resume/steer
    await expect(page.locator('[data-testid^="run-usage-"]').first()).toBeVisible();
    await expect(page.getByText("Agent Run paused").first()).toBeVisible();
    await expect(page.getByText("Agent Run resumed").first()).toBeVisible();
    await expect(page.getByText("Agent Run steered").first()).toBeVisible();

    // Open LogViewer and verify formatted lines + filter inside dialog
    const openLogBtn = page.getByRole("button", { name: /^Open log of/ }).first();
    await openLogBtn.click();
    const logDialog = page.getByRole("dialog", { name: "run.log" });
    await expect(logDialog).toBeVisible();
    await expect(logDialog.locator("pre")).toContainText("Read src/index.ts");
    await logDialog.getByRole("group", { name: "Filter log lines" }).getByRole("button", { name: "Tools", exact: true }).click();
    await expect(logDialog.locator("pre")).toContainText("Read src/index.ts");
    await page.keyboard.press("Escape");
    await expect(logDialog).toBeHidden();

    monitor.assertNoErrors();
  });
});
