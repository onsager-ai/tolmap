import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The curator copies only this bundle and the required local fonts into the
// site. The personal app, its public directory and any collected maps stay out.
export default defineConfig({
  plugins: [react()],
  publicDir: false,
  define: { "process.env.NODE_ENV": '"production"' },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("../src", import.meta.url)),
      "@bindings": fileURLToPath(new URL("../../bindings", import.meta.url)),
    },
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("../src/curated/main.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "curated.js",
      cssFileName: "curated",
    },
  },
});
