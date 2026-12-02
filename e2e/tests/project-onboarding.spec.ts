import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, cleanupProjectBySlug } from "./helpers";

const MONOREPO_CONFIG = {
  version: 3,
  components: [
    { id: "shared", name: "Shared Package", dir: "packages/shared", paths: ["packages/shared/**"] },
    { id: "api", name: "API Control Plane", dir: "apps/api", paths: ["apps/api/**"], dependsOn: ["shared"] },
    {
      id: "web",
      name: "Web Dashboard",
      dir: "apps/web",
      paths: ["apps/web/**"],
      dependsOn: ["shared", "api"],
      verify: {
        runner: "playwright",
        processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:4173" }],
        tests: [{ name: "e2e", command: "pnpm test:e2e" }],
      },
    },
  ],
  reviewers: [
    { id: "frontend", name: "Frontend Reviewer", preset: "frontend", checklist: ["Check UI"], appliesTo: ["web"] },
    { id: "backend", name: "Backend Reviewer", preset: "backend", checklist: ["Check API"], appliesTo: ["api", "shared"] },
    { id: "security", name: "Security Reviewer", preset: "security", checklist: ["Check auth"], appliesTo: "all" },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "verify-web", name: "E2E Verification", kind: "VERIFY_COMPONENT", componentId: "web" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "backend", "security"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
  ],
};

const SPA_CONFIG = {
  version: 3,
  components: [
    {
      id: "web",
      name: "Web App",
      dir: ".",
      paths: ["src/**"],
      verify: {
        runner: "playwright",
        processes: [{ name: "web", command: "npm run preview", readyUrl: "http://127.0.0.1:4173" }],
        tests: [{ name: "e2e", command: "npx playwright test" }],
      },
    },
  ],
  reviewers: [{ id: "frontend", name: "Frontend Reviewer", preset: "frontend", checklist: ["Check UI"], appliesTo: ["web"] }],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "verify-web", name: "Verify SPA", kind: "VERIFY_COMPONENT", componentId: "web" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
  ],
};

test.describe("Project onboarding, config validation, secrets, and deletion", () => {
  const createdSlugs: string[] = [];

  test.afterEach(async ({ request }) => {
    while (createdSlugs.length > 0) {
      const slug = createdSlugs.pop()!;
      await cleanupProjectBySlug(request, slug);
    }
  });

  test("creates a project from pasted generic config with secret, inspects settings, deletes it, and re-creates same slug cleanly", async ({
    page,
  }) => {
    const monitor = attachRuntimeErrorMonitor(page);
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const slug = `e2e-proj-${suffix}`;
    const name = `E2E Project ${suffix}`;
    const recreatedName = `E2E Recreated ${suffix}`;
    const secretValue = "ghp_e2e_secret_token_9876";

    await page.goto("/projects/new");
    await expect(page.getByRole("heading", { level: 1, name: "New Project" })).toBeVisible();
    const form = page.getByTestId("project-form");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-hydrated", "true");

    // Starts empty with coding-agent prompt helper and Config required status
    const editor = page.getByTestId("project-config-editor");
    await expect(editor).toHaveValue("");
    await expect(page.getByTestId("project-config-status")).toHaveText("Config required");
    await expect(page.getByTestId("copy-config-agent-prompt-btn")).toBeVisible();
    await expect(page.getByTestId("project-submit-btn")).toBeDisabled();

    // Edit config with invalid JSON -> inline error + disabled submit
    await editor.fill("{ invalid json");
    await expect(page.getByTestId("project-config-status")).toHaveText("Invalid config");
    await expect(page.getByTestId("project-config-errors")).toBeVisible();
    await expect(page.getByTestId("project-config-errors")).toContainText("JSON syntax error");
    await expect(page.getByTestId("project-submit-btn")).toBeDisabled();

    // Edit config with valid JSON but invalid schema -> schema issues shown + disabled submit
    await editor.fill(JSON.stringify({ version: 3, components: [], pipeline: [] }, null, 2));
    await expect(page.getByTestId("project-config-errors")).toBeVisible();
    await expect(page.getByTestId("project-submit-btn")).toBeDisabled();

    // Paste valid generic monorepo JSON and verify pipeline preview renders
    await editor.fill(JSON.stringify(MONOREPO_CONFIG, null, 2));
    await expect(page.getByTestId("project-config-status")).toHaveText("Valid v3 config");
    await expect(page.getByTestId("project-config-errors")).toBeHidden();
    const preview = page.getByTestId("project-config-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Pipeline (5 stages)");
    await expect(preview).toContainText("E2E Verification");
    await expect(preview).toContainText("Components (3)");

    // Fill identity & repo fields
    await page.getByTestId("project-name-input").fill(name);
    await page.getByTestId("project-owner-input").fill("e2e-owner");
    await page.getByTestId("project-repo-input").fill(slug);
    await page.getByTestId("project-slug-input").fill(slug);

    // Stage encrypted secret GITHUB_TOKEN
    await page.getByTestId("project-secret-name-input").fill("GITHUB_TOKEN");
    await page.getByTestId("project-secret-value-input").fill(secretValue);
    await page.getByTestId("project-secret-save-btn").click();
    await expect(page.getByTestId("project-form").getByText("••••9876")).toBeVisible();

    // Submit and verify redirect to the new project's board
    createdSlugs.push(slug);
    const submitBtn = page.getByTestId("project-submit-btn");
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    await expect(page).toHaveURL(new RegExp(`/projects/${slug}/?$`));
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(page.getByTestId("kanban-column-verify-web").locator("h2")).toHaveText("E2E Verification");

    // Navigate to project Settings and verify masked secret hint & pipeline config
    await page.locator("main").getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${slug}/settings/?$`));
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();

    await expect(page.getByText("5 stages")).toBeVisible();
    await expect(
      page
        .locator("section", { has: page.getByRole("heading", { level: 2, name: "Components" }) })
        .getByText("3 configured"),
    ).toBeVisible();
    await expect(
      page
        .locator("section", { has: page.getByRole("heading", { level: 2, name: "Reviewers" }) })
        .getByText("3 configured"),
    ).toBeVisible();
    await expect(page.getByRole("cell", { name: "GITHUB_TOKEN" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "••••9876" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(secretValue);

    // Delete the test project cleanly via Delete dialog without triggering any 404 refetch
    await page.getByRole("button", { name: "Delete Permanently" }).click();
    const deleteDialog = page.getByRole("dialog", { name: "Delete project permanently" });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByLabel("Project slug").fill(slug);
    await deleteDialog.getByRole("button", { name: "Delete project permanently" }).click();

    await expect(page).not.toHaveURL(new RegExp(`/projects/${slug}`));
    await expect(page.locator("aside").getByRole("link", { name })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);

    // Re-create a project with the exact same slug and confirm no stale cache remains
    await page.locator("aside").getByRole("link", { name: "New", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/new\/?$/);
    await expect(form).toHaveAttribute("data-hydrated", "true");
    await page.getByTestId("project-config-editor").fill(JSON.stringify(SPA_CONFIG, null, 2));
    await page.getByTestId("project-name-input").fill(recreatedName);
    await page.getByTestId("project-owner-input").fill("e2e-owner");
    await page.getByTestId("project-repo-input").fill(slug);
    await page.getByTestId("project-slug-input").fill(slug);
    await page.getByTestId("project-submit-btn").click();

    await expect(page).toHaveURL(new RegExp(`/projects/${slug}/?$`));
    await expect(page.getByRole("heading", { level: 1, name: recreatedName })).toBeVisible();
    await expect(page.getByTestId("kanban-column-verify-web").locator("h2")).toHaveText("Verify SPA");

    // Delete the re-created project via UI as well
    await page.locator("main").getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${slug}/settings/?$`));
    await page.getByRole("button", { name: "Delete Permanently" }).click();
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByLabel("Project slug").fill(slug);
    await deleteDialog.getByRole("button", { name: "Delete project permanently" }).click();

    await expect(page).not.toHaveURL(new RegExp(`/projects/${slug}`));
    await expect(page.locator("aside").getByRole("link", { name: recreatedName })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);

    monitor.assertNoErrors();
  });
});
