#!/usr/bin/env node
/**
 * shipyard-mcp-server: plans a deploy across several providers and runs it with as few stops for the person as
 * is safe: one approval for the plan, its own yes only for what replaces something live, costs money or
 * publishes, and hand-offs that check themselves.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { isConfigured, PROVIDERS, type ProviderId } from "./config.js";
import { advance, applyStep, approvePlan, completeHandoff, createPlan, DeploySpec, getPlan, renderPlan, rollback, verify } from "./plan.js";
import * as appstore from "./providers/appstore.js";
import * as codemagic from "./providers/codemagic.js";
import * as github from "./providers/github.js";
import * as hostinger from "./providers/hostinger.js";
import * as play from "./providers/play.js";
import * as render from "./providers/render.js";
import * as stripe from "./providers/stripe.js";
import * as vercel from "./providers/vercel.js";
import * as xtool from "./providers/xtool.js";

const WHOAMI: Record<ProviderId, (signal: AbortSignal) => Promise<string>> = {
  github: github.whoami,
  vercel: vercel.whoami,
  render: render.whoami,
  stripe: stripe.whoami,
  hostinger: hostinger.whoami,
  appstore: appstore.whoami,
  play: play.whoami,
  xtool: () => xtool.whoami(),
  codemagic: codemagic.whoami
};

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const PlanId = z.string().min(1).describe("Plan ID from shipyard_plan_deploy");

function createServer(): McpServer {
  const server = new McpServer({ name: "shipyard-mcp-server", version: "0.2.0" });

  server.registerTool(
    "shipyard_status",
    {
      title: "Provider status",
      description:
        "Check which providers are connected and that each credential works. For a provider that is not connected, says which environment variables to set and how to make the narrowest token. Call this first.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ctx => {
      const ids = Object.keys(PROVIDERS) as ProviderId[];
      const rows = await Promise.all(
        ids.map(async id => {
          const info = PROVIDERS[id];
          if (!isConfigured(id)) return `- ✗ ${info.name}: not connected. Set ${info.required.join(", ")}. ${info.setup}`;
          try {
            return `- ✓ ${info.name}: ${await WHOAMI[id](ctx.mcpReq.signal)}`;
          } catch (error) {
            return `- ✗ ${info.name}: ${error instanceof Error ? error.message : String(error)}`;
          }
        })
      );
      return text(["# Providers", ...rows].join("\n"));
    }
  );

  server.registerTool(
    "shipyard_plan_deploy",
    {
      title: "Plan a deploy",
      description: `Plan a deploy for an app across GitHub, Vercel or Render, Hostinger DNS, Stripe webhooks, App Store Connect and Google Play. Mobile apps build locally (xtool, or an .aab you made) or on Codemagic, which also uploads to the stores.

First it reads every provider the plan touches, changing nothing: what already exists decides which steps are needed, and anything that would stop the deploy halfway (a missing token, a domain not in Hostinger, a clashing DNS record) is reported now. Each step is one of:
  - auto: runs by itself (reads, waits, and what follows from a yes already given)
  - plan: creates something new; runs once the person approves the whole plan (shipyard_approve_plan)
  - confirm: replaces something live, costs money or publishes; needs its own yes, which the person can give together with the plan approval
  - handoff: only the person can do it (what no API offers, store submissions); Shipyard checks the result itself where it can

Show the person the whole plan, with its approval code, before approving it.

Example: web app on Vercel at app.example.com with a Stripe webhook:
  {app_name: "my-app", repo: "me/my-app", web: {host: "vercel", domain: "app.example.com"}, stripe: {events: ["checkout.session.completed"]}}`,
      inputSchema: DeploySpec,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (spec, ctx) => {
      const plan = await createPlan(spec, ctx.mcpReq.signal);
      return text(`${renderPlan(plan)}\n\nplan_id: "${plan.id}"`);
    }
  );

  server.registerTool(
    "shipyard_approve_plan",
    {
      title: "Approve a plan and start it",
      description:
        "Call only after the person has seen the plan and agreed to it. Approves every 'plan' step at once, plus the 'confirm' steps the person agreed to by name (also_confirm), then runs everything that can run. The approval code must be the one the plan shows: if the plan changed, so did its code.",
      inputSchema: z.strictObject({
        plan_id: PlanId,
        approval_code: z.string().min(1).describe("The approval code the plan shows"),
        also_confirm: z.array(z.string()).default([]).describe("IDs of confirm steps the person explicitly agreed to along with the plan")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async ({ plan_id, approval_code, also_confirm }, ctx) => {
      const plan = getPlan(plan_id);
      return text(`${await approvePlan(plan, approval_code, also_confirm, ctx.mcpReq.signal)}\n\n${renderPlan(plan)}`);
    }
  );

  server.registerTool(
    "shipyard_get_plan",
    {
      title: "Show a plan",
      description: "Show every step of a plan with its kind, status and latest result. Plans are saved, so this works after a restart.",
      inputSchema: z.strictObject({ plan_id: PlanId }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ plan_id }) => text(renderPlan(getPlan(plan_id)))
  );

  server.registerTool(
    "shipyard_advance",
    {
      title: "Run what can run",
      description:
        "Run every step whose prerequisites are done and that needs no new yes: automatic steps, steps of an approved plan, confirmed steps, and the checks of the person's hand-offs. Web, iOS and Android all move forward. Lists what waits on the person. Safe to call repeatedly; call again while builds or DNS are in progress.",
      inputSchema: z.strictObject({ plan_id: PlanId }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ plan_id }, ctx) => {
      const plan = getPlan(plan_id);
      return text(`${await advance(plan, ctx.mcpReq.signal)}\n\n${renderPlan(plan)}`);
    }
  );

  server.registerTool(
    "shipyard_apply_step",
    {
      title: "Run one step",
      description:
        "Run one step: a confirm step once the person agreed to it, or a step to retry after a failure. Without confirm, a confirm step only describes what it would change: show that to the person and pass confirm=true only after they agree. Plan steps need the plan approved; a hand-off returns its instructions, or checks whether it is done.",
      inputSchema: z.strictObject({
        plan_id: PlanId,
        step_id: z.string().min(1).describe("Step ID, e.g. 'vercel.update'"),
        confirm: z.boolean().default(false).describe("true only after the person agreed to this confirm step")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async ({ plan_id, step_id, confirm }, ctx) => text(await applyStep(getPlan(plan_id), step_id, confirm, ctx.mcpReq.signal))
  );

  server.registerTool(
    "shipyard_complete_handoff",
    {
      title: "Report a hand-off done",
      description:
        "Call when the person says they finished a hand-off. Most hand-offs check themselves on every shipyard_advance; this is for the ones no API can see (submitting for review), or to check one right away.",
      inputSchema: z.strictObject({ plan_id: PlanId, step_id: z.string().min(1).describe("Hand-off step ID") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ plan_id, step_id }, ctx) => text(await completeHandoff(getPlan(plan_id), step_id, ctx.mcpReq.signal))
  );

  server.registerTool(
    "shipyard_rollback",
    {
      title: "Roll back a plan",
      description:
        "Undo, newest first, everything this plan created or changed that an API can reverse (projects, services, domains, DNS records, webhooks, bundle IDs, TestFlight assignments), and list what the person reverses by hand. Without confirm it only describes; pass confirm=true after the person agrees.",
      inputSchema: z.strictObject({
        plan_id: PlanId,
        confirm: z.boolean().default(false).describe("true only after the person agreed to the rollback")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async ({ plan_id, confirm }, ctx) => text(await rollback(getPlan(plan_id), confirm, ctx.mcpReq.signal))
  );

  server.registerTool(
    "shipyard_verify",
    {
      title: "Verify a deploy",
      description: "Check that the deployed app answers on its health path and that the Stripe webhook is enabled.",
      inputSchema: z.strictObject({ plan_id: PlanId }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ plan_id }, ctx) => {
      const lines = await verify(getPlan(plan_id), ctx.mcpReq.signal);
      return text(lines.join("\n") || "Nothing to verify: this plan has no web app.");
    }
  );

  return server;
}

serveStdio(createServer);
console.error("shipyard-mcp-server running on stdio");
