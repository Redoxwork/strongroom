import { defineConfig } from "vite";

export default defineConfig({
  root: __dirname,
  base: "./",
  server: { fs: { allow: [".."] } },
  build: { outDir: "../dist", emptyOutDir: true, target: "es2022", assetsInlineLimit: 0 },
  define: { global: "globalThis" },
});
