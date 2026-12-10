import { createHash, randomUUID } from "node:crypto";
import * as z from "zod/v4";
import type { ProviderId } from "./config.js";
import { ApiError, endpoint, message, NeedsPerson, NotReady } from "./http.js";
import { preflight, sameHost, type Facts } from "./preflight.js";
import * as appstore from "./providers/appstore.js";
import * as codemagic from "./providers/codemagic.js";
import * as hostinger from "./providers/hostinger.js";
import * as play from "./providers/play.js";
import * as render from "./providers/render.js";
import * as stripe from "./providers/stripe.js";
import * as vercel from "./providers/vercel.js";
import * as xtool from "./providers/xtool.js";
import { load, save } from "./store.js";
import { undo, type UndoAction, type UndoEntry } from "./undo.js";

export const DeploySpec = z.strictObject({
  app_name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/).describe("Lowercase slug used for project and service names, e.g. 'my-app'"),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe("GitHub repo as owner/name"),
  branch: z.string().optional().describe("Branch to deploy; defaults to the repo's default branch"),
  web: z
    .strictObject({
      host: z.enum(["vercel", "render"]).describe("Where the web app runs"),
      domain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/).optional().describe("Custom domain, e.g. app.example.com; its zone must be in your Hostinger account"),
      dns_zone: z.string().optional().describe("Hostinger zone when it is not the domain's last two labels, e.g. example.co.uk"),
      health_path: z.string().startsWith("/").default("/").describe("Path that should answer once the app is live"),
      env: z.record(z.string(), z.string()).default({}).describe("Non-secret env vars, e.g. {NODE_ENV: 'production'}. Values pass through the chat: put secrets in secret_env"),
      secret_env: z
        .record(z.string(), z.string())
        .default({})
        .describe("App env var → name of a variable in this server's own environment, copied without passing through the chat, e.g. {DATABASE_URL: 'MYAPP_DATABASE_URL'}"),
      render: z
        .strictObject({
          runtime: z.enum(["node", "python", "go", "ruby", "rust", "elixir", "docker"]).default("node"),
          build_command: z.string(),
          start_command: z.string(),
          plan: z.string().default("starter").describe("Render instance type; anything but 'free' bills monthly and needs its own yes")
        })
        .optional()
        .describe("Required when host is render")
    })
    .optional(),
  stripe: z
    .strictObject({
      webhook_path: z.string().startsWith("/").default("/api/stripe/webhook"),
      events: z.array(z.string()).min(1).describe("Events to send, e.g. ['checkout.session.completed']"),
      secret_env_name: z.string().default("STRIPE_WEBHOOK_SECRET").describe("Env var that receives the webhook signing secret")
    })
    .optional()
    .describe("Needs web: the webhook points at the deployed app"),
  codemagic: z
    .strictObject({
      app_id: z.string().min(1).describe("Codemagic application ID, from the app's URL in Codemagic")
    })
    .optional()
    .describe("Needed when ios or android builds with Codemagic"),
  ios: z
    .strictObject({
      bundle_id: z.string().describe("e.g. com.example.myapp"),
      app_name: z.string().describe("Name shown in App Store Connect"),
      testflight_group: z.string().describe("TestFlight group that gets each build"),
      build_with: z
        .enum(["xtool", "codemagic"])
        .default("xtool")
        .describe("'xtool' builds locally and you upload; 'codemagic' builds on Codemagic's Macs and uploads to App Store Connect"),
      project_dir: z.string().optional().describe("xtool: local path of the SwiftPM project"),
      codemagic_workflow: z.string().optional().describe("codemagic: workflow ID in codemagic.yaml that builds, signs and publishes to App Store Connect")
    })
    .optional(),
  android: z
    .strictObject({
      package_name: z.string().describe("e.g. com.example.myapp"),
      track: z.enum(["internal", "alpha", "beta", "production"]).default("internal").describe("production needs its own yes"),
      release_status: z.enum(["draft", "completed"]).default("draft").describe("'draft' leaves the release for you to roll out in Play Console"),
      build_with: z
        .enum(["local", "codemagic"])
        .default("local")
        .describe("'local' uploads an .aab you built; 'codemagic' builds on Codemagic, which publishes to Google Play"),
      aab_path: z.string().optional().describe("local: path of the signed .aab"),
      codemagic_workflow: z.string().optional().describe("codemagic: workflow ID in codemagic.yaml that builds and publishes to Google Play")
    })
    .optional()
});
export type DeploySpec = z.infer<typeof DeploySpec>;
export type WebSpec = NonNullable<DeploySpec["web"]>;

// auto: runs by itself (reads, waits, and what follows from a yes already given)
// plan: creates something new; runs once the person approves the plan
// confirm: replaces something live, costs money or publishes; needs its own yes
// handoff: the person's to do; checks itself where an API can see the result
export type Kind = "auto" | "plan" | "confirm" | "handoff";
export type Status = "pending" | "waiting" | "done" | "failed";

interface Step {
  id: string;
  title: string;
  provider: ProviderId | "shipyard";
  kind: Kind;
  dependsOn: string[];
  detail: string;
  run?: (signal: AbortSignal) => Promise<string>;
  // When this wait step fails, the step that started the work fails too, to be run again on purpose
  retryFrom?: string;
  // What the person does by hand to reverse this step, where Shipyard can't
  manualUndo?: string;
  // Done before the plan started: preflight found it in place
  already?: boolean;
  status: Status;
  note?: string;
  confirmed?: boolean;
}

export interface Plan {
  id: string;
  spec: DeploySpec;
  facts: Facts;
  steps: Step[];
  ctx: Record<string, string>;
  // In memory only; never saved
  secrets: Record<string, string>;
  code: string;
  approved: boolean;
  undo: UndoEntry[];
}

interface WebHost {
  provider: "vercel" | "render";
  createKind: Kind;
  createDetail: string;
  create(signal: AbortSignal): Promise<string>;
  setEnv(vars: Record<string, string>, signal: AbortSignal): Promise<void>;
  deploy(signal: AbortSignal): Promise<string>;
  waitLive(signal: AbortSignal): Promise<string>;
  addDomain(domain: string, signal: AbortSignal): Promise<string>;
  dnsTarget(isApex: boolean): { type: "A" | "CNAME"; content: string };
}

const plans = new Map<string, Plan>();

async function probe(url: string, signal: AbortSignal): Promise<number> {
  let response: Response;
  try {
    response = await fetch(endpoint(url), { redirect: "follow", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code ?? message(error);
    throw new NotReady(`${url} is not reachable yet (${cause}); DNS and certificates can take up to an hour`);
  }
  if (response.status >= 500) throw new NotReady(`${url} answered HTTP ${response.status}`);
  return response.status;
}

function resolveEnv(web: WebSpec): Record<string, string> {
  const vars = { ...web.env };
  for (const [name, source] of Object.entries(web.secret_env)) {
    const value = process.env[source];
    if (!value) throw new Error(`secret_env ${name} reads ${source}, which is not set in the server's environment.`);
    vars[name] = value;
  }
  return vars;
}

function remember(plan: Plan, step: string, what: string, action: UndoAction): void {
  plan.undo.push({ step, what, action });
}

// A host that can't read the repo answers 400/404 about git. Granting access is the person's to do, once;
// the step waits and tries again on every advance.
async function withRepoAccess<T>(access: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError && [400, 404].includes(error.status) && /git|repositor|install/i.test(error.message)) {
      throw new NeedsPerson(`${access} (${error.message})`);
    }
    throw error;
  }
}

function vercelHost(plan: Plan, get: (key: string) => string): WebHost {
  const { app_name, repo } = plan.spec;
  const access = `Give Vercel's GitHub app access to ${repo}: https://github.com/apps/vercel/installations/new (or Vercel → Account Settings → Git).`;
  return {
    provider: "vercel",
    createKind: "plan",
    createDetail: `Create Vercel project "${app_name}" linked to ${repo}.`,
    async create(signal) {
      const id = await withRepoAccess(access, () => vercel.createProject(app_name, repo, signal));
      plan.ctx.host_id = id;
      remember(plan, "vercel.create", `delete Vercel project "${app_name}"`, { kind: "vercel.deleteProject", id });
      return `project ${id}`;
    },
    setEnv: (vars, signal) => vercel.setEnv(get("host_id"), vars, signal),
    async deploy(signal) {
      plan.ctx.deploy_id = await vercel.deploy(app_name, get("host_id"), repo, get("branch"), signal);
      return `deployment ${plan.ctx.deploy_id} started`;
    },
    async waitLive(signal) {
      const deployment = await vercel.getDeployment(get("deploy_id"), signal);
      if (deployment.readyState === "READY") {
        // The production alias skips deployment protection; the unique deployment URL may not
        plan.ctx.web_url = `https://${deployment.alias?.[0] ?? deployment.url}`;
        return `live at ${plan.ctx.web_url}`;
      }
      if (deployment.readyState === "ERROR" || deployment.readyState === "CANCELED") {
        throw new Error(`deployment ${deployment.readyState}; read the build log in the Vercel dashboard`);
      }
      throw new NotReady(`deployment is ${deployment.readyState}`);
    },
    async addDomain(domain, signal) {
      const id = get("host_id");
      if (!(await vercel.addDomain(id, domain, signal))) return `${domain} was already on the project`;
      remember(plan, "vercel.domain", `remove ${domain} from the Vercel project`, { kind: "vercel.removeDomain", id, domain });
      return `${domain} attached`;
    },
    dnsTarget: isApex => vercel.dnsTarget(isApex)
  };
}

function renderHost(plan: Plan, web: WebSpec, get: (key: string) => string): WebHost {
  const { app_name, repo } = plan.spec;
  const settings = web.render;
  if (!settings) throw new Error("web.render (build_command, start_command) is required when host is render.");
  const access = `Connect GitHub to Render and give it access to ${repo}: Render dashboard → Account Settings → Git Credentials.`;
  const paid = settings.plan !== "free";
  return {
    provider: "render",
    createKind: paid ? "confirm" : "plan",
    createDetail: `Create Render web service "${app_name}" from ${repo} on the "${settings.plan}" instance type${paid ? ", which Render bills monthly" : ""}.`,
    async create(signal) {
      const service = await withRepoAccess(access, () => render.createService(app_name, repo, get("branch"), settings, signal));
      plan.ctx.host_id = service.id;
      plan.ctx.render_host = service.host;
      remember(plan, "render.create", `delete Render service "${app_name}"`, { kind: "render.deleteService", id: service.id });
      return `service ${service.id} (${service.host})`;
    },
    setEnv: (vars, signal) => render.setEnv(get("host_id"), vars, signal),
    async deploy(signal) {
      plan.ctx.deploy_id = await render.deploy(get("host_id"), signal);
      return `deploy ${plan.ctx.deploy_id} started`;
    },
    async waitLive(signal) {
      const { status } = await render.getDeploy(get("host_id"), get("deploy_id"), signal);
      if (status === "live") {
        plan.ctx.web_url = `https://${get("render_host")}`;
        return `live at ${plan.ctx.web_url}`;
      }
      if (status.endsWith("failed") || status === "canceled") throw new Error(`deploy ${status}; read the logs in the Render dashboard`);
      throw new NotReady(`deploy is ${status}`);
    },
    async addDomain(domain, signal) {
      const id = get("host_id");
      if (!(await render.addDomain(id, domain, signal))) return `${domain} was already on the service`;
      remember(plan, "render.domain", `remove ${domain} from the Render service`, { kind: "render.removeDomain", id, domain });
      return `${domain} attached`;
    },
    dnsTarget: isApex => render.dnsTarget(isApex, isApex ? "" : get("render_host"))
  };
}

function startCtx(facts: Facts): Record<string, string> {
  const ctx = {
    branch: facts.branch,
    host_id: facts.hostId,
    render_host: facts.renderHost,
    asc_app_id: facts.ascAppId,
    asc_build_before: facts.ascBuildBefore,
    stripe_webhook_id: facts.webhookId
  };
  return Object.fromEntries(Object.entries(ctx).filter((entry): entry is [string, string] => Boolean(entry[1])));
}

// Ties an approval to the plan the person saw: the spec, and each step's kind and description.
function approvalCode(plan: Plan): string {
  const shown = plan.steps.map(step => [step.id, step.kind, step.detail, step.already ?? false]);
  return createHash("sha256").update(JSON.stringify([plan.spec, shown])).digest("hex").slice(0, 10);
}

// Steps follow from the spec and the preflight facts alone, so a saved plan rebuilds the same steps.
function buildSteps(plan: Plan): void {
  const { spec, facts } = plan;
  plan.steps = [];
  const get = (key: string) => {
    const value = plan.ctx[key];
    if (!value) throw new Error(`"${key}" is not known yet; run the step that produces it first.`);
    return value;
  };
  const add = (step: Omit<Step, "status">) => {
    plan.steps.push({ ...step, ...(step.already ? { status: "done", note: "already in place" } : { status: "pending" }) });
    return step.id;
  };
  const branch = facts.branch ?? spec.branch ?? "the default branch";

  const web = spec.web;
  if (web) {
    const host = web.host === "vercel" ? vercelHost(plan, get) : renderHost(plan, web, get);
    const p = host.provider;
    const envNames = [...Object.keys(web.env), ...Object.keys(web.secret_env)];
    let deploy: string;
    let hostReady: string[] = [];
    if (facts.hostId) {
      deploy = add({
        id: `${p}.update`,
        title: `Update the live ${p} project "${spec.app_name}"`,
        provider: p,
        kind: "confirm",
        dependsOn: [],
        detail: `"${spec.app_name}" already exists on ${p}. ${envNames.length ? `Set ${envNames.join(", ")}, replacing their current values, then deploy` : "Deploy"} ${branch} over the live production site.`,
        manualUndo: `${p} keeps earlier deploys: roll back to the previous one in the ${p} dashboard${envNames.length ? ", and put the old env var values back" : ""}.`,
        async run(signal) {
          if (envNames.length) await host.setEnv(resolveEnv(web), signal);
          return host.deploy(signal);
        }
      });
    } else {
      const create = add({ id: `${p}.create`, title: `Create the ${p} project`, provider: p, kind: host.createKind, dependsOn: [], detail: host.createDetail, run: host.create });
      hostReady = [create];
      let last = create;
      if (envNames.length) {
        last = add({
          id: `${p}.env`,
          title: `Set ${envNames.length} env var(s) on ${p}`,
          provider: p,
          kind: "auto",
          dependsOn: [create],
          detail: `Set ${envNames.join(", ")} as encrypted variables on the new project.`,
          async run(signal) {
            await host.setEnv(resolveEnv(web), signal);
            return `set ${envNames.join(", ")}`;
          }
        });
      }
      deploy = add({ id: `${p}.deploy`, title: `First production deploy on ${p}`, provider: p, kind: "plan", dependsOn: [last], detail: `Deploy ${branch} to the new project.`, run: host.deploy });
    }
    let publicStep = add({ id: `${p}.live`, title: "Wait for the deploy to go live", provider: p, kind: "auto", dependsOn: [deploy], detail: "Poll the deploy status.", run: host.waitLive, retryFrom: deploy });

    const domain = web.domain;
    const dns = facts.dns;
    if (domain && dns) {
      const attach = add({
        id: `${p}.domain`,
        title: `Attach ${domain} on ${p}`,
        provider: p,
        kind: "plan",
        dependsOn: hostReady,
        already: facts.domainAttached,
        detail: `Add ${domain} to the ${p} project so it serves it and issues a certificate.`,
        run: signal => host.addDomain(domain, signal)
      });
      const replaces = dns.current.length > 0;
      const record = add({
        id: "hostinger.dns",
        title: `Point ${domain} at ${p}`,
        provider: "hostinger",
        kind: replaces ? "confirm" : "plan",
        dependsOn: [attach],
        already: dns.target !== undefined && dns.current.length === 1 && sameHost(dns.current[0], dns.target),
        detail: replaces
          ? `Replace the ${dns.type} record "${dns.name}" in ${dns.zone} (now ${dns.current.join(", ")}) with one pointing at ${p}. Visitors move to the new site.`
          : `Add a ${dns.type} record "${dns.name}" in ${dns.zone} pointing at ${p}. There is none today.`,
        async run(signal) {
          const now = (await hostinger.getRecords(dns.zone, dns.name, signal))[dns.type] ?? [];
          if ([...now].sort().join() !== [...dns.current].sort().join()) {
            throw new Error(`the ${dns.type} record "${dns.name}" changed after planning (now ${now.join(", ") || "none"}); plan again`);
          }
          const target = host.dnsTarget(dns.name === "@");
          await hostinger.setRecord(dns.zone, dns.name, dns.type, [target.content], signal);
          remember(
            plan,
            "hostinger.dns",
            replaces ? `put the ${dns.type} record "${dns.name}" back to ${dns.current.join(", ")}` : `delete the ${dns.type} record "${dns.name}"`,
            { kind: "hostinger.restore", zone: dns.zone, name: dns.name, type: dns.type, previous: dns.current }
          );
          return `${dns.name} ${target.type} → ${target.content}`;
        }
      });
      publicStep = add({
        id: "shipyard.https",
        title: `Wait for https://${domain} to answer`,
        provider: "shipyard",
        kind: "auto",
        dependsOn: [record, publicStep],
        detail: "Poll the domain until DNS and the certificate are in place.",
        async run(signal) {
          const status = await probe(`https://${domain}${web.health_path}`, signal);
          plan.ctx.public_url = `https://${domain}`;
          return `answered HTTP ${status}`;
        }
      });
    }

    if (spec.stripe) {
      const { webhook_path, events, secret_env_name } = spec.stripe;
      const live = facts.stripeLive;
      const following = [`${p}.webhook_secret`, `${p}.redeploy`, `${p}.live_again`];
      const hook = add({
        id: "stripe.webhook",
        title: "Create the Stripe webhook endpoint",
        provider: "stripe",
        kind: live ? "confirm" : "plan",
        dependsOn: [publicStep],
        already: Boolean(facts.webhookId),
        detail: `Register <public URL>${webhook_path} for ${events.join(", ")} in Stripe ${live ? "LIVE mode: real payment events go to it" : "test mode"}.`,
        async run(signal) {
          const url = `${plan.ctx.public_url ?? get("web_url")}${webhook_path}`;
          const existing = await stripe.findWebhook(url, signal);
          if (existing) {
            plan.ctx.stripe_webhook_id = existing;
            for (const id of following) Object.assign(stepOf(plan, id), { status: "done", note: "skipped: the webhook already existed, so the app should already have its secret" });
            return `endpoint ${existing} already sends to ${url}`;
          }
          const created = await stripe.createWebhook(url, events, signal);
          plan.ctx.stripe_webhook_id = created.id;
          plan.secrets[secret_env_name] = created.secret;
          remember(plan, "stripe.webhook", `delete Stripe webhook ${created.id}`, { kind: "stripe.deleteWebhook", id: created.id });
          return `${stripe.isLive() ? "LIVE" : "test"} endpoint ${created.id} → ${url}; signing secret kept on the server`;
        }
      });
      if (!facts.webhookId) {
        const link = add({
          id: following[0],
          title: `Store the signing secret as ${secret_env_name} on ${p}`,
          provider: p,
          kind: "auto",
          dependsOn: [hook],
          detail: "Copy the secret from Stripe to the host without showing it.",
          async run(signal) {
            const secret = plan.secrets[secret_env_name];
            if (!secret) {
              throw new Error(`the signing secret was lost when the server restarted (Stripe shows it only once). Copy it from the Stripe dashboard into ${secret_env_name} on ${p} yourself, or roll the plan back and run it again`);
            }
            await host.setEnv({ [secret_env_name]: secret }, signal);
            return `${secret_env_name} set`;
          }
        });
        const redeploy = add({
          id: following[1],
          title: "Redeploy with the secret",
          provider: p,
          kind: "auto",
          dependsOn: [link],
          detail: `Deploy the same branch again so the app reads ${secret_env_name}; it follows from the webhook you approved.`,
          run: host.deploy
        });
        publicStep = add({ id: following[2], title: "Wait for the redeploy", provider: p, kind: "auto", dependsOn: [redeploy], detail: "Poll the deploy status.", run: host.waitLive, retryFrom: redeploy });
      }
    }

    add({
      id: "shipyard.verify",
      title: "Verify the web app",
      provider: "shipyard",
      kind: "auto",
      dependsOn: [publicStep],
      detail: "Check the health path and the Stripe webhook.",
      async run(signal) {
        const lines = await verify(plan, signal);
        if (lines.some(line => line.startsWith("✗"))) throw new Error(lines.join("; "));
        return lines.join("; ");
      }
    });
  }

  // Codemagic: one setup handoff shared by the iOS and Android builds, then a start + wait pair per platform
  let codemagicSetup: string | undefined;
  const setupCodemagic = () => {
    if (codemagicSetup) return codemagicSetup;
    const appId = spec.codemagic!.app_id;
    const workflows = [spec.ios?.codemagic_workflow, spec.android?.codemagic_workflow].filter(Boolean).join(", ");
    codemagicSetup = add({
      id: "codemagic.app",
      title: "Connect the repo to Codemagic",
      provider: "codemagic",
      kind: "handoff",
      dependsOn: [],
      already: facts.codemagicApp,
      detail: `Add ${spec.repo} to Codemagic and commit a codemagic.yaml with workflow(s) ${workflows}. The iOS workflow signs the app and publishes to App Store Connect with your App Store Connect API key; the Android workflow signs the .aab and publishes to Google Play with the service account. Keep certificates, keystores and keys in Codemagic's encrypted settings, never in the repo.`,
      async run(signal) {
        const app = await codemagic.getApp(appId, signal);
        return `Codemagic app "${app.name}" found`;
      }
    });
    return codemagicSetup;
  };
  const codemagicBuild = (platform: "ios" | "android", workflow: string, dependsOn: string[], publishesTo: string) => {
    const label = platform === "ios" ? "iOS" : "Android";
    const start = add({
      id: `codemagic.${platform}_build`,
      title: `Build the ${label} app on Codemagic`,
      provider: "codemagic",
      kind: "plan",
      dependsOn,
      detail: `Run Codemagic workflow "${workflow}" on ${branch}. It builds, signs and publishes to ${publishesTo}, using your Codemagic build minutes.`,
      manualUndo: `Codemagic published the ${label} build itself; expire or remove it in ${publishesTo} if needed.`,
      async run(signal) {
        plan.ctx[`codemagic_${platform}_build`] = await codemagic.startBuild(spec.codemagic!.app_id, workflow, get("branch"), signal);
        return `build ${plan.ctx[`codemagic_${platform}_build`]} started`;
      }
    });
    return add({
      id: `codemagic.${platform}_done`,
      title: `Wait for the ${label} build on Codemagic`,
      provider: "codemagic",
      kind: "auto",
      dependsOn: [start],
      retryFrom: start,
      detail: "Poll the build status.",
      async run(signal) {
        const build = await codemagic.getBuild(get(`codemagic_${platform}_build`), signal);
        if (build.status === codemagic.SUCCEEDED) return `build finished and published to ${publishesTo}`;
        if (codemagic.FAILED.has(build.status)) throw new Error(`build ${build.status}: ${build.failure_message ?? "see its log in Codemagic"}`);
        throw new NotReady(`build is ${build.status}`);
      }
    });
  };

  if (spec.ios) {
    const { bundle_id, app_name, testflight_group, build_with, project_dir, codemagic_workflow } = spec.ios;
    // The newest build that wasn't there before this plan
    const newBuild = async (signal: AbortSignal) => {
      const latest = await appstore.latestBuild(get("asc_app_id"), signal);
      return latest && latest.id !== plan.ctx.asc_build_before ? latest : undefined;
    };
    const bundle = add({
      id: "appstore.bundle_id",
      title: `Register bundle ID ${bundle_id}`,
      provider: "appstore",
      kind: "plan",
      dependsOn: [],
      already: Boolean(facts.bundleId),
      detail: `Register ${bundle_id} as an iOS bundle ID in your Apple Developer account.`,
      async run(signal) {
        const id = await appstore.registerBundleId(bundle_id, app_name, signal);
        remember(plan, "appstore.bundle_id", `delete bundle ID ${bundle_id}`, { kind: "appstore.deleteBundleId", id });
        return `${bundle_id} registered`;
      }
    });
    const record = add({
      id: "appstore.app_record",
      title: "Create the App Store Connect app record",
      provider: "appstore",
      kind: "handoff",
      dependsOn: [bundle],
      already: Boolean(facts.ascAppId),
      detail: `Apple's API cannot create apps. In App Store Connect → Apps → + → New App, pick bundle ID ${bundle_id} and name "${app_name}".`,
      async run(signal) {
        const id = await appstore.findApp(bundle_id, signal);
        if (!id) throw new Error(`no app with bundle ID ${bundle_id} in App Store Connect yet`);
        plan.ctx.asc_app_id = id;
        return `app ${id} found`;
      }
    });

    let uploaded: string;
    if (build_with === "codemagic") {
      uploaded = codemagicBuild("ios", codemagic_workflow!, [setupCodemagic(), record], "App Store Connect");
    } else {
      const build = add({
        id: "xtool.build",
        title: "Build the iOS app with xtool",
        provider: "xtool",
        kind: "plan",
        dependsOn: [],
        detail: `Run "${process.env.XTOOL_COMMAND ?? "xtool"} ${process.env.XTOOL_BUILD_ARGS ?? "dev build"}" in ${project_dir} on this computer.`,
        run: signal => xtool.build(project_dir!, signal)
      });
      uploaded = add({
        id: "appstore.upload",
        title: "Upload the build to App Store Connect",
        provider: "appstore",
        kind: "handoff",
        dependsOn: [record, build],
        detail: "This server does not upload builds. Upload the signed .ipa with Transporter or `xcrun altool` on a Mac, or switch ios.build_with to codemagic.",
        async run(signal) {
          const build = await newBuild(signal);
          if (!build) throw new Error("no new build in App Store Connect yet");
          return `build ${build.version} uploaded (${build.state})`;
        }
      });
    }

    const processed = add({
      id: "appstore.processed",
      title: "Wait for Apple to process the build",
      provider: "appstore",
      kind: "auto",
      dependsOn: [uploaded],
      detail: "Poll the new build's processing state.",
      async run(signal) {
        const build = await newBuild(signal);
        if (!build || build.state === "PROCESSING") throw new NotReady("Apple is still processing the build");
        if (build.state !== "VALID") throw new Error(`build ${build.version} is ${build.state}; Apple emails the reason`);
        plan.ctx.asc_build_id = build.id;
        return `build ${build.version} is ready`;
      }
    });
    const testflight = add({
      id: "appstore.testflight",
      title: `Give the build to TestFlight group "${testflight_group}"`,
      provider: "appstore",
      kind: "plan",
      dependsOn: [processed],
      detail: `Make the build available to the testers in "${testflight_group}". External groups also need Beta App Review.`,
      async run(signal) {
        const buildId = get("asc_build_id");
        const groupId = await appstore.addToBetaGroup(get("asc_app_id"), testflight_group, buildId, signal);
        remember(plan, "appstore.testflight", `take the build out of "${testflight_group}"`, { kind: "appstore.removeFromGroup", groupId, buildId });
        return `build added to "${testflight_group}"`;
      }
    });
    add({
      id: "appstore.review",
      title: "Submit for App Store review",
      provider: "appstore",
      kind: "handoff",
      dependsOn: [testflight],
      detail: "When the app is ready for the store, add screenshots, privacy answers and pricing in App Store Connect, then Submit for Review. Publishing stays with you."
    });
  }

  if (spec.android) {
    const { package_name, aab_path, track, release_status, build_with, codemagic_workflow } = spec.android;
    const setup = add({
      id: "play.console",
      title: "Set up the app in Play Console",
      provider: "play",
      kind: "handoff",
      dependsOn: [],
      already: facts.playReady,
      detail: `In Play Console, create the app with package ${package_name} and complete the App content forms. Invite the service account (shipyard_status shows its email) under Users and permissions with release rights. Upload the first .aab by hand: Google takes the first one only through the console.`,
      async run(signal) {
        if (!(await play.checkAccess(package_name, signal))) throw new Error("the service account has access, but no .aab is uploaded yet");
        return "the service account can release, and the first .aab is in";
      }
    });
    if (build_with === "codemagic") {
      codemagicBuild("android", codemagic_workflow!, [setupCodemagic(), setup], "Google Play (track and status as set in codemagic.yaml)");
    } else {
      const publishes = track === "production" && release_status === "completed";
      add({
        id: "play.release",
        title: `Release ${aab_path} to the ${track} track`,
        provider: "play",
        kind: track === "production" ? "confirm" : "plan",
        dependsOn: [setup],
        detail: `Upload ${aab_path} and create a ${release_status} release on ${track}.${publishes ? " This publishes to every user once Google's review passes." : ""}`,
        manualUndo: `halt or replace the ${track} release in Play Console.`,
        run: async signal => `version code ${await play.release(package_name, aab_path!, track, release_status, signal)} on ${track} (${release_status})`
      });
    }
  }
}

export async function createPlan(spec: DeploySpec, signal: AbortSignal): Promise<Plan> {
  if (spec.stripe && !spec.web) throw new Error("stripe needs web: the webhook must point at a deployed app.");
  if (spec.ios?.build_with === "xtool" && !spec.ios.project_dir) throw new Error("ios.project_dir is required when ios.build_with is xtool.");
  if (spec.android?.build_with === "local" && !spec.android.aab_path) throw new Error("android.aab_path is required when android.build_with is local.");
  if (spec.web?.host === "render" && !spec.web.render) throw new Error("web.render (build_command, start_command) is required when host is render.");
  for (const [name, mobile] of [["ios", spec.ios], ["android", spec.android]] as const) {
    if (mobile?.build_with === "codemagic" && (!mobile.codemagic_workflow || !spec.codemagic)) {
      throw new Error(`${name}.codemagic_workflow and codemagic.app_id are required when ${name}.build_with is codemagic.`);
    }
  }
  const facts = await preflight(spec, signal);
  const plan: Plan = { id: randomUUID().slice(0, 8), spec, facts, steps: [], ctx: startCtx(facts), secrets: {}, code: "", approved: false, undo: [] };
  buildSteps(plan);
  plan.code = approvalCode(plan);
  plans.set(plan.id, plan);
  save(plan);
  return plan;
}

export function getPlan(id: string): Plan {
  const cached = plans.get(id);
  if (cached) return cached;
  const saved = load(id);
  if (!saved) throw new Error(`No plan "${id}". Create one with shipyard_plan_deploy.`);
  const plan: Plan = { ...saved, spec: DeploySpec.parse(saved.spec), steps: [], secrets: {} };
  buildSteps(plan);
  // Steps that no longer match what was approved (Shipyard itself changed) need approving again
  const code = approvalCode(plan);
  const unchanged = code === saved.code;
  if (!unchanged) Object.assign(plan, { code, approved: false });
  for (const step of plan.steps) {
    const state = saved.steps[step.id];
    if (state) Object.assign(step, { status: state.status, note: state.note, confirmed: unchanged && state.confirmed });
  }
  plans.set(id, plan);
  return plan;
}

function stepOf(plan: Plan, id: string): Step {
  const step = plan.steps.find(entry => entry.id === id);
  if (!step) throw new Error(`No step "${id}". Steps: ${plan.steps.map(entry => entry.id).join(", ")}`);
  return step;
}

function ready(plan: Plan, step: Step): boolean {
  return step.status !== "done" && step.dependsOn.every(id => stepOf(plan, id).status === "done");
}

function blocked(plan: Plan): string | undefined {
  const { blockers } = plan.facts;
  if (blockers.length) return ["Can't run this plan. Fix these, then plan again with shipyard_plan_deploy:", ...blockers.map(line => `✗ ${line}`)].join("\n");
}

// What advance may run without asking anyone: automatic steps, steps the approved plan covers, steps
// confirmed on their own, and the checks of the person's handoffs. Failed steps wait to be re-run on purpose.
function runnable(plan: Plan, step: Step): boolean {
  if (!step.run || step.status === "failed" || !ready(plan, step)) return false;
  if (step.kind === "plan") return plan.approved;
  if (step.kind === "confirm") return Boolean(step.confirmed);
  return true;
}

// Runs one step and records the outcome; never throws.
async function attempt(plan: Plan, step: Step, signal: AbortSignal): Promise<string> {
  try {
    step.note = await step.run!(signal);
    step.status = "done";
    // A start step that ran again unblocks the wait step that failed on its previous attempt
    for (const other of plan.steps) {
      if (other.status === "failed" && other.retryFrom === step.id) other.status = "pending";
    }
    return `✓ ${step.id}: ${step.note}`;
  } catch (error) {
    step.note = message(error);
    if (error instanceof NotReady) {
      step.status = "pending";
      return `… ${step.id}: ${step.note}`;
    }
    if (error instanceof NeedsPerson || step.kind === "handoff") {
      step.status = "waiting";
      return `⏸ ${step.id}: waiting on the person: ${step.note}`;
    }
    step.status = "failed";
    if (step.retryFrom) {
      Object.assign(stepOf(plan, step.retryFrom), { status: "failed", note: `${step.id} failed; fix the cause, then run this step again with shipyard_apply_step` });
    }
    return `✗ ${step.id} failed: ${step.note}`;
  }
}

function whatNext(plan: Plan, inProgress: boolean): string[] {
  if (plan.steps.every(step => step.status === "done")) return ["", "All steps done."];
  const lines: string[] = [""];
  if (!plan.approved && plan.steps.some(step => step.kind === "plan" && step.status !== "done")) {
    lines.push("Waiting for the plan approval: show the person the plan, then call shipyard_approve_plan with its approval code.");
  }
  for (const step of plan.steps) {
    if (step.kind === "confirm" && !step.confirmed && ready(plan, step)) {
      lines.push(`Needs its own yes: ${step.id}: ${step.detail} Ask the person, then call shipyard_apply_step with confirm=true.`);
    }
  }
  const forPerson = plan.steps.filter(step => step.status === "waiting" || (step.kind === "handoff" && !step.run && ready(plan, step)));
  if (forPerson.length) {
    lines.push("For the person now, all in one go where they can:");
    for (const step of forPerson) {
      const what = step.kind === "handoff" ? `${step.detail}${step.note ? ` (${step.note})` : ""}` : step.note;
      lines.push(`- ${step.id}: ${what} ${step.run ? "Shipyard checks it on every advance." : "When it's done, call shipyard_complete_handoff."}`);
    }
  }
  for (const step of plan.steps) {
    if (step.status === "failed") lines.push(`Failed: ${step.id}: ${step.note}${step.retryFrom ? "" : ". Fix the cause, then run it again with shipyard_apply_step."}`);
  }
  if (inProgress) lines.push("Work is still in progress: call shipyard_advance again in a minute or two.");
  return lines;
}

export async function advance(plan: Plan, signal: AbortSignal): Promise<string> {
  const stop = blocked(plan);
  if (stop) return stop;
  const log: string[] = [];
  const tried = new Set<string>();
  const next = () => plan.steps.find(step => !tried.has(step.id) && runnable(plan, step));
  try {
    for (let step = next(); step; step = next()) {
      tried.add(step.id);
      log.push(await attempt(plan, step, signal));
    }
  } finally {
    save(plan);
  }
  return [...log, ...whatNext(plan, log.some(line => line.startsWith("…")))].join("\n").trim();
}

export async function approvePlan(plan: Plan, code: string, alsoConfirm: string[], signal: AbortSignal): Promise<string> {
  const stop = blocked(plan);
  if (stop) throw new Error(stop);
  if (code !== plan.code) {
    throw new Error(`That approval code is not plan ${plan.id}'s current one; the plan changed or it belongs to another plan. Show the person the plan with shipyard_get_plan and ask again.`);
  }
  const confirms = alsoConfirm.map(id => stepOf(plan, id));
  const wrong = confirms.filter(step => step.kind !== "confirm").map(step => step.id);
  if (wrong.length) throw new Error(`${wrong.join(", ")} ${wrong.length > 1 ? "are not confirm steps" : "is not a confirm step"}; the plan approval already covers plan steps.`);
  for (const step of confirms) step.confirmed = true;
  plan.approved = true;
  const also = alsoConfirm.length ? `, with ${alsoConfirm.join(", ")}` : "";
  return `Plan ${plan.id} approved${also}.\n${await advance(plan, signal)}`;
}

export async function applyStep(plan: Plan, id: string, confirm: boolean, signal: AbortSignal): Promise<string> {
  const stop = blocked(plan);
  if (stop) throw new Error(stop);
  const step = stepOf(plan, id);
  if (step.status === "done") return `${id} is already done.`;
  const waits = step.dependsOn.filter(dep => stepOf(plan, dep).status !== "done");
  if (waits.length) throw new Error(`${id} waits on ${waits.join(", ")}. shipyard_advance runs what it can.`);
  if (step.kind === "handoff" && !step.run) return `HANDOFF: this step is for the person.\n${step.detail}\nWhen they say it's done, call shipyard_complete_handoff.`;
  if (step.kind === "plan" && !plan.approved) {
    return `COVERED BY THE PLAN APPROVAL: ${step.title}. Show the person the plan and call shipyard_approve_plan once they agree.`;
  }
  if (step.kind === "confirm" && !step.confirmed) {
    if (!confirm) return `NEEDS ITS OWN YES: ${step.title}\n${step.detail}\nAsk the person. If they agree, call shipyard_apply_step again with confirm=true.`;
    step.confirmed = true;
  }
  try {
    const line = await attempt(plan, step, signal);
    if (step.status === "failed") throw new Error(line);
    if (step.kind === "handoff" && step.status === "waiting") return `HANDOFF: this step is for the person.\n${step.detail}\nNot done yet: ${step.note}. Shipyard checks again on every advance.`;
    return line;
  } finally {
    save(plan);
  }
}

export async function completeHandoff(plan: Plan, id: string, signal: AbortSignal): Promise<string> {
  const step = stepOf(plan, id);
  if (step.kind !== "handoff") throw new Error(`${id} is not a handoff step; use shipyard_apply_step.`);
  if (step.status === "done") return `${id} is already done.`;
  try {
    if (!step.run) {
      Object.assign(step, { status: "done", note: "the person reported it done" });
      return `✓ ${id} marked done.`;
    }
    const line = await attempt(plan, step, signal);
    if (!line.startsWith("✓")) throw new Error(`Not done yet: ${step.note}`);
    return line;
  } finally {
    save(plan);
  }
}

// Undoes, newest first, everything this plan created or changed that an API can reverse, and lists the rest.
export async function rollback(plan: Plan, confirm: boolean, signal: AbortSignal): Promise<string> {
  const entries = [...plan.undo].reverse();
  const manual = plan.steps.filter(step => step.manualUndo && step.status === "done" && !step.already).map(step => `- ${step.id}: ${step.manualUndo}`);
  if (!entries.length && !manual.length) return "Nothing to roll back: this plan hasn't changed anything.";
  const byHand = manual.length ? ["Shipyard can't undo these; the person does them by hand:", ...manual] : [];
  if (!confirm) {
    return [`ROLLBACK of plan ${plan.id} would, in this order:`, ...entries.map(entry => `- ${entry.what}`), ...byHand, "Ask the person. If they agree, call shipyard_rollback again with confirm=true."].join(
      "\n"
    );
  }
  plan.approved = false;
  const log: string[] = [];
  try {
    for (const entry of entries) {
      try {
        await undo(entry.action, signal);
        plan.undo.splice(plan.undo.indexOf(entry), 1);
        log.push(`✓ ${entry.what}`);
      } catch (error) {
        log.push(`✗ ${entry.what}: ${message(error)}`);
      }
    }
    if (plan.undo.length) {
      log.push("", "Some changes are still in place. Fix the cause, then call shipyard_rollback again to retry them.");
    } else {
      // Back to how the plan started: same facts, nothing approved, nothing run
      Object.assign(plan, { ctx: startCtx(plan.facts), secrets: {} });
      buildSteps(plan);
      log.push("", "Rolled back. The plan is back at its start and needs approving again to run.");
    }
    log.push(...byHand);
  } finally {
    save(plan);
  }
  return log.join("\n");
}

export async function verify(plan: Plan, signal: AbortSignal): Promise<string[]> {
  const lines: string[] = [];
  const web = plan.spec.web;
  if (web) {
    const url = plan.ctx.public_url ?? plan.ctx.web_url;
    if (!url) {
      lines.push("✗ web app is not deployed yet");
    } else {
      try {
        lines.push(`✓ ${url}${web.health_path} answered HTTP ${await probe(`${url}${web.health_path}`, signal)}`);
      } catch (error) {
        lines.push(`✗ ${message(error)}`);
      }
    }
  }
  if (plan.ctx.stripe_webhook_id) {
    const hook = await stripe.getWebhook(plan.ctx.stripe_webhook_id, signal);
    lines.push(`${hook.status === "enabled" ? "✓" : "✗"} Stripe webhook ${hook.url} is ${hook.status}`);
  }
  return lines;
}

const ICONS: Record<Status, string> = { pending: "○", waiting: "⏸", done: "✓", failed: "✗" };

export function renderPlan(plan: Plan): string {
  const lines = [`# Plan ${plan.id}: ${plan.spec.app_name}`, ""];
  const stop = blocked(plan);
  if (stop) lines.push(stop);
  else if (plan.approved) lines.push("Approved.");
  else lines.push(`Approval code: ${plan.code}. Show the person this plan; if they agree, call shipyard_approve_plan with this code.`);
  lines.push("", "auto = runs by itself · plan = covered by the one plan approval · confirm = needs its own yes · handoff = the person does it, Shipyard checks");
  for (const step of plan.steps) {
    const confirmed = step.kind === "confirm" && step.confirmed && step.status !== "done" ? ", confirmed" : "";
    lines.push(`${ICONS[step.status]} ${step.id} [${step.kind}${confirmed}] ${step.title}${step.note ? `: ${step.note}` : ""}`);
    if (step.status !== "done" && step.kind !== "auto") lines.push(`    ${step.detail}`);
  }
  const confirms = plan.steps.filter(step => step.kind === "confirm" && !step.confirmed && step.status !== "done").map(step => step.id);
  if (confirms.length) {
    lines.push("", `Needs its own yes: ${confirms.join(", ")}. If the person agrees to ${confirms.length > 1 ? "these" : "it"} along with the plan, pass ${confirms.length > 1 ? "them" : "it"} as also_confirm.`);
  }
  const handoffs = plan.steps.filter(step => step.kind === "handoff" && step.status !== "done");
  if (handoffs.length) {
    lines.push("", "For the person (Shipyard notices each one done by itself where it can):");
    for (const step of handoffs) {
      const after = step.dependsOn.filter(dep => stepOf(plan, dep).status !== "done");
      lines.push(`- ${step.id}: ${step.title}${after.length ? ` (after ${after.join(", ")})` : ""}`);
    }
  }
  return lines.join("\n");
}
