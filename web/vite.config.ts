import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The Worker serves the built app as static assets (worker/wrangler.jsonc -> ../web/dist).
// In dev, Vite proxies API, MCP and WebSocket traffic to `wrangler dev` on :8787.
const WORKER = "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: {
      "/api": WORKER,
      "/mcp": WORKER,
      "/ws": { target: WORKER, ws: true },
    },
  },
  test: { environment: "jsdom" },
});
