import { randomUUID } from "node:crypto";
import * as z from "zod/v4";
import { isConfigured, PROVIDERS, type ProviderId } from "./config.js";
import * as appstore from "./providers/appstore.js";
import * as codemagic from "./providers/codemagic.js";
import * as github from "./providers/github.js";
import * as hostinger from "./providers/hostinger.js";
import * as play from "./providers/play.js";
import * as render from "./providers/render.js";
import * as stripe from "./providers/stripe.js";
import * as vercel from "./providers/vercel.js";
import * as xtool from "./providers/xtool.js";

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
          plan: z.string().default("starter").describe("Render instance type; paid plans bill monthly")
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
      testflight_group: z.string().describe("Existing TestFlight group that gets each build"),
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
      track: z.enum(["internal", "alpha", "beta", "production"]).default("internal"),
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
type WebSpec = NonNullable<DeploySpec["web"]>;

// Thrown by a step whose work is under way elsewhere (a build, DNS); the step stays pending and runs again later.
export class NotReady extends Error {}

type Status = "pending" | "waiting" | "done" | "failed";

interface Step {
  id: string;
  title: string;
  provider: ProviderId | "shipyard";
  // auto runs on shipyard_advance; approval needs confirm=true; handoff is work only the person can do
  kind: "auto" | "approval" | "handoff";
  dependsOn: string[];
  detail: string;
  // For a handoff, run checks the person's work when they report it done
  run?: (signal: AbortSignal) => Promise<string>;
  // When this step fails, that step goes back to pending so it can run again (e.g. the deploy a wait step watches)
  retryFrom?: string;
  status: Status;
  note?: string;
}

export interface Plan {
  id: string;
  spec: DeploySpec;
  steps: Step[];
  ctx: Record<string, string>;
  secrets: Record<string, string>;
}

interface WebHost {
  provider: "vercel" | "render";
  access: string;
  createDetail: string;
  create(signal: AbortSignal): Promise<string>;
  setEnv(vars: Record<string, string>, signal: AbortSignal): Promise<void>;
  deploy(signal: AbortSignal): Promise<string>;
  waitLive(signal: AbortSignal): Promise<string>;
  addDomain(domain: string, signal: AbortSignal): Promise<void>;
  dnsTarget(isApex: boolean): { type: "A" | "CNAME"; content: string };
}

const plans = new Map<string, Plan>();

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function probe(url: string, signal: AbortSignal): Promise<number> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "follow", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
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

function vercelHost(plan: Plan, get: (key: string) => string): WebHost {
  const { app_name, repo } = plan.spec;
  return {
    provider: "vercel",
    access: `Give Vercel's GitHub app access to ${repo}: https://github.com/apps/vercel/installations/new (or Vercel → Account Settings → Git). Skip if it already has access.`,
    createDetail: `Create Vercel project "${app_name}" linked to ${repo}, or reuse the one with that name.`,
    async create(signal) {
      plan.ctx.host_id = await vercel.ensureProject(app_name, repo, signal);
      return `project ${plan.ctx.host_id}`;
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
        throw new Error(`deployment ${deployment.readyState}; read the build log in the Vercel dashboard, fix, then run the deploy step again`);
      }
      throw new NotReady(`deployment is ${deployment.readyState}`);
    },
    addDomain: (domain, signal) => vercel.addDomain(get("host_id"), domain, signal),
    dnsTarget: isApex => vercel.dnsTarget(isApex)
  };
}

function renderHost(plan: Plan, web: WebSpec, get: (key: string) => string): WebHost {
  const { app_name, repo } = plan.spec;
  const settings = web.render;
  if (!settings) throw new Error("web.render (build_command, start_command) is required when host is render.");
  return {
    provider: "render",
    access: `Connect GitHub to Render and give it access to ${repo}: Render dashboard → Account Settings → Git Credentials. Skip if it already has access.`,
    createDetail: `Create Render web service "${app_name}" from ${repo} on the "${settings.plan}" instance type, which Render bills monthly.`,
    async create(signal) {
      const service = await render.createService(app_name, repo, get("branch"), settings, signal);
      plan.ctx.host_id = service.id;
      plan.ctx.render_host = service.host;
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
      if (status.endsWith("failed") || status === "canceled") {
        throw new Error(`deploy ${status}; read the logs in the Render dashboard, fix, then run the deploy step again`);
      }
      throw new NotReady(`deploy is ${status}`);
    },
    addDomain: (domain, signal) => render.addDomain(get("host_id"), domain, signal),
    dnsTarget: isApex => render.dnsTarget(isApex, get("render_host"))
  };
}

export function createPlan(spec: DeploySpec): Plan {
  if (spec.stripe && !spec.web) throw new Error("stripe needs web: the webhook must point at a deployed app.");
  if (spec.ios?.build_with === "xtool" && !spec.ios.project_dir) throw new Error("ios.project_dir is required when ios.build_with is xtool.");
  if (spec.android?.build_with === "local" && !spec.android.aab_path) throw new Error("android.aab_path is required when android.build_with is local.");
  for (const [name, mobile] of [["ios", spec.ios], ["android", spec.android]] as const) {
    if (mobile?.build_with === "codemagic" && (!mobile.codemagic_workflow || !spec.codemagic)) {
      throw new Error(`${name}.codemagic_workflow and codemagic.app_id are required when ${name}.build_with is codemagic.`);
    }
  }
  const plan: Plan = { id: randomUUID().slice(0, 8), spec, steps: [], ctx: {}, secrets: {} };
  const get = (key: string) => {
    const value = plan.ctx[key];
    if (!value) throw new Error(`"${key}" is not known yet; run the step that produces it first.`);
    return value;
  };
  const add = (step: Omit<Step, "status">) => {
    plan.steps.push({ ...step, status: "pending" });
    return step.id;
  };

  const repoStep = add({
    id: "github.repo",
    title: `Check ${spec.repo} on GitHub`,
    provider: "github",
    kind: "auto",
    dependsOn: [],
    detail: "Read the repo and pick the branch to deploy.",
    async run(signal) {
      const repo = await github.getRepo(spec.repo, signal);
      plan.ctx.branch = spec.branch ?? repo.default_branch;
      return `${repo.html_url} (${repo.private ? "private" : "public"}), branch ${plan.ctx.branch}`;
    }
  });

  const web = spec.web;
  if (web) {
    const host = web.host === "vercel" ? vercelHost(plan, get) : renderHost(plan, web, get);
    const p = host.provider;
    const access = add({ id: `${p}.github_access`, title: `Let ${p} read the repo`, provider: p, kind: "handoff", dependsOn: [repoStep], detail: host.access });
    let last = add({ id: `${p}.create`, title: `Create the ${p} project`, provider: p, kind: "approval", dependsOn: [access], detail: host.createDetail, run: host.create });
    const envNames = [...Object.keys(web.env), ...Object.keys(web.secret_env)];
    if (envNames.length) {
      last = add({
        id: `${p}.env`,
        title: `Set ${envNames.length} env var(s) on ${p}`,
        provider: p,
        kind: "auto",
        dependsOn: [last],
        detail: `Set ${envNames.join(", ")} as encrypted variables.`,
        async run(signal) {
          await host.setEnv(resolveEnv(web), signal);
          return `set ${envNames.join(", ")}`;
        }
      });
    }
    const deploy = add({ id: `${p}.deploy`, title: `Deploy to production on ${p}`, provider: p, kind: "approval", dependsOn: [last], detail: `Deploy the branch to production on ${p}.`, run: host.deploy });
    let publicStep = add({ id: `${p}.live`, title: "Wait for the deploy to go live", provider: p, kind: "auto", dependsOn: [deploy], detail: "Poll the deploy status.", run: host.waitLive, retryFrom: deploy });

    if (web.domain) {
      const domain = web.domain;
      const zone = web.dns_zone ?? domain.split(".").slice(-2).join(".");
      const isApex = domain === zone;
      const name = isApex ? "@" : domain.slice(0, -(zone.length + 1));
      const attach = add({
        id: `${p}.domain`,
        title: `Attach ${domain} on ${p}`,
        provider: p,
        kind: "approval",
        dependsOn: [`${p}.create`],
        detail: `Add ${domain} to the ${p} project so it serves and issues a certificate for it.`,
        async run(signal) {
          await host.addDomain(domain, signal);
          return `${domain} attached`;
        }
      });
      const owned = add({
        id: "hostinger.zone",
        title: `Check ${zone} is in your Hostinger account`,
        provider: "hostinger",
        kind: "auto",
        dependsOn: [],
        detail: "Read the Hostinger domain list.",
        async run(signal) {
          if (!(await hostinger.ownsDomain(zone, signal))) {
            throw new Error(`${zone} is not in this Hostinger account. Buying or transferring a domain costs money, so do it yourself in hPanel, then retry this step.`);
          }
          return `${zone} found`;
        }
      });
      const dns = add({
        id: "hostinger.dns",
        title: `Point ${domain} at ${p}`,
        provider: "hostinger",
        kind: "approval",
        dependsOn: [attach, owned],
        detail: `Write the ${isApex ? "A" : "CNAME"} record "${name}" in zone ${zone} pointing at ${p}. It replaces any existing ${isApex ? "A" : "CNAME"} record with that name.`,
        async run(signal) {
          const target = host.dnsTarget(isApex);
          await hostinger.upsertRecords(zone, [{ name, ...target }], signal);
          return `${name} ${target.type} → ${target.content}`;
        }
      });
      publicStep = add({
        id: "shipyard.https",
        title: `Wait for https://${domain} to answer`,
        provider: "shipyard",
        kind: "auto",
        dependsOn: [dns, publicStep],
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
      const hook = add({
        id: "stripe.webhook",
        title: "Create the Stripe webhook endpoint",
        provider: "stripe",
        kind: "approval",
        dependsOn: [publicStep],
        detail: `Register <public URL>${webhook_path} for ${events.join(", ")}, in the mode of STRIPE_API_KEY (test or live).`,
        async run(signal) {
          const url = `${plan.ctx.public_url ?? get("web_url")}${webhook_path}`;
          const endpoint = await stripe.createWebhook(url, events, signal);
          plan.ctx.stripe_webhook_id = endpoint.id;
          plan.secrets[secret_env_name] = endpoint.secret;
          return `${stripe.isLive() ? "LIVE" : "test"} endpoint ${endpoint.id} → ${url}; signing secret kept on the server`;
        }
      });
      const link = add({
        id: `${p}.webhook_secret`,
        title: `Store the signing secret as ${secret_env_name} on ${p}`,
        provider: p,
        kind: "auto",
        dependsOn: [hook],
        detail: "Copy the secret from Stripe to the host without showing it.",
        async run(signal) {
          await host.setEnv({ [secret_env_name]: plan.secrets[secret_env_name] }, signal);
          return `${secret_env_name} set`;
        }
      });
      const redeploy = add({ id: `${p}.redeploy`, title: "Redeploy with the secret", provider: p, kind: "approval", dependsOn: [link], detail: `Deploy again so the app reads ${secret_env_name}.`, run: host.deploy });
      publicStep = add({ id: `${p}.live_again`, title: "Wait for the redeploy", provider: p, kind: "auto", dependsOn: [redeploy], detail: "Poll the deploy status.", run: host.waitLive, retryFrom: redeploy });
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
      dependsOn: [repoStep],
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
      title: `Start the ${label} build on Codemagic`,
      provider: "codemagic",
      kind: "approval",
      dependsOn,
      detail: `Run Codemagic workflow "${workflow}" on the deploy branch. It builds, signs and publishes to ${publishesTo}, using your Codemagic build minutes.`,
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
        if (codemagic.FAILED.has(build.status)) {
          throw new Error(`build ${build.status}: ${build.failure_message ?? "see its log in Codemagic"}. Fix it, then run codemagic.${platform}_build again`);
        }
        throw new NotReady(`build is ${build.status}`);
      }
    });
  };

  if (spec.ios) {
    const { bundle_id, app_name, testflight_group, build_with, project_dir, codemagic_workflow } = spec.ios;
    const bundle = add({
      id: "appstore.bundle_id",
      title: `Register bundle ID ${bundle_id}`,
      provider: "appstore",
      kind: "approval",
      dependsOn: [],
      detail: `Register ${bundle_id} as an iOS bundle ID in your Apple Developer account, unless it exists.`,
      run: async signal => `${bundle_id} ${await appstore.ensureBundleId(bundle_id, app_name, signal)}`
    });
    const record = add({
      id: "appstore.app_record",
      title: "Create the App Store Connect app record",
      provider: "appstore",
      kind: "handoff",
      dependsOn: [bundle],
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
        kind: "approval",
        dependsOn: [],
        detail: `Run "${process.env.XTOOL_COMMAND ?? "xtool"} ${process.env.XTOOL_BUILD_ARGS ?? "dev build"}" in ${project_dir}.`,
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
          const latest = await appstore.latestBuild(get("asc_app_id"), signal);
          if (!latest) throw new Error("no build in App Store Connect yet");
          return `build ${latest.version} uploaded (${latest.state})`;
        }
      });
    }

    const processed = add({
      id: "appstore.processed",
      title: "Wait for Apple to process the build",
      provider: "appstore",
      kind: "auto",
      dependsOn: [uploaded],
      detail: "Poll the latest build's processing state.",
      async run(signal) {
        const latest = await appstore.latestBuild(get("asc_app_id"), signal);
        if (!latest || latest.state === "PROCESSING") throw new NotReady("Apple is still processing the build");
        if (latest.state !== "VALID") throw new Error(`build ${latest.version} is ${latest.state}; Apple emails the reason`);
        plan.ctx.asc_build_id = latest.id;
        return `build ${latest.version} is ready`;
      }
    });
    const testflight = add({
      id: "appstore.testflight",
      title: `Give the build to TestFlight group "${testflight_group}"`,
      provider: "appstore",
      kind: "approval",
      dependsOn: [processed],
      detail: `Make the build available to the testers in "${testflight_group}". External groups also need Beta App Review.`,
      async run(signal) {
        await appstore.addToBetaGroup(get("asc_app_id"), testflight_group, get("asc_build_id"), signal);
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
      detail: `In Play Console, create the app with package ${package_name} and complete the App content forms. Invite the service account (shipyard_status shows its email) under Users and permissions with release rights. Upload the first .aab by hand: Google requires the first one through the console.`,
      async run(signal) {
        await play.checkAccess(package_name, signal);
        return "the service account can edit the app";
      }
    });
    if (build_with === "codemagic") {
      codemagicBuild("android", codemagic_workflow!, [setupCodemagic(), setup], "Google Play (track and status as set in codemagic.yaml)");
    } else {
      add({
        id: "play.release",
        title: `Release ${aab_path} to the ${track} track`,
        provider: "play",
        kind: "approval",
        dependsOn: [setup],
        detail: `Upload ${aab_path} and create a ${release_status} release on ${track}.${track === "production" && release_status === "completed" ? " This publishes to every user once Google's review passes." : ""}`,
        run: async signal => `version code ${await play.release(package_name, aab_path!, track, release_status, signal)} on ${track} (${release_status})`
      });
    }
  }

  plans.set(plan.id, plan);
  return plan;
}

export function getPlan(id: string): Plan {
  const plan = plans.get(id);
  if (!plan) {
    const known = [...plans.keys()].join(", ") || "none";
    throw new Error(`No plan "${id}" (known: ${known}). Plans live in memory and are lost when the server restarts; create one with shipyard_plan_deploy.`);
  }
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

async function execute(plan: Plan, step: Step, signal: AbortSignal): Promise<string> {
  try {
    step.note = await step.run!(signal);
    step.status = "done";
    // A step that ran again unblocks the wait steps that failed on its previous attempt
    for (const other of plan.steps) {
      if (other.status === "failed" && other.retryFrom === step.id) other.status = "pending";
    }
    return `✓ ${step.id}: ${step.note}`;
  } catch (error) {
    step.note = message(error);
    if (error instanceof NotReady) return `… ${step.id}: ${step.note}. Call shipyard_advance again in a minute.`;
    step.status = "failed";
    if (step.retryFrom) stepOf(plan, step.retryFrom).status = "pending";
    throw new Error(`${step.id} failed: ${step.note}`);
  }
}

export async function applyStep(plan: Plan, id: string, confirm: boolean, signal: AbortSignal): Promise<string> {
  const step = stepOf(plan, id);
  if (step.status === "done") return `${id} is already done.`;
  const blocked = step.dependsOn.filter(dep => stepOf(plan, dep).status !== "done");
  if (blocked.length) throw new Error(`${id} waits on ${blocked.join(", ")}. shipyard_advance runs the automatic ones.`);
  if (step.kind === "handoff") {
    step.status = "waiting";
    return `HANDOFF: this step is for the person.\n${step.detail}\nWhen they say it's done, call shipyard_complete_handoff with step_id "${id}".`;
  }
  if (step.kind === "approval" && !confirm) {
    return `NEEDS APPROVAL: ${step.title}\n${step.detail}\nAsk the person. If they agree, call shipyard_apply_step again with confirm=true.`;
  }
  return execute(plan, step, signal);
}

export async function completeHandoff(plan: Plan, id: string, signal: AbortSignal): Promise<string> {
  const step = stepOf(plan, id);
  if (step.kind !== "handoff") throw new Error(`${id} is not a handoff step; use shipyard_apply_step.`);
  if (!step.run) {
    step.status = "done";
    return `✓ ${id} marked done.`;
  }
  try {
    return await execute(plan, step, signal);
  } catch (error) {
    step.status = "waiting";
    throw new Error(`Not done yet: ${message(error)}`);
  }
}

// Runs every automatic step that is ready, stopping at the first one still in progress or failed.
export async function advance(plan: Plan, signal: AbortSignal): Promise<string> {
  const log: string[] = [];
  for (;;) {
    const next = plan.steps.find(step => step.kind === "auto" && step.status !== "failed" && ready(plan, step));
    if (!next) break;
    try {
      log.push(await execute(plan, next, signal));
    } catch (error) {
      log.push(`✗ ${message(error)}`);
      break;
    }
    if (next.status !== "done") break;
  }
  const waiting = plan.steps.filter(step => step.kind !== "auto" && ready(plan, step));
  if (waiting.length) {
    log.push("", "Needs the person next:");
    for (const step of waiting) log.push(`- ${step.id} (${step.kind}): ${step.title}. Call shipyard_apply_step to see the details.`);
  }
  if (plan.steps.every(step => step.status === "done")) log.push("All steps done.");
  return log.join("\n") || "Nothing can run yet.";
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
  const providers = [...new Set(plan.steps.map(step => step.provider))].filter((id): id is ProviderId => id !== "shipyard");
  const missing = providers.filter(id => !isConfigured(id)).map(id => PROVIDERS[id].name);
  const lines = [
    `# Plan ${plan.id}: ${plan.spec.app_name}`,
    "auto = runs on shipyard_advance · approval = needs confirm=true · handoff = the person does it",
    ""
  ];
  for (const step of plan.steps) {
    lines.push(`${ICONS[step.status]} ${step.id} [${step.kind}] ${step.title}${step.note ? `: ${step.note}` : ""}`);
  }
  if (missing.length) lines.push("", `Not connected yet: ${missing.join(", ")}. shipyard_status says how.`);
  return lines.join("\n");
}
