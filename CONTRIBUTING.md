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
├── index.ts          # MCP tools: status, plan, advance, apply, handoff, verify
├── plan.ts           # Deploy spec, plan builder, step engine
├── config.ts         # Providers: env vars and how to make the narrowest credential
├── http.ts           # Shared fetch wrapper, error messages, JWT signing
└── providers/        # One file per provider: thin API calls, no plan logic
scripts/smoke.ts      # Offline self-check
```

- **Providers** (`src/providers/*.ts`) only call the provider's API. Each exports a `whoami(signal)` that proves the credential works, plus the calls the plan needs.
- **The plan** (`src/plan.ts`) decides the order, passes outputs between providers through `plan.ctx`, and keeps secrets in `plan.secrets`.
- **Tools** (`src/index.ts`) stay small. New behavior usually belongs in a step, not a new tool.

## Safety rules

Every step has a kind. Choosing it is the most important decision in a pull request.

| Kind | Use it when the step… |
|---|---|
| `auto` | only reads, waits, or sets values the person already chose in the spec (env vars) |
| `approval` | creates or changes something: projects, deploys, DNS, webhooks, releases, local builds |
| `handoff` | needs the person: creating accounts, paying, identity checks, legal agreements, publishing to a store, or anything with no API |

Also:

1. **Never automate sign-ups, payments, CAPTCHAs, identity checks or store submissions.** Make them handoffs, with a `run` that checks the result when the person reports it done.
2. **Secrets never appear in tool output.** Store them in `plan.secrets` and copy them provider to provider. Step summaries may name a secret, never show its value.
3. **Ask for the narrowest credential.** Each new provider's `setup` text in `config.ts` says exactly which scopes or role to grant, and nothing broader.
4. **Approval previews must be honest.** The `detail` text says what will change, and whether it costs money or replaces existing data.
5. **Errors say how to recover.** Thrown messages reach the model as-is: "X is not connected: set Y" beats "401".
6. **Steps should be safe to retry.** Reuse what already exists (see `vercel.ensureProject`), or fail with a message that says what to clean up.

## Adding a provider

Say you want to add Netlify as a web host.

1. **`src/config.ts`**: add `netlify` to `ProviderId` and `PROVIDERS`, with its env vars and the narrowest-token instructions.
2. **`src/providers/netlify.ts`**: write `whoami` and the API calls, using `request()` from `http.ts`. Check every endpoint and body against the provider's API docs, and link the doc page in your pull request.
3. **`src/index.ts`**: add it to `WHOAMI` so `shipyard_status` reports it.
4. **`src/plan.ts`**: add `netlify` to the `web.host` enum and write a `netlifyHost()` that returns a `WebHost`, like `vercelHost`. The plan builder then gives it the same steps: GitHub access, create, env, deploy, wait, domain, DNS and Stripe.
5. **`scripts/smoke.ts`**: plan a deploy with the new host and assert that its steps appear.
6. **`README.md`**: add a row to the provider table.

A provider that isn't a web host (say, a database) gets its own steps in `createPlan`, chained through `plan.ctx`. Put its connection string in `plan.secrets`.

## Pull requests

- Keep each pull request to one change. Open an issue first for anything big, such as a new tool or a change to the plan engine.
- `npm run build` and `npm run smoke` must pass. CI runs them.
- Say how you tested it. "Ran against a test-mode Stripe account" is worth more than any amount of mocking. If you couldn't test live, say so.
- Match the existing style: strict TypeScript, no `any`, small functions, comments only where the reason isn't obvious.

## Good first contributions

- **Persist plans** to disk so they survive a restart (no secrets on disk).
- **Confirm the xtool build command** and document the right `XTOOL_BUILD_ARGS`.
- **New providers:** Netlify, Cloudflare Pages and DNS, Fly.io, Railway, Supabase, Namecheap DNS.
- **OAuth connect flows** instead of pasting tokens into env vars.
- **Rollback steps** (redeploy the previous Vercel or Render deploy).

## Reporting bugs and security issues

Open a GitHub issue for bugs. For anything that could leak credentials or let a step run without approval, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
