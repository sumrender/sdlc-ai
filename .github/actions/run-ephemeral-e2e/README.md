# `run-ephemeral-e2e` GitHub Action

Spin up a standalone, isolated multi-service + sidecar E2E environment via SDLC-AI, run Playwright or custom `ProjectConfigV3` verify suites, capture configurable videos/traces/HTML reports, post optional PR summaries, and tear down cleanly.

## Usage

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/run-ephemeral-e2e
        with:
          control-plane-url: ${{ vars.SDLC_CONTROL_PLANE_URL }}
          api-token: ${{ secrets.SDLC_API_TOKEN }}
          project: my-app
          capture-video: retain-on-failure
          capture-trace: retain-on-failure
          capture-html-report: "true"
          post-pr-comment: "true"
```
