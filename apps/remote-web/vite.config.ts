import { defineConfig } from "vite";
import { pageVersion } from "../../scripts/page-version.mjs";

// The gateway serves this build from its remote-web/ payload (strategy 6.4),
// at the root of https://<mac>.ts.net:8443/ and at /pair, so asset URLs stay
// relative. dist-node/ is tsc's output for the node tests; dist/ ships.
export default defineConfig({
  base: "./",
  clearScreen: false,
  // One shell chunk (React plus xterm, about 175 kB gzipped) is expected; the service worker caches it.
  build: { outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 800 },
  resolve: { dedupe: ["react", "react-dom"] },
  // KWB-05: the page offers the source of exactly this version (AGPL-3.0 section 13), so it must know its commit.
  define: { "import.meta.env.VITE_KAIROS_APP_VERSION": JSON.stringify(pageVersion()) },
});
