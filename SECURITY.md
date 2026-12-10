# Security Policy

shipyard-mcp-server holds credentials for deploy, DNS, payment and app-store accounts, so security bugs here can be serious.

## Reporting a vulnerability

**Do not open a public issue.** Report it privately on GitHub: the repo's **Security** tab → **Report a vulnerability**.

Include what an attacker could do, the steps to reproduce, and the version or commit. You should get a reply within a week.

## What counts

- A secret (token, key, webhook signing secret) appearing in tool output, logs or files.
- A `plan` step running before the plan is approved, a `confirm` step running without its own yes, an approval carrying over to a plan that changed, or a `handoff` step being skipped.
- A secret written into a saved plan file.
- Content from a provider (a repo name, a build log, an API error) that can make the model run steps the person didn't approve.
- A credential being sent anywhere other than its own provider.
- Any step that can buy something, move money or create an account.

## Supported versions

Only the latest commit on `main` gets fixes while the project is pre-1.0.
