import { readFileSync } from "node:fs";
import { credentials } from "../config.js";
import { request, signJwt } from "../http.js";

const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const UPLOAD_API = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
}

let cached: { token: string; expiresAt: number } | undefined;

function serviceAccount(): ServiceAccount {
  return JSON.parse(readFileSync(credentials("play").GOOGLE_PLAY_SERVICE_ACCOUNT_PATH, "utf8")) as ServiceAccount;
}

// Service-account JWT exchanged for an OAuth access token limited to the Android Publisher scope.
async function accessToken(signal: AbortSignal): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const account = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt(
    "RS256",
    {},
    { iss: account.client_email, scope: SCOPE, aud: account.token_uri, iat: now, exp: now + 3600 },
    account.private_key
  );
  const result = await request<{ access_token: string; expires_in: number }>("Google OAuth", account.token_uri, {
    method: "POST",
    form: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal
  });
  cached = { token: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 };
  return cached.token;
}

async function call<T>(url: string, signal: AbortSignal, options: { method?: string; json?: unknown; body?: Uint8Array; headers?: Record<string, string> } = {}) {
  const token = await accessToken(signal);
  return request<T>("Google Play", url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal,
    timeoutMs: 600_000
  });
}

export async function whoami(signal: AbortSignal): Promise<string> {
  await accessToken(signal);
  return `service account ${serviceAccount().client_email} authenticated`;
}

// Opens and deletes an edit: proves the app exists and the service account may release it. Returns how many
// bundles the app has, since Google takes the first one only through Play Console.
export async function checkAccess(packageName: string, signal: AbortSignal): Promise<number> {
  const edit = await call<{ id: string }>(`${API}/${packageName}/edits`, signal, { method: "POST", json: {} });
  try {
    const { bundles } = await call<{ bundles?: unknown[] }>(`${API}/${packageName}/edits/${edit.id}/bundles`, signal);
    return bundles?.length ?? 0;
  } finally {
    await call(`${API}/${packageName}/edits/${edit.id}`, signal, { method: "DELETE" });
  }
}

export async function release(packageName: string, aabPath: string, track: string, status: string, signal: AbortSignal): Promise<number> {
  const base = `${API}/${packageName}/edits`;
  const edit = await call<{ id: string }>(base, signal, { method: "POST", json: {} });
  const bundle = await call<{ versionCode: number }>(`${UPLOAD_API}/${packageName}/edits/${edit.id}/bundles?uploadType=media`, signal, {
    method: "POST",
    body: readFileSync(aabPath),
    headers: { "Content-Type": "application/octet-stream" }
  });
  await call(`${base}/${edit.id}/tracks/${track}`, signal, {
    method: "PUT",
    json: { track, releases: [{ status, versionCodes: [String(bundle.versionCode)] }] }
  });
  await call(`${base}/${edit.id}:commit`, signal, { method: "POST" });
  return bundle.versionCode;
}
