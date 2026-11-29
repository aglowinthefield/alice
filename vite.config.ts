import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// TOPIARY_API_TARGET points the dev UI at another Topiary server, e.g. a remote one over Tailscale.
const apiTarget = process.env.TOPIARY_API_TARGET ?? "http://127.0.0.1:4317";
// Cargo rewrites src-tauri/target while Vite runs, and watching it crashes Vite on Windows with EBUSY.
// node_modules may be a symlink to another checkout's, so allow its real path too.
// "@/" is src/, the alias components.json gives shadcn for files vendored from the @house registry.
export default defineConfig({ plugins: [react(), tailwindcss()], resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } }, server: { host: "127.0.0.1", port: Number(process.env.TOPIARY_VITE_PORT ?? 5173), strictPort: true, watch: { ignored: ["**/src-tauri/target/**"] }, fs: { allow: [searchForWorkspaceRoot(process.cwd()), realpathSync("node_modules")] }, proxy: { "/api": { target: apiTarget, changeOrigin: true, configure: proxy => proxy.on("proxyReq", (request, incoming) => { if (request.getHeader("origin") === `http://${incoming.headers.host}`) request.setHeader("origin", new URL(apiTarget).origin); }) } } } });
