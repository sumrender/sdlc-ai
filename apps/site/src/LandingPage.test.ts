import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CLIENT_PANELS, CLIENT_TABS } from "./components/try-mcp/client-panels";
import { SITE_NAV_ITEMS } from "./data/site-content";
import { LandingPage, type LandingPageProps } from "./LandingPage";
import { buildSiteSnippets } from "./lib/site-snippets";

const render = (props: LandingPageProps = {}) => renderToStaticMarkup(createElement(LandingPage, props));

test("every in-page link, including the nav, points at a section that exists", () => {
  const html = render();
  const targets = new Set([...html.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]));
  for (const item of SITE_NAV_ITEMS) assert.ok(targets.has(item.href.slice(1)), `${item.label} is not linked`);
  for (const id of targets) assert.ok(html.includes(` id="${id}"`), `#${id} has no target`);
});

test("each tablist has one focusable selected tab whose panel is rendered", () => {
  const html = render();
  assert.equal(html.match(/role="tablist"/g)?.length, 2);
  const selected = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => tag.includes('aria-selected="true"'));
  assert.equal(selected.length, 2);
  for (const tag of selected) {
    assert.match(tag, /tabindex="0"/i);
    const panelId = /aria-controls="([^"]+)"/.exec(tag)?.[1];
    assert.ok(panelId && html.includes(`id="${panelId}" role="tabpanel"`), `${panelId} is not rendered`);
  }
});

test("every MCP client tab has a panel wired to it by id", () => {
  const mcpUrl = "https://self-hosted.example.com/mcp";
  for (const { id } of CLIENT_TABS) {
    const html = renderToStaticMarkup(
      createElement(CLIENT_PANELS[id], { mcpUrl, snippets: buildSiteSnippets(mcpUrl) }),
    );
    assert.ok(html.includes(`id="try-mcp-panel-${id}" role="tabpanel" aria-labelledby="try-mcp-tab-${id}"`));
    assert.ok(html.includes(mcpUrl), `${id} panel should show the MCP URL`);
  }
});

test("sign-in is a link when GitHub OAuth is configured and an explained disabled button when not", () => {
  const enabled = render({ signInUrl: "https://app.example.com/api/auth/github" });
  assert.match(enabled, /href="https:\/\/app\.example\.com\/api\/auth\/github"[^>]*data-testid="github-oauth-login-btn"/);

  const disabled = render({ githubOAuthEnabled: false });
  assert.doesNotMatch(disabled, /data-testid="github-oauth-login-btn"/);
  assert.match(disabled, /<button[^>]*disabled=""[^>]*aria-describedby="github-oauth-disabled-note"/);
  assert.match(disabled, /id="github-oauth-disabled-note"/);
});

test("the dashboard link never leaves the site, and the banner needs a signed-in session", () => {
  const user = { githubLogin: "octocat", activeOrgName: "Acme" };
  const signedIn = render({ isAuthenticated: true, authenticatedUser: user, dashboardUrl: "https://evil.example/phish" });
  assert.match(signedIn, /@octocat/);
  assert.doesNotMatch(signedIn, /evil\.example/);

  assert.doesNotMatch(render({ isAuthenticated: false, authenticatedUser: user }), /@octocat/);
});
