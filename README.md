# shipyard-mcp-server

[![CI](https://github.com/pushthev1be/Master-deployment-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/pushthev1be/Master-deployment-MCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

![shipyard pipeline: your app spec goes to the shipyard MCP server, which runs the web lane (GitHub, Vercel or Render, Hostinger DNS, Stripe, live check), the iOS lane (xtool, App Store Connect, your review submission) and the Android lane (Play Console, Google Play)](docs/pipeline.svg)

An MCP server that turns "deploy my app" into one plan across several providers and runs it step by step:
GitHub → Vercel or Render → Hostinger DNS → Stripe webhook → App Store Connect and Google Play, with mobile builds done locally (xtool) or in the cloud on Codemagic.

It covers the cross-provider wiring: the deploy URL feeds the Stripe webhook, the webhook's signing secret goes into the host's env vars (never through the chat), and the DNS records match the host the domain is attached to.

## Every step has one of three kinds

| Kind | Who acts | Examples |
|---|---|---|
| **auto** | `shipyard_advance` runs it | check the repo, set env vars, wait for a build, wait for HTTPS |
| **approval** | runs only with `confirm=true`, after you say yes | create a project, deploy, write DNS, create a webhook, release to Play |
| **handoff** | you, because no API exists or it shouldn't be automated | create the App Store app record, first Play upload, buy a domain, submit for review |

A handoff can be checked: when you report it done, the server confirms the result (the app record exists, the service account has access) before moving on.

## Tools

| Tool | What it does |
|---|---|
| `shipyard_status` | Which providers are connected, whether each credential works, how to connect the rest |
| `shipyard_plan_deploy` | Build the plan from an app spec. Changes nothing |
| `shipyard_advance` | Run every ready automatic step; list what waits on you |
| `shipyard_apply_step` | Run one step; approval steps preview until `confirm=true` |
| `shipyard_complete_handoff` | Report a handoff done; verified where possible |
| `shipyard_get_plan` | Show the plan and each step's status |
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
1. Hands you one setup step: add the repo to Codemagic and commit a `codemagic.yaml` whose workflows sign the app and publish to App Store Connect and Google Play. Signing files and keys stay in Codemagic's encrypted settings. The server checks that the app exists before moving on.
2. Starts each build only after you approve it, because builds use your Codemagic minutes.
3. Waits for the build to finish. If it fails, the start step resets, so you can fix the problem and approve a new build.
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

Then gate the risky tool in `.claude/settings.json`, so you approve each change even if the model passes `confirm=true` too early:

```json
{
  "permissions": {
    "allow": ["mcp__shipyard__shipyard_status", "mcp__shipyard__shipyard_plan_deploy", "mcp__shipyard__shipyard_get_plan", "mcp__shipyard__shipyard_verify", "mcp__shipyard__shipyard_advance"],
    "ask": ["mcp__shipyard__shipyard_apply_step", "mcp__shipyard__shipyard_complete_handoff"]
  }
}
```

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

The plan comes out as:

```
○ github.repo [auto] Check me/my-app on GitHub
○ vercel.github_access [handoff] Let vercel read the repo
○ vercel.create [approval] Create the vercel project
○ vercel.env [auto] Set 1 env var(s) on vercel
○ vercel.deploy [approval] Deploy to production on vercel
○ vercel.live [auto] Wait for the deploy to go live
○ vercel.domain [approval] Attach app.example.com on vercel
○ hostinger.zone [auto] Check example.com is in your Hostinger account
○ hostinger.dns [approval] Point app.example.com at vercel
○ shipyard.https [auto] Wait for https://app.example.com to answer
○ stripe.webhook [approval] Create the Stripe webhook endpoint
○ vercel.webhook_secret [auto] Store the signing secret as STRIPE_WEBHOOK_SECRET on vercel
○ vercel.redeploy [approval] Redeploy with the secret
○ vercel.live_again [auto] Wait for the redeploy
○ shipyard.verify [auto] Verify the web app
○ play.console [handoff] Set up the app in Play Console
○ play.release [approval] Release C:/builds/app-release.aab to the internal track
```

## Status of this prototype

Verified:
- Builds with TypeScript strict mode on MCP SDK v2.
- `npm run smoke` passes with no real credentials. It covers planning, dependency order, approval and handoff gates, error messages, and one real 401 from Stripe.
- The Hostinger DNS body and the Render and Vercel endpoints were checked against their API docs.

Not yet verified:
- No step has run against real accounts. Try test-mode Stripe and a throwaway Vercel project first.
- xtool build flags are unconfirmed: the default `dev build` may need changing in `XTOOL_BUILD_ARGS` (check `xtool help dev`).
- With `build_with: "xtool"`, the iOS upload is a handoff (Transporter or `altool` on a Mac). Codemagic automates it.
- The Codemagic steps follow its v3 API schema but haven't run against a real Codemagic account.
- Plans live in memory and are lost when the server restarts.
- Credentials come from env vars. Real "connect" buttons would need an OAuth flow per provider, which is the next big piece for a product.

## Contributing

Contributions are welcome, especially new providers and the unverified items above. Start with [CONTRIBUTING.md](CONTRIBUTING.md): it covers setup, the safety rules every step must follow, and a walkthrough for adding a provider. Please read the [Code of Conduct](CODE_OF_CONDUCT.md), and report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The platform logos in the diagram come from [Simple Icons](https://simpleicons.org) (CC0) and remain trademarks of their owners. Using them here does not imply endorsement.
