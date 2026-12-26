import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "~/lib/utils";

const errorBannerVariants = cva("", {
  variants: {
    variant: {
      box: "rounded-md border px-3 py-2",
      /** Full-bleed strip below other content. */
      bar: "border-t px-4 py-2",
      /** Full-bleed strip above other content. */
      topBar: "border-b px-4 py-2",
    },
    tone: {
      error: "border-red-200 bg-red-50 text-red-700",
      warning: "border-amber-200 bg-amber-50 text-amber-800",
    },
    size: {
      xs: "text-xs",
      sm: "text-sm",
    },
  },
  defaultVariants: {
    variant: "box",
    tone: "error",
    size: "xs",
  },
});

export interface ErrorBannerProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof errorBannerVariants> {
  /** Trailing control (e.g. a Retry button), laid out opposite the message. */
  action?: React.ReactNode;
}

export function ErrorBanner({
  className,
  variant,
  tone,
  size,
  role = "alert",
  action,
  children,
  ...props
}: ErrorBannerProps) {
  return (
    <div
      role={role}
      className={cn(
        errorBannerVariants({ variant, tone, size }),
        action != null && "flex flex-wrap items-center justify-between gap-2",
        className,
      )}
      {...props}
    >
      {action != null ? (
        <>
          <span>{children}</span>
          {action}
        </>
      ) : (
        children
      )}
    </div>
  );
}
