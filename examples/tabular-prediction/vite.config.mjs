import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: "web",
  base: "/tabular-prediction/",
  cacheDir: fileURLToPath(new URL("./node_modules/.vite", import.meta.url)),
  plugins: [tailwindcss(), react()],
  resolve: { alias: {
    "@/calc-engine": fileURLToPath(new URL("../../src/kakudo/ts/workbook", import.meta.url)),
    "@": fileURLToPath(new URL("./web/src", import.meta.url)),
  } },
  build: { outDir: "../dist", emptyOutDir: true },
  test: { globals: true, environment: "jsdom", setupFiles: ["./src/setupTests.ts"] },
});
