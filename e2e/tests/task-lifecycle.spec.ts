import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, cleanupTaskById, cleanupTasksByTitle } from "./helpers";

const PROJECT_SLUG = "read-punjabi";

test.describe("Task lifecycle end-to-end with live SSE updates", () => {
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

  test("creates, starts, answers question, approves plan, streams through review, merges to DONE, inspects logs, and deletes", async ({
    page,
  }) => {
    const monitor = attachRuntimeErrorMonitor(page);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const taskTitle = `E2E Lifecycle Task ${suffix}`;

    await page.goto(`/projects/${PROJECT_SLUG}`);
    await expect(page.getByRole("heading", { level: 1, name: "Read Punjabi" })).toBeVisible();
    await expect(page.getByTestId("kanban-column-TODO")).toBeVisible();

    // Create a new task with ASK_QUESTION so FakeExecutionPlane triggers the Planner question flow
    await page.getByRole("button", { name: "New Task" }).click();
    const newTaskDialog = page.getByRole("dialog", { name: "New Task" });
    await expect(newTaskDialog).toBeVisible();

    createdTaskTitles.push(taskTitle);
    await newTaskDialog.getByLabel("Title").fill(taskTitle);
    await newTaskDialog
      .getByLabel("Description")
      .fill("Verify full v3 pipeline transitions over SSE. ASK_QUESTION");
    await newTaskDialog.getByRole("button", { name: "Create Task" }).click();
    await expect(newTaskDialog).toBeHidden();

    // Start the task from the TODO column on the board
    const todoCard = page
      .getByTestId("kanban-column-TODO")
      .locator('[data-testid^="task-card-"]', { hasText: taskTitle });
    await expect(todoCard).toBeVisible();
    await todoCard.getByRole("button", { name: "Start", exact: true }).click();

    // Open the task detail page once it moves to Planning
    const planningCard = page
      .getByTestId("kanban-column-planning")
      .locator('[data-testid^="task-card-"]', { hasText: taskTitle });
    await expect(planningCard).toBeVisible();
    await planningCard.click();

    await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
    const taskIdMatch = page.url().match(/\/tasks\/([0-9a-f-]+)$/);
    if (taskIdMatch?.[1]) {
      createdTaskIds.push(taskIdMatch[1]);
    }
    await expect(page.getByRole("heading", { level: 1, name: taskTitle })).toBeVisible();

    // Answer the Planner's interactive question in the UI
    const answerBtn = page.getByRole("button", { name: "Answer", exact: true });
    await expect(answerBtn).toBeVisible();
    await answerBtn.click();

    const questionDialog = page.getByRole("dialog", { name: "The Planner has a Question" });
    await expect(questionDialog).toBeVisible();
    await questionDialog.getByRole("radio", { name: "Yes, add Playwright coverage" }).click();
    await questionDialog.getByRole("button", { name: "Submit answer", exact: true }).click();
    await expect(questionDialog).toBeHidden();

    // Approve the generated plan in ApprovalPanel (arrives via SSE without reload)
    const approveBtn = page.getByTestId("approval-approve-btn");
    await expect(approveBtn).toBeVisible();
    await expect(approveBtn).toContainText("Approve Plan");
    await approveBtn.click();

    // Watch live SSE progress through DEVELOPMENT -> VERIFY_COMPONENT -> AGENT_REVIEW -> HUMAN_REVIEW (no page reload)
    await expect(approveBtn).toContainText("Approve & Merge", { timeout: 25_000 });

    const timeline = page.getByRole("list", { name: "Stage timeline" });
    await expect(timeline.locator('li[data-stage-id="human-review"]')).toHaveAttribute("aria-current", "step");
    for (const visitedStageId of ["planning", "development", "verify-web", "agent-review"]) {
      await expect(timeline.locator(`li[data-stage-id="${visitedStageId}"]`)).not.toContainText("—");
    }

    // Dynamic reviewer count for read-punjabi is 2 (frontend + security), never hardcoded 4
    await expect(page.getByTestId("review-summary-counts")).toHaveText("2 of 2 · 2 PASS · 0 REJECT");
    await expect(page.getByTestId("review-card-frontend")).toBeVisible();
    await expect(page.getByTestId("review-card-security")).toBeVisible();

    // Approve & Merge -> confirm dialog -> transitions via SSE to DONE / COMPLETED
    await approveBtn.click();
    const mergeConfirm = page.getByRole("alertdialog");
    await expect(mergeConfirm).toBeVisible();
    await mergeConfirm.getByRole("button", { name: "Approve & Merge" }).click();

    await expect(page.getByRole("heading", { level: 1, name: taskTitle }).locator("..").getByText("COMPLETED", { exact: true })).toBeVisible();
    await expect(page.getByText(/in Done · Created/)).toBeVisible();
    await expect(timeline.locator('li[data-stage-id="DONE"]')).not.toContainText("—");
    await expect(timeline.locator('li[aria-current="step"]')).toHaveCount(0);

    // Verify Test Run Results, Run History, and Log Viewer render cleanly
    await expect(page.getByText("Generated verification spec:")).toBeVisible();
    await expect(page.getByText("e2e/generated-coverage.spec.ts", { exact: true })).toBeVisible();

    const openLogBtn = page.getByRole("button", { name: /^Open log of/ }).first();
    await expect(openLogBtn).toBeVisible();
    await openLogBtn.click();

    const logDialog = page.getByRole("dialog", { name: "run.log" });
    await expect(logDialog).toBeVisible();
    await expect(logDialog.locator("pre")).toContainText("[fake-worker]");
    await page.keyboard.press("Escape");
    await expect(logDialog).toBeHidden();

    // Clean up the test task so seeded DB state stays clean
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const deleteDialog = page.getByRole("dialog", { name: "Delete task" });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole("button", { name: "Delete task", exact: true }).click();

    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_SLUG}/?$`));
    await expect(page.getByText(taskTitle)).toHaveCount(0);

    monitor.assertNoErrors();
  });
});
