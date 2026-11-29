# pi-durable-template

A minimal template for long-running, tightly scoped backend agents: an agent that wakes, works, records what it
learned, and exits.

It is meant to be used with the
[`new-pi-durable-agent`](https://github.com/will-wright-eng/skills/tree/main/skills/new-pi-durable-agent) skill from
[will-wright-eng/skills](https://github.com/will-wright-eng/skills). The skill interviews you, writes a
one-page `SPECIFICATION.md`, and adapts this template to it. The template supplies everything that stays the same
between agents.

## How it fits together

| Piece | Role |
|---|---|
| `SPECIFICATION.md` | The agent's scope in prose: job, non-goals, trigger, workspace, output, tools, done check, budget, memory, escalation. Written by the skill and loaded as the agent's instructions on every wake. Not shipped; see [the example](docs/SPECIFICATION.example.md). |
| `src/agent.ts` | The same limits in code: tool allowlist (at most 6), budgets, trigger, done-check. Rewritten by the skill. Ships as the example agent, a CHANGELOG drafter. |
| Everything else in `src/` | The fixed runtime: the wake cycle, memory and run journal, inbox, guards, service generators, CLI. |
| `.agent/` | Every artifact of the running agent: env file, SQLite database, inbox, lock, logs, backups. Gitignored, in the repository root so it is easy to inspect. |

The stack is fixed: [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) on
[Bun](https://bun.sh), Cloudflare AI Gateway for models, SQLite for storage, launchd on macOS or systemd on Linux.

## Getting started

With the skill, ask it for a new agent; it copies this template and writes `SPECIFICATION.md` and `src/agent.ts`.

To try the template on its own, use the example specification:

```bash
cp docs/SPECIFICATION.example.md SPECIFICATION.md
make env        # creates .agent/ and .agent/env; set AGENT_WORKSPACE in it
make setup      # installs dependencies and verifies .agent/, the specification and src/agent.ts
make dry-run    # one wake with a scripted model and stubbed tools; stores nothing
```

For a real wake, fill in the Cloudflare values in `.agent/env`, then:

```bash
make submit TASK="Mention the breaking change first"   # optional: queue a task for the next wake
make wake
make journal
make install    # wake on the agent's trigger from now on
```

`make help` lists every target. Each wraps `bun run agent <command>`; the commands are `check`, `wake`, `submit`,
`journal`, `memory`, `install` and `uninstall`.

## References

- [new-pi-durable-agent skill](https://github.com/will-wright-eng/skills/tree/main/skills/new-pi-durable-agent)
- [Example specification](docs/SPECIFICATION.example.md)
- [pi-durable README](https://github.com/earendil-works/pi/tree/main/packages/durable)
- [Cloudflare AI Gateway authentication](https://developers.cloudflare.com/ai-gateway/configuration/authentication/)
