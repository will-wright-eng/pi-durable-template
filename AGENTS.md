# AGENTS.md

Guidance for coding agents working in this repository. See [README.md](README.md) for purpose and setup.

## What this repository is

A template that the `new-pi-durable-agent` skill copies and adapts into one tightly scoped agent, from a
`SPECIFICATION.md` written with the `agent-specification` skill. Changes here should
keep the template small and generic; anything specific to one agent belongs in `SPECIFICATION.md` and `src/agent.ts`.

## Design decisions

- **Two files define an agent.** `SPECIFICATION.md` (prose, loaded as instructions) and `src/agent.ts` (the same
  limits in code). The rest of `src/` is shared runtime and stays agent-agnostic. `check` compares the names the two
  state (agent, tools, memory documents) through `agreementProblems` in `src/definition.ts`; the rest is prose and is
  kept in step by reading.
- **Input is checked in code, like output.** `acceptCheck` runs before the model and `doneCheck` after it, both as
  shell commands in the workspace. A failed accept-check still consumes the wake's inbox tasks, as every other failed
  wake does, so a queue trigger cannot refire on them forever; the journal keeps their text.
- **A `file_drop` trigger requires a standing task**, because a dropped file puts nothing in the inbox.
- **Limits are enforced in code, not in the prompt.** Tool allowlist, workspace boundary and budgets live in
  `src/guard.ts` and `src/wake.ts`.
- **One wake, then exit.** `src/wake.ts` is plain sequential code. Each step that must not repeat is committed before
  the next, so a killed wake is finished by the next one.
- **The transcript is disposable.** What the next wake needs lives in memory documents and the run journal
  (`src/memory.ts`).
- **All artifacts live in `.agent/`** in the repository root: env file, SQLite database, inbox, lock, logs, backups.
- **The inbox is a directory of files**, because only one process may write a pi-durable database at a time.
- **No shell tool.** A tool takes its file path in an argument named `path`, which the guard checks against the
  workspace.
- **POSIX only**, except the launchd generator in `src/service.ts`.

The CLI command names, the Makefile targets, the specification's section headings and the `AgentDefinition` shape
(`src/definition.ts`) are the contract the skill relies on. Change them deliberately.

## Working here

```bash
make test        # includes the kill test
make lint
make typecheck
make dry-run     # needs SPECIFICATION.md and .agent/env; see README
```

`.pre-commit-config.yaml` runs the lint and the workflow audit (zizmor); `prek run --all-files` runs both.

Runtime is Bun. Dependency versions are pinned exactly, since pi-durable is experimental.

## pi-durable reference

The installed README at `node_modules/@earendil-works/pi-durable/README.md` is the primary reference, and the type
definitions beside it are authoritative. Confirm an API there before using it.

| Capability | Entry point | Used here |
|---|---|---|
| Harness over storage, resume after a crash | `Harness.open`, `harness.resume` | `src/wake.ts` |
| SQLite storage, one file | `openNodeSqliteStorage` (`/storage/sqlite/node`) | `src/wake.ts`, `src/cli.ts` |
| Idempotent input | `submit` / `admit` with `requestId` | `src/wake.ts` |
| Typed durable state | `defineDoc`, `defineDocFamily`, `tx.doc`, `harness.snapshot` | `src/memory.ts` |
| Tools | `defineTool`, `replay: "safe"`, built-in `read` / `write` / `edit` (`/tools`) | `src/agent.ts`, `src/memory.ts` |
| Blocking a tool call | `hook(ToolTask, { beforeTool })` | `src/guard.ts` |
| Step limit, instructions, model, cwd | `conversation.configure` (`maxTurns`, ...) | `src/wake.ts` |
| Spend | `UsageDoc`, `harness.watchDoc` | `src/wake.ts` |
| Stopping a run | `conversation.abort`, tool `control.terminate` | `src/wake.ts`, `src/memory.ts` |
| Fresh context | `conversation.reset` | `src/wake.ts` |
| Read-only viewer | `Harness.open(..., { readOnly: true })` | `src/cli.ts` |
| Scripted model for tests | `fauxProvider` (pi-ai `/providers/faux`) | `src/models.ts`, `test/` |
| Cloudflare AI Gateway | `cloudflareAIGatewayProvider` (pi-ai) | `src/models.ts` |

Available but unused: custom durable tasks (`defineTask`), sleeping and signals, tools that park, subagents and child
tasks, compaction, forks, code mode, generation hooks (`onYield`, `afterTools`, `afterRun`).

## References

- [README.md](README.md)
- [Example specification](docs/SPECIFICATION.example.md)
- [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) and its
  [specification](https://github.com/earendil-works/pi/blob/main/packages/durable/docs/spec.md)
- [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai)
- [agent-specification skill](https://github.com/will-wright-eng/skills/tree/main/skills/agent-specification)
- [new-pi-durable-agent skill](https://github.com/will-wright-eng/skills/tree/main/skills/new-pi-durable-agent)
