# Contributing to shipyard-mcp-server

Thanks for helping. This server can deploy apps, change DNS and touch payment settings with real credentials, so the rules below are mostly about safety. Read "Safety rules" before writing a step.

## Getting started

You need Node.js 20.3 or later.

```sh
git clone https://github.com/pushthev1be/Master-deployment-MCP.git
cd Master-deployment-MCP
npm install
npm run build
npm run smoke
```

`npm run smoke` needs no credentials. It starts the built server, plans a full deploy and checks the gates. CI runs the same three commands on Node 20, 22 and 24 for every pull request.

To try the server in an MCP client, see the README's Setup section. For anything live, use test accounts: a test-mode Stripe key, a throwaway Vercel or Render project, a spare domain.

## How the code is laid out

```
src/
├── index.ts          # MCP tools: status, plan, approve, advance, apply, handoff, rollback, verify
├── plan.ts           # Deploy spec, plan builder, step engine, approval code, rollback
├── preflight.ts      # Read-only checks before approval: blockers, and what already exists
├── undo.ts           # How to reverse each change a step makes
├── store.ts          # Saves plans to disk, without secrets
├── config.ts         # Providers: env vars and how to make the narrowest credential
├── http.ts           # Shared fetch wrapper, error messages, JWT signing
└── providers/        # One file per provider: thin API calls, no plan logic
scripts/smoke.ts      # Self-check: nothing connected, then a local stand-in for the providers
```

- **Providers** (`src/providers/*.ts`) only call the provider's API. Each exports a `whoami(signal)` that proves the credential works, plus the calls the plan needs.
- **Preflight** (`src/preflight.ts`) reads every provider before the plan is shown. What it finds (`Facts`) decides which steps exist and which are already done; anything that would stop the deploy halfway is a blocker.
- **The plan** (`src/plan.ts`) builds its steps from the spec and the facts alone, so a saved plan rebuilds the same steps. It passes outputs between providers through `plan.ctx` and keeps secrets in `plan.secrets`, which is never saved.
- **Tools** (`src/index.ts`) stay small. New behavior usually belongs in a step, not a new tool.

## Safety rules

Every step has a kind. Choosing it is the most important decision in a pull request: it decides how often the person is stopped, and where they must be.

| Kind | Use it when the step… |
|---|---|
| `auto` | only reads or waits, or follows directly from something the person already approved (env vars on a project the plan just created, the redeploy that picks up a secret) |
| `plan` | creates something new: a project, a first deploy, a domain, a DNS record where there is none, a test-mode webhook, a build. One approval covers them all |
| `confirm` | replaces or changes something live, costs money, or publishes: a deploy over an existing project, replacing a DNS record, live-mode Stripe, paid instances, a production release |
| `handoff` | needs the person: creating accounts, paying, identity checks, legal agreements, publishing to a store, or anything with no API |

When unsure between `plan` and `confirm`, pick `confirm`.

Also:

1. **Never automate sign-ups, payments, CAPTCHAs, identity checks or store submissions.** Make them handoffs, with a `run` that checks the result, so Shipyard notices by itself when it's done.
2. **Secrets never appear in tool output.** Store them in `plan.secrets` and copy them provider to provider. Step summaries may name a secret, never show its value.
3. **Ask for the narrowest credential.** Each new provider's `setup` text in `config.ts` says exactly which scopes or role to grant, and nothing broader.
4. **Descriptions must be honest.** The `detail` text is what the person approves: it says what will change, and whether it costs money or replaces existing data. It feeds the approval code, so changing it asks for a new approval.
5. **Errors say how to recover.** Thrown messages reach the model as-is: "X is not connected: set Y" beats "401".
6. **Look before changing, and leave a way back.** Preflight records what already exists: a step that finds its work in place is marked done, and one that would replace something is a `confirm` step. A step that creates something records how to undo it with `remember()` (see `src/undo.ts`), or sets `manualUndo` when no API can.

## Adding a provider

Say you want to add Netlify as a web host.

1. **`src/config.ts`**: add `netlify` to `ProviderId` and `PROVIDERS`, with its env vars and the narrowest-token instructions.
2. **`src/providers/netlify.ts`**: write `whoami`, the API calls, a lookup that finds an existing site (for preflight) and a delete (for rollback), using `request()` from `http.ts`. Check every endpoint and body against the provider's API docs, and link the doc page in your pull request.
3. **`src/index.ts`**: add it to `WHOAMI` so `shipyard_status` reports it.
4. **`src/plan.ts`**: add `netlify` to the `web.host` enum and write a `netlifyHost()` that returns a `WebHost`, like `vercelHost`. The plan builder then gives it the same steps: create or update, env, deploy, wait, domain, DNS and Stripe. Add its lookup to `hostFacts` in `src/preflight.ts` and its delete to `src/undo.ts`.
5. **`scripts/smoke.ts`**: add its routes to the local stand-in, then run a plan through it and roll it back.
6. **`README.md`**: add a row to the provider table.

A provider that isn't a web host (say, a database) gets its own steps in `buildSteps`, chained through `plan.ctx`. Put its connection string in `plan.secrets`.

## Pull requests

- Keep each pull request to one change. Open an issue first for anything big, such as a new tool or a change to the plan engine.
- `npm run build` and `npm run smoke` must pass. CI runs them.
- Say how you tested it. "Ran against a test-mode Stripe account" is worth more than any amount of mocking. If you couldn't test live, say so.
- Match the existing style: strict TypeScript, no `any`, small functions, comments only where the reason isn't obvious.

## Good first contributions

- **Confirm the xtool build command** and document the right `XTOOL_BUILD_ARGS`.
- **New providers:** Netlify, Cloudflare Pages and DNS, Fly.io, Railway, Supabase, Namecheap DNS.
- **OAuth connect flows** instead of pasting tokens into env vars.
- **Automatic rollback of deploys:** redeploy the previous Vercel or Render deploy instead of leaving it to the person.

## Reporting bugs and security issues

Open a GitHub issue for bugs. For anything that could leak credentials or let a step run without approval, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
