import { expect, test, type Locator } from "@playwright/test";
import { attachRuntimeErrorMonitor } from "./helpers";

interface ExpectedColumn {
  id: string;
  name: string;
  kind: string;
}

async function assertBoardColumns(board: Locator, expected: readonly ExpectedColumn[]): Promise<void> {
  const columns = board.locator('[data-testid^="kanban-column-"]');
  await expect(columns).toHaveCount(expected.length);

  for (let i = 0; i < expected.length; i += 1) {
    const col = columns.nth(i);
    const spec = expected[i]!;
    await expect(col).toHaveAttribute("data-stage-id", spec.id);
    await expect(col).toHaveAttribute("data-stage-kind", spec.kind);
    await expect(col.locator("h2")).toHaveText(spec.name);
  }
}

test.describe("Smoke navigation and dynamic project boards", () => {
  test("navigates projects and renders distinct dynamic Kanban columns per project pipeline", async ({ page }) => {
    const monitor = attachRuntimeErrorMonitor(page);

    await page.goto("/");

    const sidebar = page.locator("aside");
    await expect(sidebar.getByRole("link", { name: /SDLC-AI Platform/i })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: /Acme Web/i })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "New", exact: true })).toBeVisible();

    // Navigate explicitly to sdlc-ai board and confirm seeded pipeline columns
    await sidebar.getByRole("link", { name: /SDLC-AI Platform/i }).click();
    await expect(page).toHaveURL(/\/projects\/sdlc-ai\/?$/);
    await expect(page.getByRole("heading", { level: 1, name: "SDLC-AI Platform" })).toBeVisible();
    await expect(page.getByText(/example\/sdlc-ai \(main\).*5 pipeline stages/)).toBeVisible();

    await expect(sidebar.getByRole("link", { name: "Board", exact: true })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "E2E Runs", exact: true })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "Settings", exact: true })).toBeVisible();

    const main = page.locator("main");
    const projectTabs = main.getByTestId("project-nav-tabs");
    await expect(projectTabs.getByRole("link", { name: "Board", exact: true })).toBeVisible();
    await expect(projectTabs.getByRole("link", { name: "E2E Runs", exact: true })).toBeVisible();
    await expect(projectTabs.getByRole("link", { name: "Settings", exact: true })).toBeVisible();

    await projectTabs.getByRole("link", { name: "E2E Runs", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/sdlc-ai\/e2e\/?$/);
    await expect(page.getByRole("heading", { level: 1, name: "E2E Runs" })).toBeVisible();
    await projectTabs.getByRole("link", { name: "Board", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/sdlc-ai\/?$/);
    await assertBoardColumns(main, [
      { id: "TODO", name: "To Do", kind: "TODO" },
      { id: "planning", name: "Planning", kind: "PLANNING" },
      { id: "development", name: "Development", kind: "DEVELOPMENT" },
      { id: "verify-web", name: "E2E Verification", kind: "VERIFY_COMPONENT" },
      { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW" },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
      { id: "DONE", name: "Done", kind: "DONE" },
    ]);

    await expect(
      page.getByTestId("kanban-column-TODO").getByText("Add pipeline stage duration metrics to task detail"),
    ).toBeVisible();
    await expect(
      page.getByTestId("kanban-column-human-review").getByText("Harden secret redaction across internal proxy errors"),
    ).toBeVisible();

    // Model selector in header: visible, opens menu, lists OpenCode Go + Free models, switches model cleanly and restores
    const modelTrigger = page.getByTestId("model-selector-trigger");
    await expect(modelTrigger).toBeVisible();
    await expect(modelTrigger).toContainText("deepseek-v4.1-flash-free");

    await modelTrigger.click();
    const modelMenu = page.getByTestId("model-selector-menu");
    await expect(modelMenu).toBeVisible();
    await expect(modelMenu.getByText("OpenCode Go")).toBeVisible();
    await expect(modelMenu.getByText("Free Models")).toBeVisible();
    await expect(modelMenu.getByTestId("model-option-opencode-go/claude-haiku-5-5")).toBeVisible();
    await expect(modelMenu.getByTestId("model-option-opencode-go/gpt-5.6-luna")).toBeVisible();
    await expect(modelMenu.getByTestId("model-option-opencode/deepseek-v4.1-flash-free")).toBeVisible();
    await expect(modelMenu.getByTestId("model-option-opencode/beam-free")).toBeVisible();

    await modelMenu.getByTestId("model-option-opencode-go/claude-haiku-5-5").click();
    await expect(modelMenu).toBeHidden();
    await expect(modelTrigger).toContainText("Go");
    await expect(modelTrigger).toContainText("claude-haiku-5-5");

    await modelTrigger.click();
    await expect(modelMenu).toBeVisible();
    await modelMenu.getByTestId("model-option-opencode/deepseek-v4.1-flash-free").click();
    await expect(modelMenu).toBeHidden();
    await expect(modelTrigger).toContainText("Free");
    await expect(modelTrigger).toContainText("deepseek-v4.1-flash-free");

    // Switch to acme-web board and confirm columns change dynamically
    await sidebar.getByRole("link", { name: /Acme Web/i }).click();
    await expect(page).toHaveURL(/\/projects\/acme-web\/?$/);
    await expect(page.getByRole("heading", { level: 1, name: "Acme Web" })).toBeVisible();
    await expect(page.getByText(/acme\/acme-web \(main\).*5 pipeline stages/)).toBeVisible();

    await assertBoardColumns(main, [
      { id: "TODO", name: "To Do", kind: "TODO" },
      { id: "planning", name: "Planning", kind: "PLANNING" },
      { id: "development", name: "Development", kind: "DEVELOPMENT" },
      { id: "verify-web", name: "Verify SPA", kind: "VERIFY_COMPONENT" },
      { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW" },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
      { id: "DONE", name: "Done", kind: "DONE" },
    ]);

    await expect(
      page.getByTestId("kanban-column-TODO").getByText("Add keyboard shortcuts for command palette"),
    ).toBeVisible();
    await expect(
      page.getByTestId("kanban-column-DONE").getByText("Add dark mode toggle to user settings"),
    ).toBeVisible();

    monitor.assertNoErrors();
  });
});
