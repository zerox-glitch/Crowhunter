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

    // SPA: all non-API routes serve the frontend.
    // Explicit binding + not_found_handling = "single-page-application" + Worker fallback
    // so that direct navigation to /dashboard and /overlay never 404s (OBS needs /overlay).
    if (env.ASSETS) {
      // For SPA routes, serve index.html directly — don't rely on a 404-then-fallback race.
      const isSpaRoute =
        path === "/" ||
        path === "/dashboard" ||
        path === "/overlay" ||
        path.startsWith("/dashboard/") ||
        path.startsWith("/overlay/");

      if (isSpaRoute) {
        const indexReq = new Request(new URL("/index.html", request.url), request);
        const indexRes = await env.ASSETS.fetch(indexReq);
        if (indexRes.status !== 404) {
          const h = new Headers(indexRes.headers);
          h.set("X-Content-Type-Options", "nosniff");
          h.set("X-Frame-Options", "SAMEORIGIN");
          h.set("Referrer-Policy", "no-referrer");
          return new Response(indexRes.body, { status: 200, headers: h });
        }
      }

      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) {
        const headers = new Headers(assetRes.headers);
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("X-Frame-Options", "SAMEORIGIN");
        headers.set("Referrer-Policy", "no-referrer");
        return new Response(assetRes.body, { status: assetRes.status, headers });
      }

      // Final SPA fallback: any path without a file extension is an app route.
      if (!path.includes(".")) {
        const indexReq = new Request(new URL("/index.html", request.url), request);
        const indexRes = await env.ASSETS.fetch(indexReq);
        if (indexRes.status !== 404) {
          const h2 = new Headers(indexRes.headers);
          h2.set("X-Content-Type-Options", "nosniff");
          return new Response(indexRes.body, { status: 200, headers: h2 });
        }
      }
      return assetRes;
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
