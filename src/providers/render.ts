import { credentials } from "../config.js";
import { request } from "../http.js";

const API = "https://api.render.com/v1";

function call<T>(path: string, signal: AbortSignal, options: { method?: string; json?: unknown } = {}) {
  return request<T>("Render", `${API}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${credentials("render").RENDER_API_KEY}` },
    signal
  });
}

type Owners = { owner: { id: string; name: string } }[];

export async function whoami(signal: AbortSignal): Promise<string> {
  const owners = await call<Owners>("/owners?limit=20", signal);
  return `workspaces: ${owners.map(({ owner }) => `${owner.name} (${owner.id})`).join(", ")}`;
}

async function ownerId(signal: AbortSignal): Promise<string> {
  const pinned = credentials("render").RENDER_OWNER_ID;
  if (pinned) return pinned;
  const [first] = await call<Owners>("/owners?limit=1", signal);
  if (!first) throw new Error("This Render key sees no workspace. Create one at https://dashboard.render.com.");
  return first.owner.id;
}

export interface ServiceSettings {
  runtime: string;
  plan: string;
  build_command: string;
  start_command: string;
}

export async function createService(name: string, repo: string, branch: string, settings: ServiceSettings, signal: AbortSignal) {
  const created = await call<{ service: { id: string; serviceDetails?: { url?: string } } }>("/services", signal, {
    method: "POST",
    json: {
      type: "web_service",
      name,
      ownerId: await ownerId(signal),
      repo: `https://github.com/${repo}`,
      branch,
      serviceDetails: {
        runtime: settings.runtime,
        plan: settings.plan,
        envSpecificDetails: { buildCommand: settings.build_command, startCommand: settings.start_command }
      }
    }
  });
  const url = created.service.serviceDetails?.url ?? `https://${name}.onrender.com`;
  return { id: created.service.id, host: new URL(url).host };
}

export async function setEnv(serviceId: string, vars: Record<string, string>, signal: AbortSignal): Promise<void> {
  for (const [key, value] of Object.entries(vars)) {
    await call(`/services/${serviceId}/env-vars/${encodeURIComponent(key)}`, signal, { method: "PUT", json: { value } });
  }
}

export async function deploy(serviceId: string, signal: AbortSignal): Promise<string> {
  const created = await call<{ id: string }>(`/services/${serviceId}/deploys`, signal, { method: "POST", json: {} });
  return created.id;
}

export function getDeploy(serviceId: string, deployId: string, signal: AbortSignal) {
  return call<{ status: string }>(`/services/${serviceId}/deploys/${deployId}`, signal);
}

export async function addDomain(serviceId: string, domain: string, signal: AbortSignal): Promise<void> {
  await call(`/services/${serviceId}/custom-domains`, signal, { method: "POST", json: { name: domain } });
}

// Render's documented targets: its load balancer IP at the apex, the onrender.com host for subdomains.
export function dnsTarget(isApex: boolean, host: string): { type: "A" | "CNAME"; content: string } {
  return isApex ? { type: "A", content: "216.24.57.1" } : { type: "CNAME", content: `${host}.` };
}
