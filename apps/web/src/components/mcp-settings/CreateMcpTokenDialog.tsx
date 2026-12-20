import { useEffect, useState } from "react";
import type { McpTokenRole, OrgMemberRole, ProjectSummary } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { useCreateMcpToken } from "~/lib/mcp-query";
import type { CreatedMcpToken } from "./CreatedTokenBanner";
import { ProjectCheckboxList, toggleProjectId } from "./ProjectCheckboxList";
import { RoleOptions } from "./RoleOptions";

const EXPIRY_OPTIONS: Array<{ label: string; value: string }> = [
  { label: "Never expires", value: "never" },
  { label: "30 days", value: "30" },
  { label: "90 days", value: "90" },
  { label: "1 year (365 days)", value: "365" },
];

export function CreateMcpTokenDialog({
  open,
  onOpenChange,
  projects,
  activeOrgRole,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: readonly ProjectSummary[];
  activeOrgRole?: OrgMemberRole;
  onCreated: (res: CreatedMcpToken) => void;
}) {
  const isMemberOnly = activeOrgRole === "member";
  const [name, setName] = useState("");
  const [role, setRole] = useState<McpTokenRole>("write");
  // `null` means "not chosen yet": the defaults below are derived at render
  // time because the role and project list usually arrive after this dialog
  // has mounted. The API rejects an unrestricted ("All projects") token from a
  // member with 403, so members are always project-scoped and start with a
  // selectable project instead of a default that cannot be submitted.
  const [scopeChoice, setScopeChoice] = useState<"all" | "specific" | null>(null);
  const [projectChoice, setProjectChoice] = useState<string[] | null>(null);
  const selectableProjects = projects.filter((p) => p.archivedAt === null);
  const scopeAll = isMemberOnly ? false : (scopeChoice ?? "all") === "all";
  const defaultProjectId = selectableProjects[0]?.id;
  const selectedProjectIds = projectChoice ?? (isMemberOnly && defaultProjectId ? [defaultProjectId] : []);
  const setScopeAll = (all: boolean) => setScopeChoice(all ? "all" : "specific");
  const [expiryChoice, setExpiryChoice] = useState("never");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isMemberOnly && role === "admin") {
      setRole("write");
    }
  }, [isMemberOnly, role]);

  const createMutation = useCreateMcpToken({
    onSuccess: (res) => {
      resetForm();
      onCreated(res);
    },
    onError: setError,
  });

  const resetForm = () => {
    setName("");
    setRole("write");
    setScopeChoice(null);
    setProjectChoice(null);
    setExpiryChoice("never");
    setError(null);
    createMutation.reset();
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetForm();
    }
    onOpenChange(nextOpen);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Token name is required.");
      return;
    }
    if (!scopeAll && selectedProjectIds.length === 0) {
      setError(
        isMemberOnly
          ? selectableProjects.length === 0
            ? "There are no active projects to scope this token to. Ask an organization admin for access to a project."
            : "Select at least one project."
          : "Select at least one project or switch scope to All projects.",
      );
      return;
    }
    const expiresInDays = expiryChoice === "never" ? null : Number(expiryChoice);
    createMutation.mutate({
      name: trimmed,
      role,
      projectIds: scopeAll ? null : selectedProjectIds,
      expiresInDays,
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create MCP API Token</DialogTitle>
          <DialogDescription>Issue a scoped Bearer token for an external coding agent or MCP client.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mcp-token-name">Token Name</Label>
            <Input
              id="mcp-token-name"
              placeholder="e.g. Claude Code (laptop)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
              autoFocus
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label id="mcp-token-role-label">Role</Label>
            <RoleOptions labelId="mcp-token-role-label" role={role} onChange={setRole} adminDisabled={isMemberOnly} />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label id="mcp-token-scope-label">Project Scope</Label>
            <div role="group" aria-labelledby="mcp-token-scope-label" className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant={scopeAll ? "default" : "outline"}
                aria-pressed={scopeAll}
                disabled={isMemberOnly}
                title={isMemberOnly ? "Requires org admin or owner" : undefined}
                onClick={() => setScopeAll(true)}
              >
                All projects
              </Button>
              <Button
                type="button"
                size="sm"
                variant={!scopeAll ? "default" : "outline"}
                aria-pressed={!scopeAll}
                disabled={selectableProjects.length === 0 && !isMemberOnly}
                onClick={() => setScopeAll(false)}
              >
                Specific projects
              </Button>
            </div>
            {isMemberOnly && (
              <p className="text-[11px] text-muted-foreground">
                {selectableProjects.length === 0
                  ? "Members can only create project-scoped tokens, and this organization has no active projects yet."
                  : "Members can only create project-scoped tokens. All projects requires org admin or owner."}
              </p>
            )}
            {role === "admin" && !scopeAll && (
              <p className="text-[11px] text-amber-700">
                Note: <code className="font-mono">register_project</code> requires an unrestricted{" "}
                <strong>All projects</strong> admin token.
              </p>
            )}
            {!scopeAll && selectableProjects.length > 0 && (
              <ProjectCheckboxList
                projects={selectableProjects}
                selectedIds={selectedProjectIds}
                onToggle={(id) => setProjectChoice(toggleProjectId(selectedProjectIds, id))}
              />
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mcp-token-expiry">Expiration</Label>
            {/* Hand-rolled: classes differ from ~/components/ui/select (ring-2, no w-full). */}
            <select
              id="mcp-token-expiry"
              value={expiryChoice}
              onChange={(e) => setExpiryChoice(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {EXPIRY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {error && (
            <p role="alert" className="text-xs text-red-600">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={createMutation.isPending}>
              {createMutation.isPending ? "Creating..." : "Create Token"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
