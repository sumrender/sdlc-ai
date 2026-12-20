import { useEffect, useState } from "react";
import { BE_ORIGIN } from "~/lib/api";

function computeDefaultMcpUrl(): string {
  if (BE_ORIGIN.startsWith("/")) {
    return "/mcp";
  }
  return `${BE_ORIGIN.replace(/\/+$/, "")}/mcp`;
}

/** Public MCP endpoint URL; resolved to an absolute URL after mount when the API is same-origin. */
export function useMcpUrl(): string {
  const [mcpUrl, setMcpUrl] = useState<string>(computeDefaultMcpUrl);
  useEffect(() => {
    if (BE_ORIGIN.startsWith("/") && typeof window !== "undefined") {
      setMcpUrl(`${window.location.origin}/mcp`);
    }
  }, []);
  return mcpUrl;
}
