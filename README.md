# shipyard-mcp-server

[![CI](https://github.com/pushthev1be/Master-deployment-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/pushthev1be/Master-deployment-MCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

![shipyard pipeline: your app spec goes to the shipyard MCP server, which reads every provider, takes one approval for the plan, then runs the web lane (GitHub, Vercel or Render, Hostinger DNS, Stripe, live check), the iOS lane (xtool or Codemagic, App Store Connect, your review submission) and the Android lane (Play Console, a local or Codemagic build, Google Play)](docs/pipeline.svg)

An MCP server that turns "deploy my app" into one plan across several providers and runs it with as few stops for you as is safe:
GitHub → Vercel or Render → Hostinger DNS → Stripe webhook → App Store Connect and Google Play, with mobile builds done locally (xtool) or in the cloud on Codemagic.

It covers the cross-provider wiring: the deploy URL feeds the Stripe webhook, the webhook's signing secret goes into the host's env vars (never through the chat), and the DNS records match the host the domain is attached to.

## Fewer stops, same safety

1. **It reads before it asks.** Planning checks every provider the plan touches and changes nothing: the tokens work, the repo and branch exist, the domain's zone is in your Hostinger account, and what already exists (a project, a domain, DNS records, a Stripe webhook, a bundle ID, an App Store app). Anything that would stop the deploy halfway is reported before you approve. Anything already in place is marked done.
2. **One yes for the plan.** The plan shows an approval code, and `shipyard_approve_plan` with that code runs every `plan` step. The code is a hash of the spec and of every step's description, so an approval can't carry over to a plan that changed.
3. **Its own yes only where it matters.** A step that replaces something live, costs money or publishes is a `confirm` step: deploying over an existing project, replacing a DNS record, a Stripe webhook in live mode, a paid Render instance, a release to the Play production track. You can agree to these in the same answer (`also_confirm`), but each one is named.
4. **Hand-offs check themselves.** When something is yours to do (give Vercel access to the repo, create the App Store app record, set up Play Console), Shipyard looks for the result on every `shipyard_advance` and carries on by itself. Only "submit for review" needs you to say it's done.
5. **What it creates, it can remove.** Each change is logged with how to undo it. `shipyard_rollback` shows the list, then removes them newest first, and names what you'd reverse by hand (a deploy over a live site, a Play release).

How many times the deploy stops for you:

| Deploy | Before (0.1) | Now |
|---|---|---|
| The [example](#example): new web app with a domain, a Stripe test webhook and an Android internal release | 9: seven approvals, two hand-offs | 2: approve the plan, then set up Play Console |
| The same app deployed again | one approval per change | 1: approve the plan, naming its confirm steps |

If Vercel or Render can't read the repo yet, that adds one hand-off, shown only when it happens.

## Every step has one of four kinds

| Kind | Who acts | Examples |
|---|---|---|
| **auto** | runs by itself | set env vars on a new project, wait for a build or HTTPS, store the webhook secret and redeploy with it |
| **plan** | runs once you approve the plan | create a project, first deploy, attach a domain, add a DNS record, create a test-mode webhook, register a bundle ID, start a build |
| **confirm** | needs its own yes | deploy over a live project, replace a DNS record, create a live-mode webhook, use a paid Render instance, release to Play production |
| **handoff** | you; Shipyard checks the result | give a host access to the repo, create the App Store app record, set up Play Console, upload an xtool build, submit for review |

## Tools

| Tool | What it does |
|---|---|
| `shipyard_status` | Which providers are connected, whether each credential works, how to connect the rest |
| `shipyard_plan_deploy` | Read the providers and build the plan from an app spec. Changes nothing |
| `shipyard_approve_plan` | Approve the plan with its code, plus any confirm steps you named, then run it |
| `shipyard_advance` | Run what can run without a new yes, check hand-offs, list what waits on you |
| `shipyard_apply_step` | Run one step: a confirm step after its yes, or a retry after a failure |
| `shipyard_complete_handoff` | Report a hand-off no API can see, such as submitting for review |
| `shipyard_get_plan` | Show the plan and each step's status. Works after a restart |
| `shipyard_rollback` | Show, then undo, what the plan created, newest first |
| `shipyard_verify` | Health check on the live URL, Stripe webhook enabled |

## Connecting providers ("login and set access")

Each provider reads its credential from the server's environment. Use the narrowest credential that works:

| Provider | Variables | Narrowest credential |
|---|---|---|
| GitHub | `GITHUB_TOKEN` | Fine-grained token, only the deployed repos, Contents + Metadata read |
| Vercel | `VERCEL_TOKEN`, optional `VERCEL_TEAM_ID` | Token scoped to one team |
| Render | `RENDER_API_KEY`, optional `RENDER_OWNER_ID` | API key; pin the workspace with `RENDER_OWNER_ID` |
| Stripe | `STRIPE_API_KEY` | Restricted key, Webhook Endpoints: write. Start with `rk_test_…` |
| Hostinger | `HOSTINGER_API_TOKEN` | hPanel API token (domain list + DNS) |
| App Store Connect | `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY_PATH` | Team API key with App Manager role, `.p8` on disk |
| Google Play | `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH` | Service-account JSON, invited in Play Console for one app only |
| xtool | optional `XTOOL_COMMAND`, `XTOOL_BUILD_ARGS` | Local CLI. On Windows: `XTOOL_COMMAND="wsl xtool"` |
| Codemagic | `CODEMAGIC_API_TOKEN` | Account settings → API token. It has no scopes, so it can do whatever your team role allows |

App secrets don't have to go through the chat. In the spec, `web.secret_env: {"DATABASE_URL": "MYAPP_DATABASE_URL"}` copies the value from the server's own environment.

Plans are saved to `~/.shipyard/plans` (or `SHIPYARD_STATE_DIR`), readable only by you and without secrets, so a restart doesn't lose them. The Stripe signing secret stays in memory: if the server restarts between creating the webhook and storing the secret, that step says how to recover.

## Building mobile apps on Codemagic

Codemagic builds on Macs in the cloud, so it fills the gap a Windows or Linux machine can't: building, signing and uploading an iOS app. Set `build_with: "codemagic"` and name the workflow from your `codemagic.yaml`:

```json
{
  "app_name": "my-app",
  "repo": "me/my-app",
  "codemagic": { "app_id": "<id from the app's URL in Codemagic>" },
  "ios": { "bundle_id": "com.example.myapp", "app_name": "My App", "testflight_group": "Internal", "build_with": "codemagic", "codemagic_workflow": "ios-release" },
  "android": { "package_name": "com.example.myapp", "build_with": "codemagic", "codemagic_workflow": "android-release" }
}
```

The plan then:
1. Hands you one setup step: add the repo to Codemagic and commit a `codemagic.yaml` whose workflows sign the app and publish to App Store Connect and Google Play. Signing files and keys stay in Codemagic's encrypted settings. Shipyard notices by itself once the app exists in Codemagic.
2. Starts each build once you approve the plan. Builds use your Codemagic minutes, which the plan says.
3. Waits for the build to finish. If it fails, the step that started it is marked failed too: fix the problem, then start a new build with `shipyard_apply_step`.
4. For iOS, carries on as usual: waits for Apple's processing, then gives the build to your TestFlight group.

On Android, the track and release status come from `codemagic.yaml`, not the spec. Google still requires the first upload to be done by hand in Play Console.

## Setup

```powershell
npm install
npm run build
npm run smoke
```

Add the server to Claude Code with only the providers you use. Keep the tokens out of git:

```powershell
claude mcp add shipyard --env GITHUB_TOKEN=... --env VERCEL_TOKEN=... --env STRIPE_API_KEY=rk_test_... -- node C:\path\to\shipyard-mcp-server\dist\index.js
```

Then have your client ask you before any tool that changes something, in `.claude/settings.json`. That way the model can't approve a plan or a confirm step for you, even if it tries. `shipyard_approve_plan` is the one prompt a typical deploy needs:

```json
{
  "permissions": {
    "allow": ["mcp__shipyard__shipyard_status", "mcp__shipyard__shipyard_plan_deploy", "mcp__shipyard__shipyard_get_plan", "mcp__shipyard__shipyard_verify", "mcp__shipyard__shipyard_advance"],
    "ask": ["mcp__shipyard__shipyard_approve_plan", "mcp__shipyard__shipyard_apply_step", "mcp__shipyard__shipyard_rollback", "mcp__shipyard__shipyard_complete_handoff"]
  }
}
```

`shipyard_advance` is safe to allow: it never runs a step that still needs a yes.

## Example

> Deploy me/my-app to Vercel at app.example.com with a Stripe checkout webhook, and push the Android build to internal testing.

```json
{
  "app_name": "my-app",
  "repo": "me/my-app",
  "web": { "host": "vercel", "domain": "app.example.com", "secret_env": { "DATABASE_URL": "MYAPP_DATABASE_URL" } },
  "stripe": { "events": ["checkout.session.completed"] },
  "android": { "package_name": "com.example.myapp", "aab_path": "C:/builds/app-release.aab" }
}
```

The plan comes out as (long descriptions shortened):

```
# Plan 3f2a91c0: my-app

Approval code: 7d41e0b9a2. Show the person this plan; if they agree, call shipyard_approve_plan with this code.

auto = runs by itself · plan = covered by the one plan approval · confirm = needs its own yes · handoff = the person does it, Shipyard checks
○ vercel.create [plan] Create the vercel project
    Create Vercel project "my-app" linked to me/my-app.
○ vercel.env [auto] Set 1 env var(s) on vercel
○ vercel.deploy [plan] First production deploy on vercel
    Deploy main to the new project.
○ vercel.live [auto] Wait for the deploy to go live
○ vercel.domain [plan] Attach app.example.com on vercel
    Add app.example.com to the vercel project so it serves it and issues a certificate.
○ hostinger.dns [plan] Point app.example.com at vercel
    Add a CNAME record "app" in example.com pointing at vercel. There is none today.
○ shipyard.https [auto] Wait for https://app.example.com to answer
○ stripe.webhook [plan] Create the Stripe webhook endpoint
    Register <public URL>/api/stripe/webhook for checkout.session.completed in Stripe test mode.
○ vercel.webhook_secret [auto] Store the signing secret as STRIPE_WEBHOOK_SECRET on vercel
○ vercel.redeploy [auto] Redeploy with the secret
○ vercel.live_again [auto] Wait for the redeploy
○ shipyard.verify [auto] Verify the web app
○ play.console [handoff] Set up the app in Play Console
    In Play Console, create the app with package com.example.myapp and complete the App content forms. …
○ play.release [plan] Release C:/builds/app-release.aab to the internal track
    Upload C:/builds/app-release.aab and create a draft release on internal.

For the person (Shipyard notices each one done by itself where it can):
- play.console: Set up the app in Play Console
```

You say yes once, and the web lane runs to the end. Meanwhile you set up Play Console; the next `shipyard_advance` notices and releases the build. If the project had already existed on Vercel, `vercel.update [confirm]` would replace the create and first deploy, and if `app` already had a DNS record, `hostinger.dns` would be a confirm step showing what it replaces.

## Status of this prototype

Verified:
- Builds with TypeScript strict mode on MCP SDK v2.
- `npm run smoke` passes with no real credentials. Part one runs with nothing connected: preflight blockers, plan shapes and kinds, input errors, and one real 401 from Stripe. Part two points the server at a local stand-in for GitHub, Vercel, Hostinger and Stripe and runs whole plans: one approval for a new app, a repo-access hand-off noticed by itself, confirm steps on a live app, refusing DNS that changed after planning, a restart that keeps the plan but not the secret, and a rollback newest first.
- The Hostinger DNS body and the Render and Vercel endpoints were checked against their API docs.

Not yet verified:
- No step has run against real accounts. Try test-mode Stripe and a throwaway Vercel project first.
- The stand-in follows the API docs, but these newer calls haven't met the real APIs: reading and deleting Hostinger records, finding a Render service by name, the wording of Vercel's error when it can't read a repo (Shipyard looks for "git", "repository" or "install"), App Store Connect deletes, and listing Play bundles.
- xtool build flags are unconfirmed: the default `dev build` may need changing in `XTOOL_BUILD_ARGS` (check `xtool help dev`).
- With `build_with: "xtool"`, the iOS upload is a handoff (Transporter or `altool` on a Mac). Codemagic automates it.
- The Codemagic steps follow its v3 API schema but haven't run against a real Codemagic account.
- Credentials come from env vars. Real "connect" buttons would need an OAuth flow per provider, which is the next big piece for a product.

## Contributing

Contributions are welcome, especially new providers and the unverified items above. Start with [CONTRIBUTING.md](CONTRIBUTING.md): it covers setup, the safety rules every step must follow, and a walkthrough for adding a provider. Please read the [Code of Conduct](CODE_OF_CONDUCT.md), and report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The platform logos in the diagram come from [Simple Icons](https://simpleicons.org) (CC0) and remain trademarks of their owners. Using them here does not imply endorsement.
