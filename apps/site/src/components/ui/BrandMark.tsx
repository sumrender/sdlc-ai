import { useId } from "react";
import { cn } from "../../lib/utils";

const SIZE_CLASS: Record<"sm" | "md" | "lg", string> = {
  sm: "h-6 w-6",
  md: "h-7 w-7",
  lg: "h-8 w-8",
};

/**
 * Geometric split-stroke SDLC-AI brand mark on a warm orange gradient. Single
 * source for the landing page and the web app (`@sdlc-ai/site/brand-mark`).
 */
export function BrandMark({ size = "md", className }: { size?: "sm" | "md" | "lg"; className?: string }) {
  const gradientId = useId();

  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      className={cn("shrink-0", SIZE_CLASS[size], className)}
    >
      <defs>
        <linearGradient id={gradientId} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ff9b3d" />
          <stop offset="55%" stopColor="#f6821f" />
          <stop offset="100%" stopColor="#dc6406" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill={`url(#${gradientId})`} />
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" stroke="white" strokeOpacity="0.16" />
      <path
        d="M21.8 9.6C20.2 7.3 11.6 7.3 10.1 10.4C9.0 12.7 11.2 14.0 14.3 14.7"
        stroke="white"
        strokeWidth="3.1"
        strokeLinecap="round"
      />
      <path
        d="M10.2 22.4C11.8 24.7 20.4 24.7 21.9 21.6C23.0 19.3 20.8 18.0 17.7 17.3"
        stroke="white"
        strokeWidth="3.1"
        strokeLinecap="round"
      />
    </svg>
  );
}
