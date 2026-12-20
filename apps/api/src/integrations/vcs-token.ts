import { errorMessage } from "../errors.js";
import type { ProjectRow } from "../db/schema.js";
import type { ProjectRuntime } from "./project-registry.js";

/** Token the project registry hands out for every repo when it runs in fakes mode. */
export const FAKE_VCS_TOKEN = "fake-token";

type TokenRuntime = Pick<ProjectRuntime, "resolveVcsToken" | "vcsIsFake"> & { project: Pick<ProjectRow, "id"> };

/**
 * Resolves the project's VCS token, returning `""` when resolution fails. Failures (installation
 * token mint errors, unknown repo keys) are logged with the caller's context, never the token.
 */
export async function resolveVcsTokenOrEmpty(runtime: TokenRuntime, context: string): Promise<string> {
  try {
    return await runtime.resolveVcsToken();
  } catch (err) {
    console.warn(
      `[vcs] token resolution failed for ${context} (project ${runtime.project.id}): ${errorMessage(err)}`,
    );
    return "";
  }
}

/**
 * Like `resolveVcsTokenOrEmpty`, but a runtime backed by a fake VCS always gets the fakes-mode token,
 * so callers never need to know whether fakes are enabled.
 */
export async function resolveVcsTokenOrFake(runtime: TokenRuntime, context: string): Promise<string> {
  const token = await resolveVcsTokenOrEmpty(runtime, context);
  return token || (runtime.vcsIsFake ? FAKE_VCS_TOKEN : "");
}
