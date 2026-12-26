import { useCallback, useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { VerifyCaptureMode } from "@sdlc-ai/shared";
import { useStartE2eRunMutation } from "~/lib/e2e-query";
import { parseStrictPrNumber } from "./pr-number";

export interface E2eLaunchValues {
  ref: string;
  selectedComponents: string[];
  grep: string;
  specPathsRaw: string;
  videoMode: VerifyCaptureMode;
  traceMode: VerifyCaptureMode;
  htmlReport: boolean;
  prNumberRaw: string;
  postPrComment: boolean;
}

export interface E2eLaunchForm {
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Resets every field and opens the dialog on the given branch. */
  openForBranch: (branch: string) => void;
  values: E2eLaunchValues;
  update: (patch: Partial<E2eLaunchValues>) => void;
  toggleComponent: (id: string) => void;
  prValidation: ReturnType<typeof parseStrictPrNumber>;
  error: string | null;
  isPending: boolean;
  submit: (event: FormEvent) => Promise<void>;
}

function initialValues(ref: string): E2eLaunchValues {
  return {
    ref,
    selectedComponents: [],
    grep: "",
    specPathsRaw: "",
    videoMode: "retain-on-failure",
    traceMode: "retain-on-failure",
    htmlReport: true,
    prNumberRaw: "",
    postPrComment: false,
  };
}

/**
 * State of the "Run Ephemeral E2E" dialog. Owned by the page rather than the
 * dialog, so an in-flight launch stays tracked while the dialog is closed.
 */
export function useE2eLaunchForm(projectId: string, slug: string): E2eLaunchForm {
  const navigate = useNavigate();
  const startMutation = useStartE2eRunMutation(projectId, slug);
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<E2eLaunchValues>(() => initialValues(""));
  const [error, setError] = useState<string | null>(null);

  const openForBranch = useCallback((branch: string) => {
    setValues(initialValues(branch));
    setError(null);
    setOpen(true);
  }, []);

  const update = (patch: Partial<E2eLaunchValues>) => setValues((prev) => ({ ...prev, ...patch }));

  const toggleComponent = (id: string) => {
    setValues((prev) => ({
      ...prev,
      selectedComponents: prev.selectedComponents.includes(id)
        ? prev.selectedComponents.filter((x) => x !== id)
        : [...prev.selectedComponents, id],
    }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const specPaths = values.specPathsRaw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const prCheck = parseStrictPrNumber(values.prNumberRaw);
    if (prCheck.error) {
      setError(prCheck.error);
      return;
    }
    const parsedPr = prCheck.value;
    const ref = values.ref.trim();
    const grep = values.grep.trim();

    try {
      const created = await startMutation.mutateAsync({
        ...(ref ? { ref } : {}),
        ...(values.selectedComponents.length > 0 ? { componentIds: values.selectedComponents } : {}),
        ...(grep ? { grep } : {}),
        ...(specPaths.length > 0 ? { specPaths } : {}),
        ...(parsedPr ? { pullRequestNumber: parsedPr } : {}),
        postPrComment: Boolean(parsedPr && values.postPrComment),
        capture: {
          video: values.videoMode,
          trace: values.traceMode,
          htmlReport: values.htmlReport,
        },
      });
      setOpen(false);
      void navigate({ to: "/e2e-runs/$id", params: { id: created.id } });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    open,
    setOpen,
    openForBranch,
    values,
    update,
    toggleComponent,
    prValidation: parseStrictPrNumber(values.prNumberRaw),
    error,
    isPending: startMutation.isPending,
    submit,
  };
}
