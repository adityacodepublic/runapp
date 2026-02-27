import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/lib/browser-detector.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  target: "node18",
});
