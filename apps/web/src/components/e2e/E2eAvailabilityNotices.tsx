import { Link } from "@tanstack/react-router";

export interface E2eAvailabilityNoticesProps {
  slug: string;
  archived: boolean;
  hasVerifiableComponents: boolean;
}

/** Explains why new E2E runs cannot be started for this project. */
export function E2eAvailabilityNotices({ slug, archived, hasVerifiableComponents }: E2eAvailabilityNoticesProps) {
  return (
    <>
      {archived && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          This project is archived, so starting new E2E runs is disabled. Restore the project in{" "}
          <Link to="/projects/$slug/settings" params={{ slug }} className="font-medium underline">
            Project Settings
          </Link>{" "}
          to run ephemeral E2E suites again.
        </div>
      )}

      {!hasVerifiableComponents && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          No components in this project define a <code className="font-mono">verify</code> block yet. Configure{" "}
          <Link to="/projects/$slug/settings" params={{ slug }} className="font-medium underline">
            Project Settings
          </Link>{" "}
          to enable standalone E2E runs.
        </div>
      )}
    </>
  );
}
