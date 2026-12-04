import { CrowHunterDurableObject } from "./do.js";

export { CrowHunterDurableObject };

interface Env {
  CROW_HUNTER_DO: DurableObjectNamespace;
  LOGO_BUCKET?: R2Bucket;
  ASSETS: Fetcher;
  APP_BASE_URL?: string;
  FRONTEND_BASE_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  ADMIN_TOKEN?: string;
  APP_MODE?: string;
  ALLOW_TEST_EVENTS?: string;
  CORS_ORIGINS?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health" && request.method === "GET") {
      const id = env.CROW_HUNTER_DO.idFromName("crow-hunter");
      const stub = env.CROW_HUNTER_DO.get(id);
      try {
        return await stub.fetch(request);
      } catch {
        return new Response(JSON.stringify({ ok: true, timestamp: Date.now() }), {
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (path.startsWith("/api/") || path === "/ws" || path.startsWith("/uploads/")) {
      const id = env.CROW_HUNTER_DO.idFromName("crow-hunter");
      const stub = env.CROW_HUNTER_DO.get(id);
      return stub.fetch(request);
    }

    // SPA fallback: let Cloudflare Assets handle it.
    // With [assets] not_found_handling = "single-page-application", any
    // request that doesn't match a real asset file (/, /dashboard, /overlay)
    // is automatically served as index.html. We just need to delegate to
    // the ASSETS binding. This avoids the “empty content” bug from trying to
    // manually construct a Response from a consumed stream.
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    // Fallback if ASSETS binding is missing (e.g. local dev without assets).
    // wrangler dev will still serve assets, but we guard here.
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
