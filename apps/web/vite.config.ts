import { defineConfig } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

const apiTarget = process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:3998";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 3999,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: false,
      },
      "/mcp": {
        target: apiTarget,
        changeOrigin: false,
      },
      "/.well-known": {
        target: apiTarget,
        changeOrigin: false,
      },
    },
  },
  plugins: [tsConfigPaths(), tanstackStart(), viteReact()],
});
