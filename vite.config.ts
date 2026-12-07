import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "fs";

const host = process.env.TAURI_DEV_HOST;

// Read version from package.json — single source of truth
const pkg = JSON.parse(readFileSync("./package.json", "utf-8"));

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  clearScreen: false,
  test: {
    // Pin tests to a US timezone: date bugs that only show up away from UTC (dates
    // landing on the previous local day, wrong tax year) must fail here, not pass
    // silently on a UTC machine.
    env: { TZ: "America/Chicago" },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
