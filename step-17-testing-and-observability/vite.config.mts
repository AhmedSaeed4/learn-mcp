import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  // Build Output contains deployable metadata, so keep local values in dev only.
  envDir: command === "build" ? false : undefined,
  plugins: [cloudflare()],
}));
