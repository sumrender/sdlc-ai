import fs from "node:fs";

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"]);

function envStr(name) {
  return (process.env[name] ?? "").trim();
}

function parseBool(raw) {
  const clean = raw.trim().toLowerCase();
  if (clean === "true" || clean === "1" || clean === "yes") return true;
  if (clean === "false" || clean === "0" || clean === "no") return false;
  return undefined;
}

function parseList(raw) {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function setOutput(name, value) {
  const outFile = envStr("GITHUB_OUTPUT");
  if (!outFile) return;
  const str = value == null ? "" : String(value);
  fs.appendFileSync(outFile, `${name}<<__SDLC_EOF__\n${str}\n__SDLC_EOF__\n`, "utf8");
}

function appendSummary(markdown) {
  const summaryFile = envStr("GITHUB_STEP_SUMMARY");
  if (!summaryFile) return;
  fs.appendFileSync(summaryFile, `${markdown}\n`, "utf8");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiJson(url, token, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const msg = parsed?.error ?? (text || `HTTP ${res.status}`);
    throw new Error(`API ${init.method ?? "GET"} ${url} failed (${res.status}): ${msg}`);
  }
  return parsed;
}

async function main() {
  const baseUrl = envStr("INPUT_CONTROL_PLANE_URL").replace(/\/+$/, "");
  const token = envStr("INPUT_API_TOKEN");
  const project = envStr("INPUT_PROJECT");

  if (!baseUrl) throw new Error("control-plane-url is required");
  if (!token) throw new Error("api-token is required");
  if (!project) throw new Error("project is required");

  const ref = envStr("INPUT_REF");
  const commitSha = envStr("INPUT_COMMIT_SHA");
  const prRaw = envStr("INPUT_PULL_REQUEST_NUMBER");
  const pullRequestNumber = prRaw && /^\d+$/.test(prRaw) ? Number.parseInt(prRaw, 10) : undefined;
  const componentId = envStr("INPUT_COMPONENT_ID") || undefined;
  const componentIds = parseList(envStr("INPUT_COMPONENT_IDS"));
  const grep = envStr("INPUT_GREP") || undefined;
  const specPaths = parseList(envStr("INPUT_SPEC_PATHS"));
  const video = envStr("INPUT_CAPTURE_VIDEO") || undefined;
  const trace = envStr("INPUT_CAPTURE_TRACE") || undefined;
  const htmlReport = parseBool(envStr("INPUT_CAPTURE_HTML_REPORT"));
  const postPrComment = parseBool(envStr("INPUT_POST_PR_COMMENT")) ?? false;
  const timeoutSecRaw = Number.parseInt(envStr("INPUT_TIMEOUT_SEC") || "1800", 10);
  const timeoutSec = Number.isFinite(timeoutSecRaw) ? Math.min(Math.max(timeoutSecRaw, 60), 7200) : 1800;
  const pollIntervalMs =
    Math.max(1, Number.parseInt(envStr("INPUT_POLL_INTERVAL_SEC") || "5", 10) || 5) * 1000;

  const capture =
    video !== undefined || trace !== undefined || htmlReport !== undefined
      ? {
          ...(video ? { video } : {}),
          ...(trace ? { trace } : {}),
          ...(htmlReport !== undefined ? { htmlReport } : {}),
        }
      : undefined;

  const body = {
    ...(ref ? { ref } : {}),
    ...(commitSha && /^[0-9a-f]{40}$/i.test(commitSha) ? { commitSha } : {}),
    ...(pullRequestNumber ? { pullRequestNumber } : {}),
    ...(componentId ? { componentId } : {}),
    ...(componentIds.length > 0 ? { componentIds } : {}),
    ...(grep ? { grep } : {}),
    ...(specPaths.length > 0 ? { specPaths } : {}),
    ...(capture ? { capture } : {}),
    postPrComment,
    timeoutSec,
  };

  console.log(`Triggering standalone ephemeral E2E on ${baseUrl} for project "${project}"...`);
  let run = await apiJson(`${baseUrl}/api/projects/${encodeURIComponent(project)}/e2e-runs`, token, {
    method: "POST",
    headers: { "X-SDLC-Trigger-Source": "github_actions" },
    body: JSON.stringify(body),
  });

  const runId = run.id;
  console.log(`Started E2E run ${runId} (${run.uiUrl ?? ""})`);

  let shuttingDown = false;
  const cancelOnSignal = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${sig}; cancelling remote E2E run ${runId}...`);
    await apiJson(`${baseUrl}/api/e2e-runs/${encodeURIComponent(runId)}/cancel`, token, {
      method: "POST",
    }).catch((err) => {
      console.warn(`Failed to cancel remote run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    });
    process.exit(1);
  };
  process.on("SIGINT", () => void cancelOnSignal("SIGINT"));
  process.on("SIGTERM", () => void cancelOnSignal("SIGTERM"));

  let lastPrintedSeq = -1;
  while (!TERMINAL_STATUSES.has(run.status)) {
    await sleep(pollIntervalMs);
    const logsResp = await apiJson(
      `${baseUrl}/api/e2e-runs/${encodeURIComponent(runId)}/logs?lines=500`,
      token,
    ).catch(() => null);
    if (logsResp && Array.isArray(logsResp.lines)) {
      for (const entry of logsResp.lines) {
        if (typeof entry.seq === "number" && entry.seq > lastPrintedSeq) {
          lastPrintedSeq = entry.seq;
          console.log(`[${entry.stream}] ${entry.line}`);
        }
      }
    }
    run = await apiJson(`${baseUrl}/api/e2e-runs/${encodeURIComponent(runId)}`, token);
  }

  // Final log flush
  const finalLogs = await apiJson(
    `${baseUrl}/api/e2e-runs/${encodeURIComponent(runId)}/logs?lines=500`,
    token,
  ).catch(() => null);
  if (finalLogs && Array.isArray(finalLogs.lines)) {
    for (const entry of finalLogs.lines) {
      if (typeof entry.seq === "number" && entry.seq > lastPrintedSeq) {
        lastPrintedSeq = entry.seq;
        console.log(`[${entry.stream}] ${entry.line}`);
      }
    }
  }

  setOutput("run-id", run.id);
  setOutput("status", run.status);
  setOutput("passed", run.passed ?? "");
  setOutput("failed", run.failed ?? "");
  setOutput("skipped", run.skipped ?? "");
  setOutput("duration-ms", run.durationMs ?? "");
  setOutput("report-url", run.reportUrl ?? "");
  setOutput("ui-url", run.uiUrl ?? "");

  const summaryLines = [
    `## SDLC-AI Ephemeral E2E — **${run.status}**`,
    "",
    `- **Run ID:** \`${run.id}\``,
    `- **Ref:** \`${run.ref}\`${run.commitSha ? ` (\`${run.commitSha.slice(0, 8)}\`)` : ""}`,
    `- **Components:** ${(run.componentIds ?? []).map((c) => `\`${c}\``).join(", ")}`,
    `- **Counts:** ${run.passed ?? 0} passed · ${run.failed ?? 0} failed · ${run.skipped ?? 0} skipped`,
  ];
  if (run.uiUrl) summaryLines.push(`- **UI:** ${run.uiUrl}`);
  if (run.reportUrl) summaryLines.push(`- **HTML Report:** ${run.reportUrl}`);
  for (const art of (run.artifacts ?? []).filter((a) => a.type === "VIDEO" || a.type === "TRACE").slice(0, 10)) {
    summaryLines.push(`- **${art.type}:** [${art.name}](${baseUrl}/api/e2e-runs/${run.id}/artifacts/${art.id}/content)`);
  }
  if (run.error) {
    summaryLines.push("", `> **Error:** ${run.error}`);
  }
  appendSummary(summaryLines.join("\n"));

  if (run.status !== "COMPLETED") {
    console.error(`Ephemeral E2E finished with status ${run.status}${run.error ? `: ${run.error}` : ""}`);
    process.exit(1);
  }
  console.log(`Ephemeral E2E completed successfully!`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
