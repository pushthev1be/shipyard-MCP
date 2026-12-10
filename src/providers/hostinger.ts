import { credentials } from "../config.js";
import { request } from "../http.js";

const API = "https://developers.hostinger.com/api";

function call<T>(path: string, signal: AbortSignal, options: { method?: string; json?: unknown } = {}) {
  return request<T>("Hostinger", `${API}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${credentials("hostinger").HOSTINGER_API_TOKEN}` },
    signal
  });
}

function listDomains(signal: AbortSignal) {
  return call<{ domain: string | null; status: string }[]>("/domains/v1/portfolio", signal);
}

export async function whoami(signal: AbortSignal): Promise<string> {
  const domains = await listDomains(signal);
  return `${domains.length} domain(s) in the account`;
}

export async function ownsDomain(zone: string, signal: AbortSignal): Promise<boolean> {
  const domains = await listDomains(signal);
  return domains.some(entry => entry.domain === zone);
}

export interface DnsRecord {
  name: string;
  type: "A" | "CNAME" | "TXT";
  content: string;
}

// overwrite=true replaces only records with the same name and type; the rest of the zone is kept.
export async function upsertRecords(zone: string, records: DnsRecord[], signal: AbortSignal): Promise<void> {
  await call(`/dns/v1/zones/${zone}`, signal, {
    method: "PUT",
    json: {
      overwrite: true,
      zone: records.map(record => ({ name: record.name, type: record.type, ttl: 300, records: [{ content: record.content }] }))
    }
  });
}
