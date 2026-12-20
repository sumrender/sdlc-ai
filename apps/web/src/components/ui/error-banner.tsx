import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "~/lib/utils";

const errorBannerVariants = cva("text-xs", {
  variants: {
    variant: {
      box: "rounded-md border px-3 py-2",
      bar: "border-t px-4 py-2",
    },
    tone: {
      error: "border-red-200 bg-red-50 text-red-700",
      warning: "border-amber-200 bg-amber-50 text-amber-800",
    },
  },
  defaultVariants: {
    variant: "box",
    tone: "error",
  },
});

export interface ErrorBannerProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof errorBannerVariants> {}

export function ErrorBanner({ className, variant, tone, role = "alert", ...props }: ErrorBannerProps) {
  return <div role={role} className={cn(errorBannerVariants({ variant, tone }), className)} {...props} />;
}
