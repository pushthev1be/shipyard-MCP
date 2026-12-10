import { readFileSync } from "node:fs";
import { credentials } from "../config.js";
import { NeedsPerson, request, signJwt } from "../http.js";

const API = "https://api.appstoreconnect.apple.com/v1";

// App Store Connect accepts ES256 JWTs that live at most 20 minutes; sign a fresh one per call.
function token(): string {
  const creds = credentials("appstore");
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    "ES256",
    { kid: creds.ASC_KEY_ID },
    { iss: creds.ASC_ISSUER_ID, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" },
    readFileSync(creds.ASC_PRIVATE_KEY_PATH, "utf8")
  );
}

function call<T>(path: string, signal: AbortSignal, options: { method?: string; json?: unknown } = {}) {
  return request<T>("App Store Connect", `${API}${path}`, { ...options, headers: { Authorization: `Bearer ${token()}` }, signal });
}

type List<A> = { data: { id: string; attributes: A }[] };

export async function whoami(signal: AbortSignal): Promise<string> {
  const apps = await call<List<{ name: string }>>("/apps?limit=200&fields[apps]=name", signal);
  return `key works; ${apps.data.length} app(s) visible`;
}

export async function findBundleId(identifier: string, signal: AbortSignal): Promise<string | undefined> {
  const found = await call<List<{ identifier: string }>>(`/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}`, signal);
  // The filter matches prefixes too, so compare exactly
  return found.data.find(entry => entry.attributes.identifier === identifier)?.id;
}

export async function registerBundleId(identifier: string, name: string, signal: AbortSignal): Promise<string> {
  const created = await call<{ data: { id: string } }>("/bundleIds", signal, {
    method: "POST",
    json: { data: { type: "bundleIds", attributes: { identifier, name, platform: "IOS" } } }
  });
  return created.data.id;
}

export async function deleteBundleId(id: string, signal: AbortSignal): Promise<void> {
  await call(`/bundleIds/${id}`, signal, { method: "DELETE" });
}

export async function findApp(bundleId: string, signal: AbortSignal): Promise<string | undefined> {
  const apps = await call<List<unknown>>(`/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`, signal);
  return apps.data[0]?.id;
}

export async function latestBuild(appId: string, signal: AbortSignal) {
  const builds = await call<List<{ version: string; processingState: string }>>(
    `/builds?filter[app]=${appId}&sort=-uploadedDate&limit=1`,
    signal
  );
  const build = builds.data[0];
  return build && { id: build.id, version: build.attributes.version, state: build.attributes.processingState };
}

// Returns the group's ID.
export async function addToBetaGroup(appId: string, groupName: string, buildId: string, signal: AbortSignal): Promise<string> {
  const groups = await call<List<{ name: string }>>(`/betaGroups?filter[app]=${appId}`, signal);
  const group = groups.data.find(entry => entry.attributes.name === groupName);
  if (!group) {
    const names = groups.data.map(entry => entry.attributes.name).join(", ") || "none";
    throw new NeedsPerson(`No TestFlight group named "${groupName}" yet (existing: ${names}). Create it in App Store Connect → TestFlight.`);
  }
  await call(`/betaGroups/${group.id}/relationships/builds`, signal, {
    method: "POST",
    json: { data: [{ type: "builds", id: buildId }] }
  });
  return group.id;
}

export async function removeFromBetaGroup(groupId: string, buildId: string, signal: AbortSignal): Promise<void> {
  await call(`/betaGroups/${groupId}/relationships/builds`, signal, { method: "DELETE", json: { data: [{ type: "builds", id: buildId }] } });
}
