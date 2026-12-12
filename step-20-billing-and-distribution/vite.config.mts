import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig(({ command, mode }) => {
  if (command === "serve" && mode !== "development") {
    throw new Error("Run cf dev in development mode. Use Vitest for test mode or cf build for releases.");
  }
  return {
    // Build Output contains deployable metadata, so keep local values in dev only.
    envDir: command === "build" ? false : undefined,
    plugins: [cloudflare({ remoteBindings: false })],
  };
});
