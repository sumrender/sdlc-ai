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
    const secretValue = "sk-e2e-secret-token-9876";

    await page.goto("/projects/new");
    await expect(page.getByRole("heading", { level: 1, name: "New Project" })).toBeVisible();
    const form = page.getByTestId("project-form");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-hydrated", "true");
    await expect(page.getByTestId("project-github-token-input")).toHaveCount(0);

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

    // Stage encrypted secret OPENAI_API_KEY
    await page.getByTestId("project-secret-name-input").fill("OPENAI_API_KEY");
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
    await expect(page.getByRole("cell", { name: "OPENAI_API_KEY" })).toBeVisible();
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

  test("guides GitHub App installation and repository selection without PAT fields when githubAppEnabled is true", async ({
    page,
  }) => {
    const monitor = attachRuntimeErrorMonitor(page);
    const installationId = "44444444-4444-4444-8444-444444444444";
    let installationsPayload: Array<{
      id: string;
      orgId: string;
      installationId: string;
      accountLogin: string;
      accountType: string;
      accountAvatarUrl: string | null;
      repositorySelection: string;
      suspendedAt: string | null;
      createdAt: string;
    }> = [];
    let capturedOrgId = "00000000-0000-0000-0000-000000000001";

    await page.route("**/api/auth/me", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        activeOrg?: { id?: string };
        githubAppEnabled?: boolean;
      };
      if (body.activeOrg?.id) {
        capturedOrgId = body.activeOrg.id;
      }
      await route.fulfill({
        response,
        json: {
          ...body,
          githubAppEnabled: true,
        },
      });
    });

    await page.route("**/api/orgs/*/github-installations", async (route) => {
      await route.fulfill({ json: installationsPayload });
    });

    await page.route(`**/api/orgs/*/github-installations/${installationId}/repos`, async (route) => {
      await route.fulfill({
        json: {
          repos: [
            {
              id: 1,
              fullName: "acme-org/fitness",
              owner: "acme-org",
              repo: "fitness",
              defaultBranch: "main",
              private: true,
            },
          ],
        },
      });
    });

    // 1. Empty-installation state
    await page.goto("/projects/new");
    const form = page.getByTestId("project-form");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-hydrated", "true");
    await expect(page.getByTestId("project-install-github-app-btn")).toBeVisible();
    await expect(page.getByTestId("project-github-token-input")).toHaveCount(0);
    await expect(page.getByTestId("project-owner-input")).toHaveCount(0);
    await expect(page.getByTestId("project-repo-input")).toHaveCount(0);
    await expect(page.getByTestId("project-submit-btn")).toBeDisabled();

    // 2. Active-installation picker state after returning from GitHub App installation
    installationsPayload = [
      {
        id: installationId,
        orgId: capturedOrgId,
        installationId: "99001122",
        accountLogin: "acme-org",
        accountType: "Organization",
        accountAvatarUrl: null,
        repositorySelection: "selected",
        suspendedAt: null,
        createdAt: "2026-12-06T00:00:00.000Z",
      },
    ];

    await page.goto("/projects/new?github_app=connected");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-hydrated", "true");
    await expect(page.getByText(/GitHub App installation connected/i)).toBeVisible();

    const installationSelect = page.getByTestId("project-github-installation-select");
    await expect(installationSelect).toHaveValue(installationId);
    await expect(installationSelect).not.toContainText("None (use PAT / manual)");
    await expect(page.getByText("Enter owner/repo & PAT manually")).toHaveCount(0);
    await expect(page.getByTestId("project-github-token-input")).toHaveCount(0);
    await expect(page.getByTestId("project-owner-input")).toHaveCount(0);
    await expect(page.getByTestId("project-repo-input")).toHaveCount(0);

    const repoSelect = page.getByTestId("project-github-repo-select");
    await expect(repoSelect).toBeEnabled();
    await repoSelect.selectOption("acme-org/fitness");

    await expect(page.getByTestId("project-slug-input")).toHaveValue("fitness");
    await expect(page.getByTestId("project-branch-input")).toHaveValue("main");
    await expect(page.getByTestId("project-test-connection-btn")).toBeEnabled();

    // 3. Submit. Everything above only shows that the picker renders what the
    // stubs returned; the behaviour that matters is what the form sends. The
    // create request is intercepted (the installation is fictional, so the
    // real API must not see it) and its body is asserted: the installation
    // and repository picked in the UI, the slug and branch the form derived
    // from them, and the pasted config.
    await page.getByTestId("project-config-editor").fill(JSON.stringify(SPA_CONFIG, null, 2));
    await expect(page.getByTestId("project-config-status")).toHaveText("Valid v3 config");

    // The stubbed rejection below is an expected network error in the console.
    monitor.assertNoErrors();

    const createRequests: unknown[] = [];
    await page.route("**/api/projects", async (route) => {
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      createRequests.push(route.request().postDataJSON());
      await route.fulfill({ status: 422, json: { error: "E2E stub: create intercepted" } });
    });

    const submitBtn = page.getByTestId("project-submit-btn");
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    // The API's error message is surfaced and the user stays on the form.
    await expect(page.getByRole("alert").filter({ hasText: "E2E stub: create intercepted" })).toBeVisible();
    await expect(page).toHaveURL(/\/projects\/new/);
    await expect(submitBtn).toBeEnabled();

    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      slug: "fitness",
      githubInstallationId: installationId,
      repository: { owner: "acme-org", repo: "fitness", defaultBranch: "main" },
      config: { version: 3, pipeline: SPA_CONFIG.pipeline.map((stage) => ({ id: stage.id, kind: stage.kind })) },
    });
    // No PAT and no secrets were entered, so none may be sent.
    expect(createRequests[0]).not.toHaveProperty("secrets");
    expect(createRequests[0]).not.toHaveProperty("githubToken");
  });
});
