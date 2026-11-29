# pi-durable-template

A minimal template for long-running, tightly scoped backend agents. Copy it, write a one-page specification, and you
have an agent that wakes, works, records what it learned, and exits.

It favors a small fixed stack and hard limits over flexibility:

| Part | Choice |
|---|---|
| Runtime | [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) 1.7.0 on [Bun](https://bun.sh) >= 1.4 |
| Model | Cloudflare AI Gateway, through pi-ai's `cloudflare-ai-gateway` provider |
| Storage | SQLite, one database file per agent |
| Host | macOS under launchd, or Linux under systemd, with the same code |

Out of scope: browser use, computer use, remote sandboxes, subagents, MCP, web UI, webhooks.

## Quickstart

```bash
make env        # creates .agent/ and .agent/env; set AGENT_WORKSPACE in it, the Cloudflare values can wait
make setup      # installs dependencies, then verifies .agent/, .agent/env, src/agent.ts and SPECIFICATION.md
make submit TASK="Mention the breaking change first"
make dry-run    # scripted model, stubbed tools, nothing stored
```

For a real wake, fill in the Cloudflare values in `.agent/env`, then:

```bash
make wake
make journal
make install    # wake on the trigger from now on
```

`make help` lists every target.

## Where the artifacts live

Everything the agent produces stays in `.agent/` in the repository root, so it can be inspected while developing.
The directory is gitignored.

| Path | Content |
|---|---|
| `.agent/env` | Workspace path, Cloudflare credentials, model. Created by `make env` from `.env.example`. |
| `.agent/agent.sqlite` | The pi-durable database: transcript, memory documents, run journal, wake state. |
| `.agent/inbox/` | Tasks waiting for the next wake, one file each. |
| `.agent/wake.lock` | Pid of the running wake. |
| `.agent/logs/wake.log` | Output of wakes started by the service. |
| `.agent/backups/` | Database copies made by `make backup` and `make fresh`. |

`sqlite3 .agent/agent.sqlite` opens the database directly.

## Commands

These names are a stable contract; the `new-pi-durable-agent` skill depends on them. Each has a `make` target that
loads `.agent/env` first; `bun run agent <command>` does the same.

| Command | What it does |
|---|---|
| `bun run agent check` | Verify the definition's limits, the specification's sections, `.agent/`, `.agent/env` and the environment. |
| `bun run agent wake [--dry-run]` | Run one wake. `--dry-run` scripts the model, stubs the tools, skips the done-check and stores nothing. |
| `bun run agent submit <text>` | Put a task in the inbox for the next wake. Reads stdin when no text is given. |
| `bun run agent journal [-n N] [--json]` | Show the run journal, newest last. |
| `bun run agent memory` | Show the memory documents. |
| `bun run agent install [--print] [--platform launchd\|systemd]` | Install the wake service. `--print` only shows the files. |
| `bun run agent uninstall` | Remove the wake service. |

Make-only targets: `env`, `setup`, `dry-run`, `status`, `service` (print the service files), `backup`, `fresh`
(back up, then delete the database), `typecheck`, `test`.

`wake` exits 0 for `done` and `idle`, 2 for `escalated`, 75 when another wake holds the lock, and 1 otherwise.

## The two files that define an agent

An agent is this template plus two files. Everything else stays untouched.

### `SPECIFICATION.md`: the scope, in prose

Loaded as the agent's instructions on every wake; the agent refuses to start without it. It must have these `##`
sections, which `check` verifies:

| Section | Content |
|---|---|
| Name | The agent's name. |
| Job | One sentence. |
| Non-goals | What it must not do. |
| Trigger | Exactly one: timer, file drop, or queue. |
| Workspace | The one directory it works in. |
| Output | Exactly one output, for example a file or a draft PR. |
| Tools | The allowlist, at most 6. |
| Done check | The command whose exit code decides success. |
| Budget | Tokens, wall time and steps per wake. |
| Memory | The documents carried between wakes, and what each is for. |
| Escalation | When to stop and ask a human. |

### `src/agent.ts`: the limits, in code

The specification states the limits; this file enforces them. Its shape is `AgentDefinition` in `src/definition.ts`:

| Field | Type | Enforced by |
|---|---|---|
| `name` | lowercase, digits, dashes | `check`; names the service |
| `trigger` | `timer` (`everySeconds`), `file_drop` (`path`), or `queue` | the generated service |
| `output` | `file` (`path`), `commit` or `draft_pr` (`branch`) | stated to the agent; verified by `doneCheck` |
| `tools` | at most 6 pi-durable tools | a `beforeTool` hook blocks anything else |
| `doneCheck` | shell command, run in the workspace | its exit code sets the wake's outcome |
| `budget` | `tokens`, `wallSeconds`, `steps` | the wake aborts the run |
| `memory` | document names | `remember` rejects other names |
| `standingTask` | optional text | what a wake does when the inbox is empty |
| `dryRun` | scripted model | used by `wake --dry-run` |

The shipped example watches one git repository and keeps `CHANGELOG.draft.md` current.

Two tools are always present and do not count toward the 6: `remember` (replace a memory document) and `escalate`
(stop the wake and record why).

## The wake cycle

`src/wake.ts` is plain sequential code. Each step that must not repeat is committed before the next starts:

1. Take the lock (`wake.lock`); a second wake exits with 75.
2. Open the SQLite database.
3. Restore state. If the last wake was killed, continue it instead of starting a new one.
4. Load the memory documents.
5. Drain the inbox into the wake's task list.
6. Reset the transcript, then submit one briefing: memory, tasks, output, done-check.
7. Run the agent under the budgets.
8. Run the done-check.
9. Append the journal entry and clear the wake state, in one commit.
10. Close and exit.

A wake killed at any point is finished by the next one. Tool calls that completed are not run again; a call that was
in flight is reported to the model as interrupted unless the tool declares `replay: "safe"`.

Budgets are enforced in code:

- **Steps** use pi-durable's `maxTurns`.
- **Tokens** are checked after every model response against the conversation's usage ledger, so a wake can overshoot
  by one response.
- **Wall time** is a timer per process; a resumed wake gets a fresh allowance.

## The memory convention

The transcript is disposable: every wake starts by resetting it. Anything the next wake needs lives in:

- **Memory documents**, named in `agent.memory`. The wake reads them first and puts them in the briefing. The agent
  rewrites them with `remember`, and is told to do so before it finishes.
- **The run journal**, one entry per wake: outcome, tasks, tokens, done-check exit code, and the final answer. Written
  by the wake itself, never by the model. It keeps the newest 500 entries.

Both are pi-durable documents in the agent's database.

## Workspace boundary

Tools run with the workspace as their working directory. Before any tool call, a hook resolves its `path` argument,
following symlinks, and blocks the call when the result is outside the workspace. A tool you add must therefore take
its file path in an argument named `path`.

`bash` is deliberately not offered: a shell command cannot be confined this way. Write a narrow tool instead, as
`git_log` in `src/agent.ts` does.

## Copy the template into a new project

1. Copy the repository without `.git`, `node_modules` and `.agent`.
2. Rewrite `SPECIFICATION.md`, keeping the section headings.
3. Rewrite `src/agent.ts` to match it.
4. Set `name` in `package.json`, then run `make env`, fill in `.agent/env`, and run `make setup`.
5. Run `make dry-run`, then `make wake`, then `make install`.

## Move to Linux

The agent code is POSIX-only; the launchd generator is the one macOS-specific part.

1. Copy the project. Include `.agent/` if the agent should keep its memory and configuration.
2. Update `AGENT_WORKSPACE` in `.agent/env`.
3. Run `make setup && make install`. It writes a oneshot service plus a `.timer` (timer trigger) or
   `.path` unit (file drop and queue) to `~/.config/systemd/user` and enables it.
4. Run `loginctl enable-linger $USER` so the units run while you are logged out.

## Tests

```bash
bun test          # includes the kill test: SIGKILL mid-tool, restart, assert nothing committed is redone
bun run typecheck
```

## Limits worth knowing

- pi-durable is marked experimental and changes without notice; the versions are pinned exactly.
- One process may write the database at a time. The lock covers `wake`; `journal` and `memory` open it read-only.
- The inbox is a directory of files beside the database, so `submit` is safe while a wake runs.
- The service files hold absolute paths into the repository, so reinstall after moving it.
- The gateway token is sent as `cf-aig-authorization` with no upstream key, so the gateway must hold the provider's
  key (stored keys).

## References

- [pi-durable README](https://github.com/earendil-works/pi/tree/main/packages/durable)
- [pi-durable specification](https://github.com/earendil-works/pi/blob/main/packages/durable/docs/spec.md)
- [pi-ai README](https://github.com/earendil-works/pi/tree/main/packages/ai)
- [Cloudflare AI Gateway authentication](https://developers.cloudflare.com/ai-gateway/configuration/authentication/)
- [launchd.plist(5)](https://keith.github.io/xcode-man-pages/launchd.plist.5.html)
- [systemd.timer](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html) and
  [systemd.path](https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html)
