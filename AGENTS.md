## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues for `qsgy-edge/euler`; use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

This repo uses the default triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repo; domain docs live in `CONTEXT.md` and `docs/adr/`. See `docs/agents/domain.md`.

## Testing

During development and review fixes, run the smallest set of checks that covers the changed behavior and its affected callers. For documentation-only changes, inspect the diff. Reserve the full local `npm run check` for the final code candidate before push, after review blockers are resolved; reuse a passing result if the tested code and inputs are unchanged. Honor explicit test requests and required CI checks.
