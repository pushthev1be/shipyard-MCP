import { credentials } from "../config.js";
import { request } from "../http.js";

const API = "https://codemagic.io/api/v3";

function call<T>(path: string, signal: AbortSignal, options: { method?: string; json?: unknown } = {}) {
  return request<T>("Codemagic", `${API}${path}`, {
    ...options,
    headers: { "x-auth-token": credentials("codemagic").CODEMAGIC_API_TOKEN },
    signal
  });
}

export async function whoami(signal: AbortSignal): Promise<string> {
  const { data } = await call<{ data: { name: string; email: string } }>("/user", signal);
  return `signed in as ${data.name}`;
}

export async function getApp(appId: string, signal: AbortSignal) {
  const { data } = await call<{ data: { name: string; repository: unknown } }>(`/apps/${appId}`, signal);
  return data;
}

export async function startBuild(appId: string, workflowId: string, branch: string, signal: AbortSignal): Promise<string> {
  const { data } = await call<{ data: { id: string } }>(`/apps/${appId}/builds`, signal, {
    method: "POST",
    json: { workflow_id: workflowId, branch }
  });
  return data.id;
}

export async function getBuild(buildId: string, signal: AbortSignal) {
  const { data } = await call<{
    data: { status: string; failure_message: string | null; app_store_connect_status?: string | null };
  }>(`/builds/${buildId}`, signal);
  return data;
}

// Codemagic's terminal states; anything else means the build is still in progress.
export const SUCCEEDED = "finished";
export const FAILED = new Set(["failed", "canceled", "timeout", "skipped"]);
