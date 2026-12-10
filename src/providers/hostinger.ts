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

export type RecordType = "A" | "AAAA" | "CNAME";

// Contents of the address records with this name, by type.
export async function getRecords(zone: string, name: string, signal: AbortSignal): Promise<Partial<Record<RecordType, string[]>>> {
  const records = await call<{ name: string; type: string; records: { content: string }[] }[]>(`/dns/v1/zones/${zone}`, signal);
  const byType: Partial<Record<RecordType, string[]>> = {};
  for (const record of records) {
    if (record.name !== name || !["A", "AAAA", "CNAME"].includes(record.type)) continue;
    (byType[record.type as RecordType] ??= []).push(...record.records.map(entry => entry.content));
  }
  return byType;
}

// overwrite=true replaces only records with the same name and type; the rest of the zone is kept.
export async function setRecord(zone: string, name: string, type: RecordType, contents: string[], signal: AbortSignal): Promise<void> {
  await call(`/dns/v1/zones/${zone}`, signal, {
    method: "PUT",
    json: { overwrite: true, zone: [{ name, type, ttl: 300, records: contents.map(content => ({ content })) }] }
  });
}

export async function deleteRecord(zone: string, name: string, type: RecordType, signal: AbortSignal): Promise<void> {
  await call(`/dns/v1/zones/${zone}`, signal, { method: "DELETE", json: { filters: [{ name, type }] } });
}
