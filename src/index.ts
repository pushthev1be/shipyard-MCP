#!/usr/bin/env node
/**
 * shipyard-mcp-server: plans a deploy across several providers and runs it step by step.
 * Steps are automatic, need the person's approval, or are handed off to the person.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { isConfigured, PROVIDERS, type ProviderId } from "./config.js";
import { advance, applyStep, completeHandoff, createPlan, DeploySpec, getPlan, renderPlan, verify } from "./plan.js";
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
  const server = new McpServer({ name: "shipyard-mcp-server", version: "0.1.0" });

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
      description: `Build an ordered deploy plan for an app across GitHub, Vercel or Render, Hostinger DNS, Stripe webhooks, App Store Connect and Google Play. Mobile apps build locally (xtool, or an .aab you made) or on Codemagic, which also uploads to the stores. Nothing changes yet.

Each step is one of:
  - auto: shipyard_advance runs it
  - approval: shipyard_apply_step runs it only with confirm=true, after the person agrees
  - handoff: only the person can do it (account setup, things no API offers); they report back with shipyard_complete_handoff

Example: web app on Vercel at app.example.com with a Stripe webhook:
  {app_name: "my-app", repo: "me/my-app", web: {host: "vercel", domain: "app.example.com"}, stripe: {events: ["checkout.session.completed"]}}`,
      inputSchema: DeploySpec,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async spec => {
      const plan = createPlan(spec);
      return text(`${renderPlan(plan)}\n\nNext: call shipyard_advance with plan_id "${plan.id}".`);
    }
  );

  server.registerTool(
    "shipyard_get_plan",
    {
      title: "Show a plan",
      description: "Show every step of a plan with its kind, status and latest result.",
      inputSchema: z.strictObject({ plan_id: PlanId }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ plan_id }) => text(renderPlan(getPlan(plan_id)))
  );

  server.registerTool(
    "shipyard_advance",
    {
      title: "Run the automatic steps",
      description:
        "Run every automatic step whose prerequisites are done, in order. Stops at a step still in progress (a build, DNS) or a failure, and lists the approval and handoff steps that wait on the person. Safe to call repeatedly.",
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
        "Run one step. Without confirm, an approval step only describes what it would change: show that to the person and pass confirm=true only after they agree. A handoff step returns instructions for the person instead of running.",
      inputSchema: z.strictObject({
        plan_id: PlanId,
        step_id: z.string().min(1).describe("Step ID, e.g. 'vercel.deploy'"),
        confirm: z.boolean().default(false).describe("true only after the person approved this step")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async ({ plan_id, step_id, confirm }, ctx) => text(await applyStep(getPlan(plan_id), step_id, confirm, ctx.mcpReq.signal))
  );

  server.registerTool(
    "shipyard_complete_handoff",
    {
      title: "Report a handoff done",
      description:
        "Call when the person says they finished a handoff step. Where the server can check the work (an app record exists, the service account has access) it does, and keeps the step waiting if not.",
      inputSchema: z.strictObject({ plan_id: PlanId, step_id: z.string().min(1).describe("Handoff step ID") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ plan_id, step_id }, ctx) => text(await completeHandoff(getPlan(plan_id), step_id, ctx.mcpReq.signal))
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
