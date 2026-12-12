import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { attachRuntimeErrorMonitor } from "./helpers";

const MINIMAL_V3_CONFIG = {
  version: 3,
  components: [{ id: "app", name: "App", dir: ".", paths: ["src/**"] }],
  reviewers: [
    { id: "general", name: "General Reviewer", preset: "general", checklist: ["Check tests"], appliesTo: "all" },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["general"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
  ],
};

async function devLoginViaUi(page: Page, githubLogin: string, orgSlug: string): Promise<void> {
  await page.goto("/login");
  await expect(page.getByTestId("dev-login-form")).toBeVisible();
  await page.getByTestId("dev-login-github-input").fill(githubLogin);
  await page.getByTestId("dev-login-org-input").fill(orgSlug);
  await page.getByTestId("dev-login-submit-btn").click();
  await expect(page.getByTestId("org-switcher-trigger")).toContainText(orgSlug);
}

async function createProjectViaUi(
  page: Page,
  opts: { name: string; slug: string; owner: string },
): Promise<void> {
  await page.goto("/projects/new");
  const form = page.getByTestId("project-form");
  await expect(form).toBeVisible();
  await expect(form).toHaveAttribute("data-hydrated", "true");

  await page.getByTestId("project-config-editor").fill(JSON.stringify(MINIMAL_V3_CONFIG, null, 2));
  await expect(page.getByTestId("project-config-status")).toHaveText("Valid v3 config");

  await page.getByTestId("project-name-input").fill(opts.name);
  await page.getByTestId("project-owner-input").fill(opts.owner);
  await page.getByTestId("project-repo-input").fill(opts.slug);
  await page.getByTestId("project-slug-input").fill(opts.slug);

  await page.getByTestId("project-submit-btn").click();
  await expect(page).toHaveURL(new RegExp(`/projects/${opts.slug}/?$`));
  await expect(page.getByRole("heading", { level: 1, name: opts.name })).toBeVisible();
}

/**
 * Deletes an organization this test created. Every step is checked: a cleanup
 * that silently fails leaves the organization (and its projects) behind and
 * makes later runs fail for reasons that have nothing to do with the code
 * under test.
 */
async function deleteCreatedOrg(
  apiCtx: APIRequestContext,
  origin: string,
  githubLogin: string,
  orgSlug: string,
): Promise<void> {
  const loginRes = await apiCtx.post("/api/auth/dev-login", {
    headers: { Origin: origin },
    data: { githubLogin, orgSlug },
  });
  if (!loginRes.ok()) {
    throw new Error(`Cleanup: dev-login as ${githubLogin}/${orgSlug} failed: ${loginRes.status()} ${await loginRes.text()}`);
  }
  const authMe = (await loginRes.json()) as { activeOrg: { id: string; slug: string } };
  if (authMe.activeOrg.slug !== orgSlug) {
    // Never delete an organization other than the one this test created.
    throw new Error(`Cleanup: expected active org "${orgSlug}" but the session is in "${authMe.activeOrg.slug}"`);
  }
  const deleteRes = await apiCtx.delete(`/api/orgs/${encodeURIComponent(authMe.activeOrg.id)}`, {
    headers: { Origin: origin },
  });
  if (!deleteRes.ok() && deleteRes.status() !== 404) {
    throw new Error(`Cleanup: deleting org "${orgSlug}" failed: ${deleteRes.status()} ${await deleteRes.text()}`);
  }
  const logoutRes = await apiCtx.post("/api/auth/logout", { headers: { Origin: origin } });
  if (!logoutRes.ok()) {
    throw new Error(`Cleanup: logout after deleting "${orgSlug}" failed: ${logoutRes.status()}`);
  }
}

test.describe("Multi-tenancy isolation across organizations", () => {
  const createdOrgs: Array<{ githubLogin: string; orgSlug: string }> = [];

  test.afterEach(async ({ playwright, baseURL }) => {
    if (createdOrgs.length === 0) return;
    const origin = new URL(baseURL ?? "http://127.0.0.1:3100").origin;
    const apiCtx = await playwright.request.newContext({ baseURL: origin });
    // Attempt every cleanup even if one fails, then report all failures.
    const failures: string[] = [];
    try {
      while (createdOrgs.length > 0) {
        const entry = createdOrgs.pop()!;
        try {
          await deleteCreatedOrg(apiCtx, origin, entry.githubLogin, entry.orgSlug);
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
        }
      }
    } finally {
      await apiCtx.dispose();
    }
    expect(failures, `Organization cleanup failed:\n${failures.join("\n")}`).toEqual([]);
  });

  test("isolates projects with identical slugs, tasks, and org secrets between Org A and Org B", async ({
    page,
  }) => {
    const monitor = attachRuntimeErrorMonitor(page);
    // Organization slugs are unique per run, so a previous run that crashed
    // before its cleanup can never collide with this one (fixed slugs needed a
    // best-effort pre-delete whose failures were swallowed).
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const sharedSlug = "shared-slug-app";
    const orgAlphaSlug = `org-alpha-${runId}`;
    const orgBetaSlug = `org-beta-${runId}`;
    const userAlpha = "alice-alpha";
    const userBeta = "bob-beta";

    // 1. Sign in to Org A (org-alpha) via dev-login UI
    createdOrgs.push({ githubLogin: userAlpha, orgSlug: orgAlphaSlug });
    await devLoginViaUi(page, userAlpha, orgAlphaSlug);

    // Add an org secret in Org A
    await page.goto("/settings/org");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.getByTestId("org-secret-name-input").fill("ALPHA_ONLY_SECRET");
    await page.getByTestId("org-secret-value-input").fill("sk-alpha-super-secret-9876");
    await page.getByTestId("org-secret-save-btn").click();
    await expect(page.getByTestId("org-secrets-table")).toContainText("ALPHA_ONLY_SECRET");
    await expect(page.getByTestId("org-secrets-table")).toContainText("••••9876");

    // Create project `shared-slug-app` in Org A
    await createProjectViaUi(page, { name: "Alpha Shared App", slug: sharedSlug, owner: "alpha-owner" });

    // Create a task inside Org A's project
    await page.getByRole("button", { name: "New Task" }).click();
    const newTaskDialog = page.getByRole("dialog", { name: "New Task" });
    await expect(newTaskDialog).toBeVisible();
    await newTaskDialog.getByLabel("Title").fill("Alpha isolated task");
    await newTaskDialog.getByRole("button", { name: "Create Task" }).click();
    await expect(newTaskDialog).toBeHidden();
    await expect(page.getByTestId("kanban-column-TODO").getByText("Alpha isolated task")).toBeVisible();

    // Capture Org A ID and project ID via authenticated API calls
    const authAlphaRes = await page.request.get("/api/auth/me");
    expect(authAlphaRes.ok()).toBe(true);
    const authAlpha = (await authAlphaRes.json()) as { activeOrg: { id: string; slug: string } };
    expect(authAlpha.activeOrg.slug).toBe(orgAlphaSlug);

    const alphaProjectsRes = await page.request.get("/api/projects");
    expect(alphaProjectsRes.ok()).toBe(true);
    const alphaProjects = (await alphaProjectsRes.json()) as Array<{ id: string; slug: string; name: string }>;
    expect(alphaProjects.map((p) => p.slug)).toEqual([sharedSlug]);
    const alphaProjectId = alphaProjects[0]!.id;

    // 2. Sign in to Org B (org-beta) as a distinct user via dev-login UI
    createdOrgs.push({ githubLogin: userBeta, orgSlug: orgBetaSlug });
    await devLoginViaUi(page, userBeta, orgBetaSlug);

    // Org A's project, tasks, and org secret must be completely invisible in Org B
    await expect(page.getByRole("heading", { level: 1, name: "No active projects" })).toBeVisible();
    await expect(page.locator("aside")).not.toContainText("Alpha Shared App");

    const authBetaRes = await page.request.get("/api/auth/me");
    expect(authBetaRes.ok()).toBe(true);
    const authBeta = (await authBetaRes.json()) as { activeOrg: { id: string; slug: string } };
    expect(authBeta.activeOrg.slug).toBe(orgBetaSlug);

    const betaProjectsBefore = await page.request.get("/api/projects");
    expect(betaProjectsBefore.ok()).toBe(true);
    expect(await betaProjectsBefore.json()).toEqual([]);

    const betaTasksBefore = await page.request.get("/api/tasks");
    expect(betaTasksBefore.ok()).toBe(true);
    expect(await betaTasksBefore.json()).toEqual([]);

    const betaSecretsRes = await page.request.get(`/api/orgs/${encodeURIComponent(authBeta.activeOrg.id)}/secrets`);
    expect(betaSecretsRes.ok()).toBe(true);
    const betaSecrets = (await betaSecretsRes.json()) as { secrets: Array<{ name: string }> };
    expect(betaSecrets.secrets).toEqual([]);

    // Cross-org direct API access from Org B into Org A's resources must be rejected
    const crossOrgSecretsRes = await page.request.get(
      `/api/orgs/${encodeURIComponent(authAlpha.activeOrg.id)}/secrets`,
    );
    expect(crossOrgSecretsRes.status()).toBe(403);

    const crossOrgProjectRes = await page.request.get(`/api/projects/${encodeURIComponent(alphaProjectId)}`);
    expect(crossOrgProjectRes.status()).toBe(404);

    // Org B settings page must not show Org A's secret
    await page.goto("/settings/org");
    await expect(page.getByText("No organization secrets stored yet.")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("ALPHA_ONLY_SECRET");

    // 3. Create a project with the EXACT same slug (`shared-slug-app`) in Org B
    await createProjectViaUi(page, { name: "Beta Shared App", slug: sharedSlug, owner: "beta-owner" });
    await expect(page.getByTestId("kanban-column-TODO")).not.toContainText("Alpha isolated task");

    const betaProjectsAfter = await page.request.get("/api/projects");
    expect(betaProjectsAfter.ok()).toBe(true);
    const betaProjectsList = (await betaProjectsAfter.json()) as Array<{ id: string; slug: string; name: string }>;
    expect(betaProjectsList).toHaveLength(1);
    expect(betaProjectsList[0]!.slug).toBe(sharedSlug);
    expect(betaProjectsList[0]!.name).toBe("Beta Shared App");
    expect(betaProjectsList[0]!.id).not.toBe(alphaProjectId);

    // 4. Switch back to Org A and verify Alpha's project, task, and secret remain isolated
    await devLoginViaUi(page, userAlpha, orgAlphaSlug);
    await expect(page.getByRole("heading", { level: 1, name: "Alpha Shared App" })).toBeVisible();
    await expect(page.getByTestId("kanban-column-TODO").getByText("Alpha isolated task")).toBeVisible();
    await expect(page.locator("aside")).not.toContainText("Beta Shared App");

    monitor.assertNoErrors();
  });
});
