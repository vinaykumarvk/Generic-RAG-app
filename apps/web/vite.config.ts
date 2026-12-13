import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig(({ mode }) => {
  const rootEnv = loadEnv(mode, path.resolve(__dirname, "../.."), "");
  const webEnv = loadEnv(mode, __dirname, "");
  const proxyTarget =
    process.env.VITE_PROXY_TARGET ||
    webEnv.VITE_PROXY_TARGET ||
    rootEnv.VITE_PROXY_TARGET ||
    process.env.VITE_API_BASE_URL ||
    webEnv.VITE_API_BASE_URL ||
    rootEnv.VITE_API_BASE_URL ||
    "http://localhost:3001"; // dev server fallback

  return {
    // Served by the platform edge under /knowledge/ (ADR-006 D-P6-6); the API is under /api/knowledge/.
    base: "/knowledge/",
    plugins: [react()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
    server: {
      port: 5173,
      proxy: {
        // Dev stand-in for the edge: /api/knowledge/v1/... -> the API's /api/v1/...
        "/api/knowledge/": {
          target: proxyTarget,
          changeOrigin: true,
          rewrite: (p: string) => p.replace(/^\/api\/knowledge\//, "/api/"),
        },
      },
    },
  };
});
