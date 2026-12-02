import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, cleanupProjectBySlug } from "./helpers";

test.describe("Project onboarding, config validation, secrets, and deletion", () => {
  const createdSlugs: string[] = [];

  test.afterEach(async ({ request }) => {
    while (createdSlugs.length > 0) {
      const slug = createdSlugs.pop()!;
      await cleanupProjectBySlug(request, slug);
    }
  });

  test("creates a project from preset with secret, inspects settings, deletes it, and re-creates same slug cleanly", async ({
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

    // Select starter preset and verify pipeline preview renders
    await page.getByTestId("project-preset-select").selectOption("node-monorepo");
    await expect(page.getByTestId("project-preset-select")).toHaveValue("node-monorepo");
    const preview = page.getByTestId("project-config-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Pipeline (5 stages)");
    await expect(preview).toContainText("E2E Verification");
    await expect(preview).toContainText("Components (3)");
    await expect(page.getByTestId("project-config-status")).toHaveText("Valid v3 config");

    // Edit config with invalid JSON -> inline error + disabled submit
    const editor = page.getByTestId("project-config-editor");
    await editor.fill("{ invalid json");
    await expect(page.getByTestId("project-config-status")).toHaveText("Invalid config");
    await expect(page.getByTestId("project-config-errors")).toBeVisible();
    await expect(page.getByTestId("project-config-errors")).toContainText("JSON syntax error");
    await expect(page.getByTestId("project-submit-btn")).toBeDisabled();

    // Edit config with valid JSON but invalid schema -> schema issues shown + disabled submit
    await editor.fill(JSON.stringify({ version: 3, components: [], pipeline: [] }, null, 2));
    await expect(page.getByTestId("project-config-errors")).toBeVisible();
    await expect(page.getByTestId("project-submit-btn")).toBeDisabled();

    // Restore valid preset JSON
    await page.getByTestId("project-preset-select").selectOption("node-monorepo");
    await expect(page.getByTestId("project-config-status")).toHaveText("Valid v3 config");
    await expect(page.getByTestId("project-config-errors")).toBeHidden();
    await expect(preview).toContainText("Pipeline (5 stages)");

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
    const componentsSection = page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: "Components", exact: true }) });
    await expect(componentsSection.getByText("3 configured")).toBeVisible();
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
    await page.getByTestId("project-preset-select").selectOption("static-spa");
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
