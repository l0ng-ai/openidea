/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

const mobileRoot = import.meta.dirname;
const repoRoot = path.resolve(mobileRoot, "..");

export default defineConfig({
  root: mobileRoot,
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@mobile": path.resolve(mobileRoot, "src"),
      "@openidea-styles": path.resolve(repoRoot, "src/styles"),
    },
  },
  server: {
    port: 1430,
    strictPort: true,
    fs: {
      allow: [repoRoot],
    },
  },
  build: {
    outDir: path.resolve(mobileRoot, "dist"),
    emptyOutDir: true,
    target: "safari15.4",
    sourcemap: false,
  },
  test: {
    environment: "jsdom",
    globals: false,
    setupFiles: [path.resolve(repoRoot, "src/test/setup.ts")],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
