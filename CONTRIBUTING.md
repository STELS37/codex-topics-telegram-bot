# Contributing

Thanks for wanting to improve this project.

## Before you start

- **Read [`AGENTS.md`](AGENTS.md).** It documents the invariants of session
  lifecycle, routing and queueing. Most regressions come from changing those
  without knowing the rules.
- Open an issue for anything larger than a bug fix, so we can agree on the shape
  of the change before you write it.

## Development setup

```bash
git clone https://github.com/STELS37/codex-topics-telegram-bot.git
cd codex-topics-telegram-bot
npm ci
cp .env.example .env      # a bot token is only needed for manual end-to-end runs
```

## Required checks

Every change must pass both, locally and in CI:

```bash
npm run check    # node --check on entry points
npm test         # node:test unit suite
```

## Ground rules

1. **Add a test with behaviour changes.** The suite is the specification for
   routing, fallback and lifecycle behaviour.
2. **Never weaken a negative test.** Several tests exist specifically to forbid a
   past mistake (for example, silently substituting one model family for
   another). If such a test fails, the code is wrong, not the test.
3. **No secrets, tokens, personal ids, customer names, or private hostnames** in
   code, tests, fixtures, comments or commit messages. CI fails the build on
   credential patterns.
4. **Keep new integrations opt-in.** A feature that needs external
   infrastructure must be inert unless explicitly configured, and default to off.
5. **Follow the existing style.** Two-space indent, `'use strict'` in modules,
   CommonJS `require`, no new runtime dependencies without discussion.

## Commit messages

Conventional Commits: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`.
Describe the user-visible effect, not the diff.

## Pull requests

- One logical change per PR.
- State what you verified and how (`npm test` output, manual scenario).
- Note any configuration or migration impact.
