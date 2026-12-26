import { defineConfig } from "vite";
import { pageVersion } from "../../scripts/page-version.mjs";

// The Tauri dev window loads this server (src-tauri/tauri.conf.json
// build.devUrl), so the port is fixed and a busy port fails instead of moving.
export default defineConfig({
  base: "./",
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: { outDir: "dist-renderer", emptyOutDir: true },
  // KWB-05: only the packaging scripts name a version. The About page links to the source of exactly this
  // version, so a changed source adds .dirty and another commit than the one checked out stops the build (CWE-345).
  ...(process.env["VITE_KAIROS_APP_VERSION"] ? { define: { "import.meta.env.VITE_KAIROS_APP_VERSION": JSON.stringify(pageVersion()) } } : {}),
});
