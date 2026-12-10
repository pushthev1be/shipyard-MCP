import { credentials } from "../config.js";
import { request } from "../http.js";

const API = "https://api.github.com";

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${credentials("github").GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

export async function whoami(signal: AbortSignal): Promise<string> {
  const user = await request<{ login: string }>("GitHub", `${API}/user`, { headers: headers(), signal });
  return `signed in as ${user.login}`;
}

export function getRepo(repo: string, signal: AbortSignal) {
  return request<{ default_branch: string; private: boolean; html_url: string }>("GitHub", `${API}/repos/${repo}`, {
    headers: headers(),
    signal
  });
}
