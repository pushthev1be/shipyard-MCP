import { credentials } from "../config.js";
import { request } from "../http.js";

const API = "https://api.stripe.com/v1";

function key(): string {
  return credentials("stripe").STRIPE_API_KEY;
}

export function isLive(): boolean {
  return key().includes("_live_");
}

export async function whoami(signal: AbortSignal): Promise<string> {
  await request("Stripe", `${API}/webhook_endpoints?limit=1`, { headers: { Authorization: `Bearer ${key()}` }, signal });
  return `${isLive() ? "LIVE" : "test"} mode key can manage webhook endpoints`;
}

export async function createWebhook(url: string, events: string[], signal: AbortSignal) {
  const form = new URLSearchParams({ url, description: "Created by shipyard-mcp-server" });
  for (const event of events) form.append("enabled_events[]", event);
  return request<{ id: string; secret: string }>("Stripe", `${API}/webhook_endpoints`, {
    method: "POST",
    form,
    headers: { Authorization: `Bearer ${key()}` },
    signal
  });
}

export async function findWebhook(url: string, signal: AbortSignal): Promise<string | undefined> {
  const list = await request<{ data: { id: string; url: string }[] }>("Stripe", `${API}/webhook_endpoints?limit=100`, {
    headers: { Authorization: `Bearer ${key()}` },
    signal
  });
  return list.data.find(endpoint => endpoint.url === url)?.id;
}

export async function deleteWebhook(id: string, signal: AbortSignal): Promise<void> {
  await request("Stripe", `${API}/webhook_endpoints/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${key()}` }, signal });
}

export function getWebhook(id: string, signal: AbortSignal) {
  return request<{ status: string; url: string }>("Stripe", `${API}/webhook_endpoints/${id}`, {
    headers: { Authorization: `Bearer ${key()}` },
    signal
  });
}
