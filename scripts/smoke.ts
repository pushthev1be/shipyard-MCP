/**
 * Self-check without real credentials. Part 1 runs the built server with nothing connected. Part 2 points it at
 * a local stand-in for GitHub, Vercel, Hostinger and Stripe and walks whole plans: one approval, a hand-off that
 * checks itself, confirm steps, DNS that changed after planning, a restart, and a rollback.
 * Run with: npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const stateDir = mkdtempSync(join(tmpdir(), "shipyard-smoke-"));

async function connect(env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "smoke-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...getDefaultEnvironment(), SHIPYARD_STATE_DIR: stateDir, ...env } })
  );
  return client;
}

type Result = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (result: Result) => (result.content as { type: string; text: string }[]).map(part => part.text).join("\n");
const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

// ── Part 1: nothing connected ────────────────────────────────────────────────────────────────────────────────
{
  // A fake Stripe key gets a real 401 from Stripe; every other provider stays unconnected
  const client = await connect({ STRIPE_API_KEY: "sk_test_shipyard_smoke" });

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    "shipyard_advance",
    "shipyard_apply_step",
    "shipyard_approve_plan",
    "shipyard_complete_handoff",
    "shipyard_get_plan",
    "shipyard_plan_deploy",
    "shipyard_rollback",
    "shipyard_status",
    "shipyard_verify"
  ]);

  const status = textOf(await call(client, "shipyard_status"));
  assert.match(status, /✗ GitHub: not connected/);
  assert.match(status, /✗ Stripe: Stripe returned HTTP 401: the credential was rejected/);
  assert.match(status, /✗ Codemagic: not connected\. Set CODEMAGIC_API_TOKEN/);

  // Preflight reports everything that would stop the deploy, before anything is approved
  const planned = await call(client, "shipyard_plan_deploy", {
    app_name: "smoke-app",
    repo: "octocat/Hello-World",
    web: { host: "vercel", domain: "app.example.com", env: { NODE_ENV: "production" } },
    stripe: { events: ["checkout.session.completed"] },
    ios: { bundle_id: "com.example.smoke", app_name: "Smoke", project_dir: ".", testflight_group: "Internal" },
    android: { package_name: "com.example.smoke", aab_path: "package.json" }
  });
  assert.ok(!planned.isError, textOf(planned));
  const planText = textOf(planned);
  const planId = planText.match(/plan_id: "([0-9a-f]{8})"/)?.[1];
  assert.ok(planId, "plan id missing");
  assert.match(planText, /Can't run this plan/);
  assert.match(planText, /✗ GitHub: GitHub is not connected: set GITHUB_TOKEN/);
  assert.match(planText, /✗ Stripe: Stripe returned HTTP 401/);
  for (const line of ["vercel.create [plan]", "vercel.env [auto]", "vercel.redeploy [auto]", "xtool.build [plan]", "appstore.upload [handoff]", "play.release [plan]", "shipyard.verify [auto]"]) {
    assert.ok(planText.includes(line), `plan lacks ${line}`);
  }
  assert.ok(!planText.includes("github_access"), "repo access is asked for only when a host lacks it");

  // A blocked plan can't be approved or advanced
  assert.match(textOf(await call(client, "shipyard_advance", { plan_id: planId })), /^Can't run this plan/);
  const refused = await call(client, "shipyard_approve_plan", { plan_id: planId, approval_code: "anything" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /Can't run this plan/);

  // Codemagic builds replace the manual iOS upload and the local Play release
  const cmText = textOf(
    await call(client, "shipyard_plan_deploy", {
      app_name: "cm-app",
      repo: "octocat/Hello-World",
      codemagic: { app_id: "60a0b1c2d3e4f56789abcdef" },
      ios: { bundle_id: "com.example.cm", app_name: "CM", testflight_group: "Internal", build_with: "codemagic", codemagic_workflow: "ios-release" },
      android: { package_name: "com.example.cm", build_with: "codemagic", codemagic_workflow: "android-release", track: "production" }
    })
  );
  for (const step of ["codemagic.app [handoff]", "codemagic.ios_build [plan]", "codemagic.ios_done [auto]", "appstore.processed", "codemagic.android_build [plan]", "codemagic.android_done"]) {
    assert.ok(cmText.includes(step), `codemagic plan lacks ${step}`);
  }
  for (const step of ["xtool.build", "appstore.upload", "play.release"]) assert.ok(!cmText.includes(step), `codemagic plan should not have ${step}`);
  assert.equal((cmText.match(/codemagic\.app /g) ?? []).length, 1, "one shared Codemagic setup step");
  assert.match(cmText, /✗ Codemagic: Codemagic is not connected/);

  // A local release to the production track needs its own yes
  const prod = textOf(
    await call(client, "shipyard_plan_deploy", { app_name: "prod-app", repo: "a/b", android: { package_name: "com.example.prod", aab_path: "package.json", track: "production" } })
  );
  assert.match(prod, /play\.release \[confirm\]/);

  const cmMissing = await call(client, "shipyard_plan_deploy", {
    app_name: "x-app",
    repo: "a/b",
    ios: { bundle_id: "a.b", app_name: "X", testflight_group: "T", build_with: "codemagic" }
  });
  assert.match(textOf(cmMissing), /ios\.codemagic_workflow and codemagic\.app_id are required/);

  // Invalid specs come back as tool errors the model can read
  const noWeb = await call(client, "shipyard_plan_deploy", { app_name: "x-app", repo: "a/b", stripe: { events: ["charge.succeeded"] } });
  assert.equal(noWeb.isError, true);
  const noRenderSettings = await call(client, "shipyard_plan_deploy", { app_name: "x-app", repo: "a/b", web: { host: "render" } });
  assert.match(textOf(noRenderSettings), /web\.render .* is required/);

  await client.close();
}

// ── Part 2: a local stand-in for the providers ───────────────────────────────────────────────────────────────
const SECRET = "whsec_smoke_secret_value";
type DnsRecord = { name: string; type: string; records: { content: string }[] };
const mock = {
  gitAccess: true,
  project: undefined as string | undefined,
  domains: [] as string[],
  dns: [] as DnsRecord[],
  webhooks: [] as { id: string; url: string }[],
  calls: [] as string[]
};

const api = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const route = `${req.method} ${new URL(req.url!, "http://mock").pathname}`;
  mock.calls.push(`${route} ${body}`);
  const send = (status: number, json: unknown = {}) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  };
  const json = () => JSON.parse(body);
  const hostinger = "/developers.hostinger.com/api";
  const hook = mock.webhooks.find(entry => route.endsWith(`/${entry.id}`));

  if (route === "GET /api.github.com/repos/octo/web-app") return send(200, { default_branch: "main", private: false, html_url: "https://github.com/octo/web-app" });
  if (route === "GET /api.vercel.com/v9/projects/web-app") return mock.project ? send(200, { id: mock.project }) : send(404, { error: { code: "not_found" } });
  if (route === "POST /api.vercel.com/v11/projects") {
    if (!mock.gitAccess) return send(400, { error: { message: "To link a GitHub repository, you need to install the GitHub integration first." } });
    mock.project = "prj_1";
    return send(200, { id: "prj_1" });
  }
  if (route === "DELETE /api.vercel.com/v9/projects/prj_1") return (mock.project = undefined), send(200);
  if (route === "POST /api.vercel.com/v10/projects/prj_1/env") return send(200);
  if (route === "POST /api.vercel.com/v13/deployments") return send(200, { id: `dpl_${mock.calls.length}` });
  if (route.startsWith("GET /api.vercel.com/v13/deployments/")) return send(200, { readyState: "READY", url: "web-app-x1.vercel.app", alias: ["web-app.vercel.app"] });
  if (route === "GET /api.vercel.com/v9/projects/prj_1/domains/app.example.com") return mock.domains.length ? send(200, { name: "app.example.com" }) : send(404);
  if (route === "POST /api.vercel.com/v10/projects/prj_1/domains") return mock.domains.push(json().name), send(200);
  if (route === "DELETE /api.vercel.com/v9/projects/prj_1/domains/app.example.com") return (mock.domains = []), send(200);
  if (route === `GET ${hostinger}/domains/v1/portfolio`) return send(200, [{ domain: "example.com", status: "active" }]);
  if (route === `GET ${hostinger}/dns/v1/zones/example.com`) return send(200, mock.dns);
  if (route === `PUT ${hostinger}/dns/v1/zones/example.com`) {
    for (const { name, type, records } of json().zone as DnsRecord[]) {
      mock.dns = [...mock.dns.filter(record => record.name !== name || record.type !== type), { name, type, records }];
    }
    return send(200);
  }
  if (route === `DELETE ${hostinger}/dns/v1/zones/example.com`) {
    for (const { name, type } of json().filters as DnsRecord[]) mock.dns = mock.dns.filter(record => record.name !== name || record.type !== type);
    return send(200);
  }
  if (route === "GET /api.stripe.com/v1/webhook_endpoints") return send(200, { data: mock.webhooks });
  if (route === "POST /api.stripe.com/v1/webhook_endpoints") {
    const created = { id: `we_${mock.webhooks.length + 1}`, url: new URLSearchParams(body).get("url")! };
    mock.webhooks.push(created);
    return send(200, { ...created, secret: SECRET });
  }
  if (route.startsWith("GET /api.stripe.com/v1/webhook_endpoints/") && hook) return send(200, { ...hook, status: "enabled" });
  if (route.startsWith("DELETE /api.stripe.com/v1/webhook_endpoints/") && hook) return (mock.webhooks = mock.webhooks.filter(entry => entry !== hook)), send(200);
  if (route === "GET /app.example.com/" || route === "GET /web-app.vercel.app/") return send(200);
  return send(404, { error: `no mock route for ${route}` });
});
await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));

const mockEnv = {
  SHIPYARD_TEST_API_BASE: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
  GITHUB_TOKEN: "smoke",
  VERCEL_TOKEN: "smoke",
  HOSTINGER_API_TOKEN: "smoke",
  STRIPE_API_KEY: "sk_test_smoke"
};
const spec = {
  app_name: "web-app",
  repo: "octo/web-app",
  web: { host: "vercel", domain: "app.example.com", env: { NODE_ENV: "production" } },
  stripe: { events: ["checkout.session.completed"] }
};
const writes = () => mock.calls.filter(entry => !entry.startsWith("GET"));
const routesOf = (entries: string[]) => entries.map(entry => entry.split(" ").slice(0, 2).join(" "));

async function plan(client: Client) {
  const shown = textOf(await call(client, "shipyard_plan_deploy", spec));
  const id = shown.match(/plan_id: "([0-9a-f]{8})"/)?.[1];
  const code = shown.match(/Approval code: (\w+)/)?.[1];
  assert.ok(id && code, shown);
  return { shown, id, code };
}

// A new app: one approval runs it all; the repo-access hand-off appears only when Vercel can't read the repo
{
  mock.gitAccess = false;
  const client = await connect(mockEnv);
  const fresh = await plan(client);
  for (const line of ["vercel.create [plan]", "vercel.env [auto]", "vercel.deploy [plan]", "vercel.domain [plan]", "hostinger.dns [plan]", "stripe.webhook [plan]", "vercel.redeploy [auto]"]) {
    assert.ok(fresh.shown.includes(line), `plan lacks ${line}`);
  }
  assert.ok(!fresh.shown.includes("[confirm]"), "a new app in Stripe test mode needs no confirm step");
  assert.equal(writes().length, 0, "planning only reads");

  await call(client, "shipyard_advance", { plan_id: fresh.id });
  const wrongCode = await call(client, "shipyard_approve_plan", { plan_id: fresh.id, approval_code: "0000000000" });
  assert.equal(wrongCode.isError, true);
  assert.equal(writes().length, 0, "nothing changes before the plan is approved");

  const approved = textOf(await call(client, "shipyard_approve_plan", { plan_id: fresh.id, approval_code: fresh.code }));
  assert.match(approved, /⏸ vercel\.create: waiting on the person: Give Vercel's GitHub app access/);

  // The person grants access; the next advance notices by itself and finishes the deploy
  mock.gitAccess = true;
  const finished = textOf(await call(client, "shipyard_advance", { plan_id: fresh.id }));
  assert.match(finished, /All steps done\./);
  assert.ok(!finished.includes(SECRET), "the signing secret never appears in a response");
  assert.ok(
    mock.calls.some(entry => entry.startsWith("POST /api.vercel.com/v10/projects/prj_1/env") && entry.includes(SECRET)),
    "the signing secret went straight to Vercel"
  );
  assert.equal(routesOf(writes()).filter(route => route === "POST /api.vercel.com/v13/deployments").length, 2, "first deploy plus the redeploy with the secret");
  assert.deepEqual(mock.dns, [{ name: "app", type: "CNAME", records: [{ content: "cname.vercel-dns.com." }] }]);
  await client.close();

  // A restart keeps the plan, its approval and its progress, but not the secret
  const restarted = await connect(mockEnv);
  const reloaded = textOf(await call(restarted, "shipyard_get_plan", { plan_id: fresh.id }));
  assert.match(reloaded, /^# Plan .*\n\nApproved\./);
  assert.match(reloaded, /✓ stripe\.webhook/);
  assert.ok(!readFileSync(join(stateDir, `${fresh.id}.json`), "utf8").includes(SECRET), "the saved plan holds no secret");
  const verified = textOf(await call(restarted, "shipyard_verify", { plan_id: fresh.id }));
  assert.match(verified, /✓ https:\/\/app\.example\.com\/ answered HTTP 200/);
  assert.match(verified, /✓ Stripe webhook https:\/\/app\.example\.com\/api\/stripe\/webhook is enabled/);

  // Rollback describes first, then undoes newest first
  const before = writes().length;
  assert.match(textOf(await call(restarted, "shipyard_rollback", { plan_id: fresh.id })), /^ROLLBACK of plan/);
  assert.equal(writes().length, before, "describing a rollback changes nothing");
  assert.match(textOf(await call(restarted, "shipyard_rollback", { plan_id: fresh.id, confirm: true })), /Rolled back\./);
  assert.deepEqual(routesOf(writes().slice(before)), [
    "DELETE /api.stripe.com/v1/webhook_endpoints/we_1",
    "DELETE /developers.hostinger.com/api/dns/v1/zones/example.com",
    "DELETE /api.vercel.com/v9/projects/prj_1/domains/app.example.com",
    "DELETE /api.vercel.com/v9/projects/prj_1"
  ]);
  assert.deepEqual([mock.project, mock.domains, mock.dns, mock.webhooks], [undefined, [], [], []]);
  assert.match(textOf(await call(restarted, "shipyard_get_plan", { plan_id: fresh.id })), /Approval code:/);
  await restarted.close();
}

// A live app: replacing the site and its DNS each needs its own yes, which can come with the plan approval
{
  const live = () => {
    Object.assign(mock, {
      project: "prj_1",
      domains: ["app.example.com"],
      dns: [{ name: "app", type: "CNAME", records: [{ content: "old-host.example.net." }] }],
      webhooks: [{ id: "we_9", url: "https://app.example.com/api/stripe/webhook" }]
    });
  };
  live();
  const client = await connect(mockEnv);
  const update = await plan(client);
  for (const line of ["vercel.update [confirm]", "hostinger.dns [confirm]", "✓ vercel.domain", "✓ stripe.webhook"]) assert.ok(update.shown.includes(line), `plan lacks ${line}`);
  for (const step of ["vercel.create", "vercel.redeploy"]) assert.ok(!update.shown.includes(step), `an existing app needs no ${step}`);

  const before = writes().length;
  const planOnly = textOf(await call(client, "shipyard_approve_plan", { plan_id: update.id, approval_code: update.code }));
  assert.match(planOnly, /Needs its own yes: vercel\.update/);
  assert.equal(writes().length, before, "the plan approval alone doesn't touch the live site");
  assert.match(textOf(await call(client, "shipyard_apply_step", { plan_id: update.id, step_id: "hostinger.dns" })), /^NEEDS ITS OWN YES/);
  const notConfirm = await call(client, "shipyard_approve_plan", { plan_id: update.id, approval_code: update.code, also_confirm: ["shipyard.verify"] });
  assert.match(textOf(notConfirm), /shipyard\.verify is not a confirm step/);

  // DNS that changed after planning is never overwritten
  const drifted = await plan(client);
  mock.dns[0].records = [{ content: "someone-else.example.net." }];
  const driftRun = textOf(await call(client, "shipyard_approve_plan", { plan_id: drifted.id, approval_code: drifted.code, also_confirm: ["vercel.update", "hostinger.dns"] }));
  assert.match(driftRun, /✗ hostinger\.dns failed: the CNAME record "app" changed after planning/);
  assert.equal(mock.dns[0].records[0].content, "someone-else.example.net.");

  // One answer covers the plan and both live changes
  live();
  const both = await plan(client);
  const done = textOf(await call(client, "shipyard_approve_plan", { plan_id: both.id, approval_code: both.code, also_confirm: ["vercel.update", "hostinger.dns"] }));
  assert.match(done, /All steps done\./);
  assert.equal(mock.dns[0].records[0].content, "cname.vercel-dns.com.");
  await client.close();
}

api.close();
rmSync(stateDir, { recursive: true, force: true });
console.error("Smoke test passed");
