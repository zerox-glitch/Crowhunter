import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

dotenv.config({ path: path.resolve(serverRoot, "../.env") });
dotenv.config({ path: path.resolve(serverRoot, ".env") });

function bool(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function resolveFromServer(value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(serverRoot, value);
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  host: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3001),
  appBaseUrl: (process.env.APP_BASE_URL ?? "http://localhost:3001").replace(/\/$/, ""),
  frontendBaseUrl: (
    process.env.FRONTEND_BASE_URL ??
    (process.env.NODE_ENV === "production"
      ? process.env.APP_BASE_URL ?? "http://localhost:3001"
      : "http://localhost:5173")
  ).replace(/\/$/, ""),
  googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() ?? "",
  googleRedirectUri:
    process.env.GOOGLE_REDIRECT_URI?.trim() ||
    `${(process.env.APP_BASE_URL ?? "http://localhost:3001").replace(/\/$/, "")}/api/auth/callback`,
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY?.trim() ?? "",
  adminToken: process.env.ADMIN_TOKEN?.trim() ?? "",
  appMode: process.env.APP_MODE === "production" ? "production" : "test",
  allowTestEvents: bool(process.env.ALLOW_TEST_EVENTS),
  databasePath: resolveFromServer(process.env.DATABASE_PATH ?? "./data/crow-hunter.sqlite"),
  uploadDir: resolveFromServer(process.env.UPLOAD_DIR ?? "./uploads"),
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  logLevel: process.env.LOG_LEVEL ?? "info",
  serverRoot
} as const;

export const oauthConfigured = Boolean(config.googleClientId && config.googleClientSecret);
