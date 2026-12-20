import { useEffect, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { CheckCircle2 } from "lucide-react";
import type { CreateProjectInputRaw } from "@sdlc-ai/shared";
import { ProjectForm } from "~/components/ProjectForm";
import { useAuthMe } from "~/lib/auth-query";
import { useCreateProject } from "~/lib/settings-query";

export const Route = createFileRoute("/projects/new")({
  validateSearch: (search: Record<string, unknown>): { github_app?: string } => ({
    github_app: typeof search.github_app === "string" ? search.github_app : undefined,
  }),
  component: NewProjectPage,
});

function NewProjectPage() {
  const { github_app: githubAppParam } = Route.useSearch();
  const navigate = useNavigate();
  const authMe = useAuthMe();
  const activeOrgId = authMe.data?.activeOrg.id;
  const create = useCreateProject();
  const [showGithubConnected, setShowGithubConnected] = useState(
    () => githubAppParam === "connected",
  );

  useEffect(() => {
    if (githubAppParam === "connected") {
      setShowGithubConnected(true);
      void navigate({ to: "/projects/new", search: {}, replace: true });
    }
  }, [githubAppParam, navigate]);

  const handleSubmit = (input: CreateProjectInputRaw) => {
    create.mutate(input, {
      onSuccess: (settings) => {
        void navigate({ to: "/projects/$slug", params: { slug: settings.project.slug } });
      },
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-4 p-4 lg:p-6">
      <header>
        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <Link to="/" className="hover:text-foreground hover:underline">
            Projects
          </Link>
          <span aria-hidden>/</span>
          <span className="font-medium text-foreground">New Project</span>
        </nav>
        <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">New Project</h1>
        <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
          Select a repository from your GitHub App installation, choose a starter template or paste a Project Manifest
          (or copy the coding-agent prompt below to generate one), and configure any encrypted project secrets.
        </p>
      </header>

      {showGithubConnected && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
          <span>GitHub App installation connected. Select a repository below to finish creating your project.</span>
        </div>
      )}

      <ProjectForm
        key={activeOrgId}
        mode="create"
        submitting={create.isPending}
        submitError={create.isError ? create.error.message : null}
        onSubmit={handleSubmit}
        onCancel={() => void navigate({ to: "/" })}
      />
    </div>
  );
}
