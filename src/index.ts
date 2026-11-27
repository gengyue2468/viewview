import { app, DEVELOPMENT_BROWSER } from "./app";

Bun.serve({
  fetch: app.fetch,
  port: DEVELOPMENT_BROWSER ? Number(Bun.env.DEV_PORT) || 9233 : 9233,
  // Challenge completion may legitimately take up to five minutes. All
  // application-level operations have their own bounded timeouts.
  idleTimeout: 0,
});
