import { defineConfig } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 3999,
    proxy: {
      "/mcp": {
        target: "http://127.0.0.1:3998",
        changeOrigin: false,
      },
    },
  },
  plugins: [tsConfigPaths(), tanstackStart(), viteReact()],
});
