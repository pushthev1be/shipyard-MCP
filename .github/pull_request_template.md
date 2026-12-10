## What this changes

## How I tested it

<!-- e.g. ran against a test-mode Stripe account, or "smoke test only, no live run" -->

## Checklist

- [ ] `npm run build` and `npm run smoke` pass
- [ ] New steps use the right kind: `plan` for new things, `confirm` for anything that replaces something live, costs money or publishes, `handoff` for anything only a person should do
- [ ] Steps that create something record how to undo it
- [ ] No secret can appear in tool output or logs
- [ ] New provider: narrowest-credential setup text in `config.ts`, README table updated, API docs linked above
