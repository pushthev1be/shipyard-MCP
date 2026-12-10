import { createPrivateKey, sign } from "node:crypto";

// Thrown by a step whose work is under way elsewhere (a build, DNS); it runs again on the next advance.
export class NotReady extends Error {}

// Thrown when the person has to do something first (grant access, create a group); the step waits and
// checks again on every advance, so nobody has to report it done.
export class NeedsPerson extends Error {}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Test seam for the smoke test: SHIPYARD_TEST_API_BASE, when it is a loopback address, sends every
// request to a local mock instead of the real host. Anything else is ignored, so tokens never leave for it.
export function endpoint(url: string): string {
  const base = process.env.SHIPYARD_TEST_API_BASE;
  return base && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base) ? url.replace(/^https:\/\//, `${base}/`) : url;
}

export class ApiError extends Error {
  constructor(provider: string, readonly status: number, body: string) {
    super(`${provider} returned HTTP ${status}: ${hint(status)}${body.slice(0, 400)}`);
  }
}

function hint(status: number): string {
  switch (status) {
    case 401:
      return "the credential was rejected; check it, then run shipyard_status. ";
    case 403:
      return "the credential lacks permission for this action; shipyard_status lists the scope it needs. ";
    case 429:
      return "rate limited; wait a minute and retry. ";
    default:
      return "";
  }
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: URLSearchParams;
  body?: Uint8Array;
  signal: AbortSignal;
  timeoutMs?: number;
}

export async function request<T>(provider: string, url: string, options: RequestOptions): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "shipyard-mcp-server", ...options.headers };
  let body: string | Uint8Array | undefined = options.body;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = options.form.toString();
  }

  const timeoutMs = options.timeoutMs ?? 60_000;
  let response: Response;
  try {
    response = await fetch(endpoint(url), {
      method: options.method ?? "GET",
      headers,
      body,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error(`${provider} did not respond within ${timeoutMs / 1000} seconds. Try again.`);
    }
    throw error;
  }

  const text = await response.text();
  if (!response.ok) throw new ApiError(provider, response.status, text);
  return (text ? JSON.parse(text) : undefined) as T;
}

export function signJwt(alg: "ES256" | "RS256", header: Record<string, unknown>, payload: Record<string, unknown>, pem: string): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg, typ: "JWT", ...header })}.${encode(payload)}`;
  // ES256 JWTs need the raw r||s signature, not DER; the option is ignored for RSA keys
  const signature = sign("sha256", Buffer.from(input), { key: createPrivateKey(pem), dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
}
