import { credentials } from "../config.js";
import { ApiError, request } from "../http.js";

const API = "https://api.vercel.com";

function call<T>(path: string, signal: AbortSignal, options: { method?: string; json?: unknown; query?: Record<string, string> } = {}) {
  const creds = credentials("vercel");
  const url = new URL(path, API);
  if (creds.VERCEL_TEAM_ID) url.searchParams.set("teamId", creds.VERCEL_TEAM_ID);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
  return request<T>("Vercel", url.href, {
    method: options.method,
    json: options.json,
    headers: { Authorization: `Bearer ${creds.VERCEL_TOKEN}` },
    signal
  });
}

export async function whoami(signal: AbortSignal): Promise<string> {
  const { user } = await call<{ user: { username: string } }>("/v2/user", signal);
  return `signed in as ${user.username}`;
}

async function found<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

export async function findProject(name: string, signal: AbortSignal): Promise<string | undefined> {
  return (await found(call<{ id: string }>(`/v9/projects/${encodeURIComponent(name)}`, signal)))?.id;
}

// Creates a project linked to the GitHub repo. A name taken since planning is an error, not a silent reuse:
// the plan was approved as a new project, and deploying to someone's existing one needs its own yes.
export async function createProject(name: string, repo: string, signal: AbortSignal): Promise<string> {
  try {
    const project = await call<{ id: string }>("/v11/projects", signal, {
      method: "POST",
      json: { name, gitRepository: { type: "github", repo } }
    });
    return project.id;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) throw new Error(`a Vercel project named "${name}" appeared after planning; plan again`);
    throw error;
  }
}

export async function deleteProject(projectId: string, signal: AbortSignal): Promise<void> {
  await call(`/v9/projects/${projectId}`, signal, { method: "DELETE" });
}

export async function setEnv(projectId: string, vars: Record<string, string>, signal: AbortSignal): Promise<void> {
  const body = Object.entries(vars).map(([key, value]) => ({ key, value, type: "encrypted", target: ["production", "preview"] }));
  await call(`/v10/projects/${projectId}/env`, signal, { method: "POST", json: body, query: { upsert: "true" } });
}

export async function deploy(name: string, projectId: string, repo: string, ref: string, signal: AbortSignal): Promise<string> {
  const [org, repoName] = repo.split("/");
  const deployment = await call<{ id: string }>("/v13/deployments", signal, {
    method: "POST",
    json: { name, project: projectId, target: "production", gitSource: { type: "github", org, repo: repoName, ref } }
  });
  return deployment.id;
}

export function getDeployment(id: string, signal: AbortSignal) {
  return call<{ readyState: string; url: string; alias?: string[] }>(`/v13/deployments/${id}`, signal);
}

export async function hasDomain(projectId: string, domain: string, signal: AbortSignal): Promise<boolean> {
  return Boolean(await found(call(`/v9/projects/${projectId}/domains/${domain}`, signal)));
}

// Returns false when the domain was already on the project.
export async function addDomain(projectId: string, domain: string, signal: AbortSignal): Promise<boolean> {
  try {
    await call(`/v10/projects/${projectId}/domains`, signal, { method: "POST", json: { name: domain } });
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return false;
    throw error;
  }
}

export async function removeDomain(projectId: string, domain: string, signal: AbortSignal): Promise<void> {
  await call(`/v9/projects/${projectId}/domains/${domain}`, signal, { method: "DELETE" });
}

// Vercel's documented targets: an A record at the apex, a CNAME for subdomains.
export function dnsTarget(isApex: boolean): { type: "A" | "CNAME"; content: string } {
  return isApex ? { type: "A", content: "76.76.21.21" } : { type: "CNAME", content: "cname.vercel-dns.com." };
}
