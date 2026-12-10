/**
 * Self-check without real credentials: starts the built server, plans a full deploy and walks
 * the approval and handoff gates. Run with: npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    // A fake Stripe key exercises a real 401 from Stripe; every other provider stays unconnected
    env: { ...getDefaultEnvironment(), STRIPE_API_KEY: "sk_test_shipyard_smoke" }
  })
);

const textOf = (result: Awaited<ReturnType<typeof client.callTool>>) =>
  (result.content as { type: string; text: string }[]).map(part => part.text).join("\n");
const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

const { tools } = await client.listTools();
assert.deepEqual(tools.map(tool => tool.name).sort(), [
  "shipyard_advance",
  "shipyard_apply_step",
  "shipyard_complete_handoff",
  "shipyard_get_plan",
  "shipyard_plan_deploy",
  "shipyard_status",
  "shipyard_verify"
]);

const status = textOf(await call("shipyard_status"));
assert.match(status, /✗ GitHub: not connected/);
assert.match(status, /✗ Stripe: Stripe returned HTTP 401: the credential was rejected/);

const planned = await call("shipyard_plan_deploy", {
  app_name: "smoke-app",
  repo: "octocat/Hello-World",
  web: { host: "vercel", domain: "app.example.com", env: { NODE_ENV: "production" } },
  stripe: { events: ["checkout.session.completed"] },
  ios: { bundle_id: "com.example.smoke", app_name: "Smoke", project_dir: ".", testflight_group: "Internal" },
  android: { package_name: "com.example.smoke", aab_path: "app.aab" }
});
assert.ok(!planned.isError, textOf(planned));
const planText = textOf(planned);
const planId = planText.match(/plan_id "([^"]+)"/)?.[1];
assert.ok(planId, "plan id missing");
for (const step of ["github.repo", "vercel.github_access", "hostinger.dns", "stripe.webhook", "vercel.webhook_secret", "xtool.build", "appstore.upload", "play.release", "shipyard.verify"]) {
  assert.ok(planText.includes(step), `plan lacks ${step}`);
}

// The first automatic step needs GitHub, which is not connected: advance stops and says how to connect it
const advanced = textOf(await call("shipyard_advance", { plan_id: planId }));
assert.match(advanced, /github\.repo failed: GitHub is not connected: set GITHUB_TOKEN/);

// Approval gate: without confirm nothing runs
const approval = textOf(await call("shipyard_apply_step", { plan_id: planId, step_id: "appstore.bundle_id" }));
assert.match(approval, /^NEEDS APPROVAL/);

// Dependencies are enforced
const blocked = await call("shipyard_apply_step", { plan_id: planId, step_id: "vercel.deploy", confirm: true });
assert.equal(blocked.isError, true);
assert.match(textOf(blocked), /waits on vercel\.env/);

// Handoff: instructions first, then a check when the person reports it done
assert.match(textOf(await call("shipyard_apply_step", { plan_id: planId, step_id: "play.console" })), /^HANDOFF/);
const handoff = await call("shipyard_complete_handoff", { plan_id: planId, step_id: "play.console" });
assert.equal(handoff.isError, true);
assert.match(textOf(handoff), /Not done yet: .*Google Play is not connected/);
assert.match(textOf(await call("shipyard_get_plan", { plan_id: planId })), /⏸ play\.console \[handoff\]/);

// Codemagic builds replace the manual iOS upload and the local Play release
const cm = await call("shipyard_plan_deploy", {
  app_name: "cm-app",
  repo: "octocat/Hello-World",
  codemagic: { app_id: "60a0b1c2d3e4f56789abcdef" },
  ios: { bundle_id: "com.example.cm", app_name: "CM", testflight_group: "Internal", build_with: "codemagic", codemagic_workflow: "ios-release" },
  android: { package_name: "com.example.cm", build_with: "codemagic", codemagic_workflow: "android-release" }
});
assert.ok(!cm.isError, textOf(cm));
const cmText = textOf(cm);
for (const step of ["codemagic.app", "codemagic.ios_build", "codemagic.ios_done", "appstore.processed", "codemagic.android_build", "codemagic.android_done"]) {
  assert.ok(cmText.includes(step), `codemagic plan lacks ${step}`);
}
for (const step of ["xtool.build", "appstore.upload", "play.release"]) assert.ok(!cmText.includes(step), `codemagic plan should not have ${step}`);
assert.equal((cmText.match(/codemagic\.app /g) ?? []).length, 1, "one shared Codemagic setup step");
assert.match(cmText, /Not connected yet: .*Codemagic/);
assert.match(status, /✗ Codemagic: not connected\. Set CODEMAGIC_API_TOKEN/);

const cmMissing = await call("shipyard_plan_deploy", {
  app_name: "x-app",
  repo: "a/b",
  ios: { bundle_id: "a.b", app_name: "X", testflight_group: "T", build_with: "codemagic" }
});
assert.match(textOf(cmMissing), /ios\.codemagic_workflow and codemagic\.app_id are required/);

// Invalid specs come back as tool errors the model can read
const noWeb = await call("shipyard_plan_deploy", { app_name: "x-app", repo: "a/b", stripe: { events: ["charge.succeeded"] } });
assert.equal(noWeb.isError, true);
const noRenderSettings = await call("shipyard_plan_deploy", { app_name: "x-app", repo: "a/b", web: { host: "render" } });
assert.match(textOf(noRenderSettings), /web\.render .* is required/);

await client.close();
console.error("Smoke test passed");
