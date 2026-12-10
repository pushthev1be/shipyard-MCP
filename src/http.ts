import { createPrivateKey, sign } from "node:crypto";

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
    response = await fetch(url, {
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
