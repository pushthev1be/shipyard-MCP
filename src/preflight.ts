import { existsSync } from "node:fs";
import { ApiError, message } from "./http.js";
import type { DeploySpec, WebSpec } from "./plan.js";
import * as appstore from "./providers/appstore.js";
import * as codemagic from "./providers/codemagic.js";
import * as github from "./providers/github.js";
import * as hostinger from "./providers/hostinger.js";
import * as play from "./providers/play.js";
import * as render from "./providers/render.js";
import * as stripe from "./providers/stripe.js";
import * as vercel from "./providers/vercel.js";
import * as xtool from "./providers/xtool.js";

export interface DnsFacts {
  zone: string;
  // "@" for the apex
  name: string;
  type: "A" | "CNAME";
  // What Shipyard will write; unknown for a new Render service's subdomain until the service exists
  target?: string;
  // Records of that type and name today
  current: string[];
}

// What already exists, found before anything is approved. It decides which steps a plan needs and how much
// each one has to ask; blockers would stop the deploy halfway, so they stop the plan instead.
export interface Facts {
  blockers: string[];
  branch?: string;
  hostId?: string;
  renderHost?: string;
  domainAttached?: boolean;
  dns?: DnsFacts;
  stripeLive?: boolean;
  webhookId?: string;
  bundleId?: string;
  ascAppId?: string;
  ascBuildBefore?: string;
  codemagicApp?: boolean;
  playReady?: boolean;
}

async function orIfMissing<T>(work: Promise<T>, fallback: T, statuses = [404]): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof ApiError && statuses.includes(error.status)) return fallback;
    throw error;
  }
}

export const sameHost = (a: string, b: string) => a.replace(/\.$/, "").toLowerCase() === b.replace(/\.$/, "").toLowerCase();

async function hostFacts(appName: string, web: WebSpec, facts: Facts, signal: AbortSignal): Promise<void> {
  if (web.host === "vercel") {
    facts.hostId = await vercel.findProject(appName, signal);
    if (facts.hostId && web.domain) facts.domainAttached = await vercel.hasDomain(facts.hostId, web.domain, signal);
  } else {
    const service = await render.findService(appName, signal);
    facts.hostId = service?.id;
    facts.renderHost = service?.host;
  }
}

async function dnsFacts(web: WebSpec, domain: string, facts: Facts, signal: AbortSignal): Promise<void> {
  const zone = web.dns_zone ?? domain.split(".").slice(-2).join(".");
  const isApex = domain === zone;
  const name = isApex ? "@" : domain.slice(0, -(zone.length + 1));
  const type = isApex ? "A" : "CNAME";
  if (!(await hostinger.ownsDomain(zone, signal))) {
    throw new Error(`${zone} is not in this Hostinger account. Buying or transferring a domain costs money, so do it yourself in hPanel, then plan again.`);
  }
  const records = await hostinger.getRecords(zone, name, signal);
  // An AAAA or a different-type record beside ours would send some visitors to the old address, or block a CNAME
  const others = (["A", "AAAA", "CNAME"] as const).filter(other => other !== type && records[other]?.length);
  if (others.length) {
    const list = others.map(other => `${other} ${records[other]!.join(", ")}`).join("; ");
    throw new Error(`${domain} also has ${list}. Remove ${others.length > 1 ? "them" : "it"} in hPanel, then plan again.`);
  }
  const target =
    web.host === "vercel" ? vercel.dnsTarget(isApex) : isApex || facts.renderHost ? render.dnsTarget(isApex, facts.renderHost ?? "") : undefined;
  facts.dns = { zone, name, type, target: target?.content, current: records[type] ?? [] };
}

export async function preflight(spec: DeploySpec, signal: AbortSignal): Promise<Facts> {
  const facts: Facts = { blockers: [] };
  const check = (label: string, work: () => Promise<unknown>) =>
    work().catch((error: unknown) => {
      facts.blockers.push(`${label}: ${message(error)}`);
    });
  const checks = [
    check("GitHub", async () => {
      const repo = await github.getRepo(spec.repo, signal);
      facts.branch = spec.branch ?? repo.default_branch;
    })
  ];

  const { web, ios, android } = spec;
  if (web) {
    for (const [name, source] of Object.entries(web.secret_env)) {
      if (!process.env[source]) facts.blockers.push(`secret_env ${name} reads ${source}, which is not set in the server's environment`);
    }
    const domain = web.domain;
    checks.push(
      check(web.host === "vercel" ? "Vercel" : "Render", () => hostFacts(spec.app_name, web, facts, signal)).then(
        () => domain && check("Hostinger", () => dnsFacts(web, domain, facts, signal))
      )
    );
    const stripeSpec = spec.stripe;
    if (stripeSpec) {
      checks.push(
        check("Stripe", async () => {
          facts.stripeLive = stripe.isLive();
          await stripe.whoami(signal);
          if (domain) facts.webhookId = await stripe.findWebhook(`https://${domain}${stripeSpec.webhook_path}`, signal);
        })
      );
    }
  }

  const codemagicApp = spec.codemagic?.app_id;
  if (codemagicApp && (ios?.build_with === "codemagic" || android?.build_with === "codemagic")) {
    checks.push(check("Codemagic", async () => (facts.codemagicApp = await orIfMissing(codemagic.getApp(codemagicApp, signal).then(() => true), false))));
  }

  if (ios) {
    if (ios.build_with === "xtool") {
      if (ios.project_dir && !existsSync(ios.project_dir)) facts.blockers.push(`ios.project_dir ${ios.project_dir} does not exist`);
      checks.push(check("xtool", () => xtool.whoami()));
    }
    checks.push(
      check("App Store Connect", async () => {
        facts.bundleId = await appstore.findBundleId(ios.bundle_id, signal);
        facts.ascAppId = await appstore.findApp(ios.bundle_id, signal);
        if (facts.ascAppId) facts.ascBuildBefore = (await appstore.latestBuild(facts.ascAppId, signal))?.id;
      })
    );
  }

  if (android) {
    if (android.aab_path && !existsSync(android.aab_path)) facts.blockers.push(`android.aab_path ${android.aab_path} does not exist`);
    // 403/404: the app or the service account's access isn't set up yet, which is the Play Console handoff
    checks.push(check("Google Play", async () => (facts.playReady = (await orIfMissing(play.checkAccess(android.package_name, signal), 0, [403, 404])) > 0)));
  }

  await Promise.all(checks);
  return facts;
}
