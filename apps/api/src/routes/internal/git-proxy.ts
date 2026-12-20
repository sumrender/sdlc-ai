import zlib from "node:zlib";
import { Hono } from "hono";
import { redactSecrets } from "@sdlc-ai/shared";
import { HttpError } from "../../errors.js";
import { RunTokenError, type RunTokenSecret } from "../../execution/run-tokens.js";
import type { RunLiveness } from "../../security/run-liveness.js";
import { readBodyWithLimit } from "../body.js";
import {
  buildSafeResponseHeaders,
  DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES,
  extractBasicPassword,
  extractBearerToken,
  jsonWithStatus,
  parseSafeSubPathSegments,
  rejectIfRunInactive,
  verifyRunOrSandbox,
  wrapSafeResponseStream,
  type InternalSandboxDeps,
  type VerifiedRunOrSandbox,
} from "./shared.js";

export interface ProjectGitTarget {
  owner: string;
  repo: string;
  githubToken: string;
}

export interface GitRefUpdate {
  oldSha: string;
  newSha: string;
  refName: string;
}

export interface InternalGitProxyDeps {
  runTokenSecret: RunTokenSecret;
  sandbox?: Pick<InternalSandboxDeps, "isSandboxActive">;
  getRunLiveness?(runId: string): Promise<RunLiveness>;
  getProjectGitTarget(orgId: string, projectId: string): Promise<ProjectGitTarget | null>;
  fetch?: typeof fetch;
  maxGitReceivePackBytes?: number;
}

/**
 * Parses Smart HTTP git-receive-pack pkt-line ref-update commands up to the
 * `0000` flush-pkt boundary (prior to the binary PACK payload).
 */
export function parseGitReceivePackRefs(buf: Buffer): GitRefUpdate[] {
  const updates: GitRefUpdate[] = [];
  let offset = 0;
  let sawFlush = false;

  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString("ascii");
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) {
      throw new HttpError(400, "Invalid git pkt-line length header");
    }
    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen === 0) {
      sawFlush = true;
      break;
    }
    if (pktLen < 4 || offset + pktLen > buf.length) {
      throw new HttpError(400, "Truncated or invalid git pkt-line length");
    }

    const payload = buf.subarray(offset + 4, offset + pktLen).toString("utf8");
    offset += pktLen;

    const nulIdx = payload.indexOf("\0");
    const cmdPart = (nulIdx >= 0 ? payload.slice(0, nulIdx) : payload).replace(/\r?\n$/, "");
    const parts = cmdPart.split(" ");
    if (parts.length !== 3) {
      throw new HttpError(400, "Malformed git ref-update command");
    }
    const [oldSha, newSha, refName] = parts;
    if (
      !oldSha ||
      !newSha ||
      !refName ||
      !/^[0-9a-fA-F]{40,64}$/.test(oldSha) ||
      !/^[0-9a-fA-F]{40,64}$/.test(newSha) ||
      /[\x00-\x1f\x7f\s]/.test(refName)
    ) {
      throw new HttpError(400, "Invalid git ref-update SHA or refname");
    }
    updates.push({ oldSha, newSha, refName });
  }

  if (buf.length > 0 && !sawFlush) {
    throw new HttpError(400, "Missing git pkt-line flush terminator");
  }

  return updates;
}

export function createInternalGitProxyRouter(deps: InternalGitProxyDeps): Hono {
  const router = new Hono();
  const fetchFn = deps.fetch ?? fetch;
  const maxReceivePackBytes = deps.maxGitReceivePackBytes ?? DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES;

  // ---- ALL /internal/proxy/git/:projectId/* ---------------------------------
  router.all("/internal/proxy/git/:projectId/*", async (c) => {
    const projectId = c.req.param("projectId");
    const authHeader = c.req.header("authorization");
    const runJwt = extractBasicPassword(authHeader) ?? extractBearerToken(authHeader);

    if (!runJwt) {
      c.header("WWW-Authenticate", 'Basic realm="sdlc-git"');
      return c.json({ error: "Authentication required" }, 401);
    }

    let authResult: VerifiedRunOrSandbox;
    try {
      authResult = verifyRunOrSandbox(runJwt, deps.runTokenSecret);
    } catch (err) {
      c.header("WWW-Authenticate", 'Basic realm="sdlc-git"');
      return c.json({ error: err instanceof RunTokenError ? err.message : "Invalid run token" }, 401);
    }

    if (authResult.claims.projectId !== projectId) {
      return c.json({ error: "Token projectId mismatch" }, 403);
    }
    if (authResult.kind === "sandbox") {
      const active = (await deps.sandbox?.isSandboxActive(authResult.claims.sandboxId)) ?? false;
      if (!active) {
        return c.json({ error: "Sandbox is not active" }, 403);
      }
    } else {
      const inactive = await rejectIfRunInactive(deps.getRunLiveness, authResult.claims.runId);
      if (inactive) return inactive;
    }

    const target = await deps.getProjectGitTarget(authResult.claims.orgId, projectId);
    if (!target) {
      return c.json({ error: "Project git target not found" }, 404);
    }

    const reqUrl = new URL(c.req.url);
    const prefixMatch = reqUrl.pathname.match(/^\/internal\/proxy\/git\/[^/]+(\/.*)$/);
    const subPath = prefixMatch?.[1] ?? "";
    const segments = parseSafeSubPathSegments(subPath);
    if (!segments || segments.length < 3) {
      return c.json({ error: "Forbidden git path" }, 403);
    }

    const [reqOwner = "", reqRepoGit = "", ...restSegments] = segments;
    if (
      reqOwner.toLowerCase() !== target.owner.toLowerCase() ||
      reqRepoGit.toLowerCase() !== `${target.repo}.git`.toLowerCase()
    ) {
      return c.json({ error: "Repository path does not match project repository" }, 403);
    }

    const rest = restSegments.join("/");
    const method = c.req.method.toUpperCase();

    const isAllowedSmartGitPath =
      rest === "info/refs" ||
      rest === "git-upload-pack" ||
      rest === "git-receive-pack" ||
      ((method === "GET" || method === "HEAD") && (rest === "HEAD" || rest.startsWith("objects/")));
    if (!isAllowedSmartGitPath) {
      return c.json({ error: "Forbidden git subpath" }, 403);
    }

    for (const key of reqUrl.searchParams.keys()) {
      if (key !== "service") {
        return c.json({ error: `Unsupported git query parameter "${key}"` }, 400);
      }
    }
    const services = reqUrl.searchParams.getAll("service");
    if (services.length > 1) {
      return c.json({ error: "Duplicate git service query parameter" }, 400);
    }
    const service = services[0] ?? null;
    if (service !== null && service !== "git-upload-pack" && service !== "git-receive-pack") {
      return c.json({ error: "Unsupported git service" }, 403);
    }
    if (service !== null && rest !== "info/refs") {
      return c.json({ error: "git service parameter is only valid on info/refs" }, 400);
    }

    const isReceivePack = service === "git-receive-pack" || rest === "git-receive-pack";
    if (method === "POST" && rest !== "git-upload-pack" && rest !== "git-receive-pack") {
      return c.json({ error: "Forbidden git POST endpoint" }, 403);
    }

    if (isReceivePack) {
      if (authResult.kind === "sandbox") {
        return c.json({ error: "Sandbox token lacks git:push scope" }, 403);
      }
      if (!authResult.claims.scopes.includes("git:push")) {
        return c.json({ error: "Run token lacks git:push scope" }, 403);
      }
      if (!authResult.claims.allowedBranch || /[\s\0]/.test(authResult.claims.allowedBranch)) {
        return c.json({ error: "Run token has no valid allowedBranch for push" }, 403);
      }
    } else if (!authResult.claims.scopes.includes("git:read")) {
      return c.json({ error: "Token lacks git:read scope" }, 403);
    }

    let forwardBody: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        forwardBody = await readBodyWithLimit(c.req.raw, maxReceivePackBytes);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonWithStatus({ error: err.message }, err.status);
        }
        throw err;
      }

      if (isReceivePack && method === "POST") {
        let plainBody = forwardBody;
        const encoding = (c.req.header("content-encoding") ?? "").trim().toLowerCase();
        if (encoding === "gzip" || encoding === "x-gzip") {
          try {
            plainBody = zlib.gunzipSync(forwardBody, { maxOutputLength: maxReceivePackBytes });
          } catch (err) {
            const errCode =
              typeof err === "object" && err !== null && "code" in err
                ? (err as { code?: unknown }).code
                : undefined;
            if (errCode === "ERR_BUFFER_TOO_LARGE") {
              return c.json(
                { error: `Decompressed git-receive-pack body exceeds ${maxReceivePackBytes} byte limit` },
                413,
              );
            }
            return c.json({ error: "Invalid gzipped git-receive-pack body" }, 400);
          }
        } else if (encoding !== "" && encoding !== "identity") {
          return c.json({ error: `Unsupported Content-Encoding "${encoding}" for git-receive-pack` }, 415);
        }

        let updates: GitRefUpdate[];
        try {
          updates = parseGitReceivePackRefs(plainBody);
        } catch (err) {
          if (err instanceof HttpError) {
            return jsonWithStatus({ error: err.message }, err.status);
          }
          throw err;
        }

        if (updates.length === 0) {
          return c.json({ error: "Empty git-receive-pack ref-update list" }, 400);
        }

        if (authResult.kind !== "run" || !authResult.claims.allowedBranch) {
          return c.json({ error: "Forbidden git receive-pack" }, 403);
        }
        const allowedRef = `refs/heads/${authResult.claims.allowedBranch}`;
        for (const update of updates) {
          if (update.refName !== allowedRef) {
            return c.json(
              { error: `Push to ref "${update.refName}" is forbidden; only "${allowedRef}" is allowed` },
              403,
            );
          }
          if (/^0+$/.test(update.newSha)) {
            return c.json({ error: `Ref deletion on "${update.refName}" is forbidden` }, 403);
          }
        }
      }
    }

    const upstreamQuery = service ? `?service=${encodeURIComponent(service)}` : "";
    const upstreamUrl = `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}.git/${rest}${upstreamQuery}`;
    const upstreamHeaders = new Headers();
    upstreamHeaders.set(
      "authorization",
      `Basic ${Buffer.from(`x-access-token:${target.githubToken}`, "utf8").toString("base64")}`,
    );

    for (const name of ["content-type", "content-encoding", "accept", "accept-encoding", "git-protocol", "user-agent"]) {
      const val = c.req.header(name);
      if (val) upstreamHeaders.set(name, val);
    }

    const gitSecrets = [target.githubToken, runJwt];
    try {
      const upstreamRes = await fetchFn(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        body: forwardBody ? new Uint8Array(forwardBody) : undefined,
        redirect: "manual",
        signal: c.req.raw.signal,
      });
      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        await upstreamRes.body?.cancel().catch(() => undefined);
        return c.json({ error: "Git upstream redirect is not allowed" }, 502);
      }
      const respHeaders = buildSafeResponseHeaders(upstreamRes.headers);
      return new Response(wrapSafeResponseStream(upstreamRes.body, gitSecrets), {
        status: upstreamRes.status,
        headers: respHeaders,
      });
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), gitSecrets);
      return c.json({ error: `Git upstream error: ${safeErr}` }, 502);
    }
  });

  return router;
}
