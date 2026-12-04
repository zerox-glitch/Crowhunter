import { CrowHunterDurableObject } from "./do.js";

// Worker entry — routes /api/* and /ws to the Durable Object, everything
// else to static assets (client/dist). Keeps /api and /ws on the SAME origin
// so `new WebSocket(`${protocol}://${location.host}/ws`)` stays unchanged.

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

    // Health check can be answered without DO (useful for deploy checks)
    if (path === "/api/health" && request.method === "GET") {
      // Also ensure DO is warm (lazy init)
      const id = env.CROW_HUNTER_DO.idFromName("crow-hunter");
      const stub = env.CROW_HUNTER_DO.get(id);
      // Forward to DO for consistent state, but if DO fails still return ok
      try {
        return await stub.fetch(request);
      } catch {
        return new Response(JSON.stringify({ ok: true, timestamp: Date.now() }), {
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // API, WebSocket, and uploads go to the Durable Object
    if (path.startsWith("/api/") || path === "/ws" || path.startsWith("/uploads/")) {
      const id = env.CROW_HUNTER_DO.idFromName("crow-hunter");
      const stub = env.CROW_HUNTER_DO.get(id);
      return stub.fetch(request);
    }

    // Static assets (Vite build) — SPA fallback for /, /overlay, /dashboard
    // Cloudflare Pages/Workers Assets handles this automatically when
    // `not_found_handling = "single-page-application"` but we also
    // handle it here for wrangler dev compatibility.
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) {
        // Add security headers similar to helmet (Worker can't use helmet middleware)
        const headers = new Headers(assetRes.headers);
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("X-Frame-Options", "SAMEORIGIN");
        headers.set("Referrer-Policy", "no-referrer");
        return new Response(assetRes.body, { status: assetRes.status, headers });
      }
      // SPA fallback — serve index.html for known routes
      if (path === "/" || path === "/overlay" || path === "/dashboard" || !path.includes(".")) {
        const indexReq = new Request(new URL("/index.html", request.url), request);
        const indexRes = await env.ASSETS.fetch(indexReq);
        if (indexRes.status !== 404) return indexRes;
      }
      return assetRes;
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
