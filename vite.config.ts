import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { normalizeBasePath } from "./shared/base-path";

// The URL prefix the client is served under, for example `/scada`. It is fixed
// at build time: asset URLs, the router base, API paths and WebSocket URLs are
// all derived from it. The server reads the same variable and refuses to serve
// a bundle built for a different prefix.
const basePath = normalizeBasePath(process.env.BASE_PATH);

/** Record the prefix beside index.html so the server can verify it at startup. */
function buildInfo(): Plugin {
  return {
    name: "oxscada-build-info",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "build-info.json",
        source: JSON.stringify({ basePath }),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), buildInfo()],
  root: "client",
  base: basePath === "/" ? "/" : `${basePath}/`,
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "client/src"),
      "@shared": path.resolve(__dirname, "shared"),
    },
  },
  server: {
    middlewareMode: true,
    hmr: true,
  },
  appType: "custom",
});
