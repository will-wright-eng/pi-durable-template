import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { agent } from "./agent.ts";
import { agreementProblems, definitionProblems, loadSpecification, PROJECT_ROOT, pathsFromEnv, STATE_DIR, specificationProblems } from "./definition.ts";
import { readInbox, submitTask } from "./inbox.ts";
import { type JournalEntry, loadMemory, readJournal } from "./memory.ts";
import { gatewayModels, scriptedModels } from "./models.ts";
import { currentPlatform, installService, type Platform, serviceFiles, uninstallService } from "./service.ts";
import { runWake, WakeLocked } from "./wake.ts";

const USAGE = `Usage: bun run agent <command>

  check                     verify src/agent.ts, SPECIFICATION.md, that the two agree, and the environment
  wake [--dry-run]          run one wake; --dry-run scripts the model, stubs the tools and stores nothing
  submit <text>             put a task in the inbox for the next wake (text from stdin when omitted)
  journal [-n N] [--json]   show the run journal, newest last
  memory                    show the memory documents
  install [--print] [--platform launchd|systemd]
                            install the wake service; --print only shows the files
  uninstall                 remove the wake service
`;

const EXIT = { ok: 0, failed: 1, escalated: 2, usage: 64, locked: 75 } as const;

function flag(args: string[], name: string): boolean {
	const index = args.indexOf(name);
	if (index >= 0) args.splice(index, 1);
	return index >= 0;
}

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index < 0) return undefined;
	return args.splice(index, 2)[1];
}

function formatEntry(entry: JournalEntry): string {
	const lines = [`#${entry.wake}  ${entry.startedAt}  ${entry.outcome}  ${entry.tokens} tokens${entry.resumed > 0 ? `  resumed x${entry.resumed}` : ""}`];
	if (entry.detail !== "") lines.push(`    ${entry.detail.replace(/\n/g, "\n    ")}`);
	for (const task of entry.tasks) lines.push(`    task: ${task.split("\n")[0]}`);
	if (entry.answer !== "") lines.push(`    answer: ${entry.answer.split("\n")[0]}`);
	return lines.join("\n");
}

async function withStoredState<T>(read: (harness: Harness) => Promise<T>): Promise<T | undefined> {
	const paths = pathsFromEnv();
	if (!existsSync(paths.database)) return undefined;
	const harness = await Harness.open(
		await openNodeSqliteStorage(paths.database),
		{ models: createModels(), registry: createRegistry(), readOnly: true },
		BACKGROUND_CONTEXT,
	);
	try {
		return await read(harness);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

function check(): number {
	const problems = [...definitionProblems(agent), ...specificationProblems()];
	if (specificationProblems().length === 0) problems.push(...agreementProblems(agent, loadSpecification()));
	const notes: string[] = [];
	const stateDir = process.env.AGENT_STATE_DIR || STATE_DIR;
	if (!existsSync(stateDir) || !statSync(stateDir).isDirectory()) problems.push(`${stateDir}/ is missing (run \`make env\`)`);
	else if (!existsSync(join(stateDir, "env"))) problems.push(`${join(stateDir, "env")} is missing (run \`make env\`)`);
	try {
		const paths = pathsFromEnv();
		if (!existsSync(paths.workspace)) problems.push(`AGENT_WORKSPACE ${paths.workspace} does not exist`);
	} catch (error) {
		problems.push((error as Error).message);
	}
	try {
		gatewayModels();
	} catch (error) {
		notes.push(`model (needed for a real wake, not for --dry-run): ${(error as Error).message.split("\n")[0]}`);
	}
	for (const note of notes) console.log(`note: ${note}`);
	for (const problem of problems) console.error(`problem: ${problem}`);
	if (problems.length === 0) console.log(`ok: ${agent.name}, ${agent.tools.length} tools, trigger ${agent.trigger.kind}`);
	return problems.length === 0 ? EXIT.ok : EXIT.failed;
}

async function wake(args: string[]): Promise<number> {
	const dryRun = flag(args, "--dry-run");
	const problems = definitionProblems(agent);
	if (problems.length > 0) throw new Error(problems.join("\n"));
	try {
		const entry = await runWake({
			agent,
			paths: pathsFromEnv(),
			specification: loadSpecification(),
			access: dryRun ? scriptedModels(agent.dryRun) : gatewayModels(),
			dryRun,
			log: (line) => console.error(line),
		});
		console.log(formatEntry(entry));
		if (entry.outcome === "escalated") return EXIT.escalated;
		return entry.outcome === "done" || entry.outcome === "idle" ? EXIT.ok : EXIT.failed;
	} catch (error) {
		if (!(error instanceof WakeLocked)) throw error;
		console.error(error.message);
		return EXIT.locked;
	}
}

async function submit(args: string[]): Promise<number> {
	const text = (args.length > 0 ? args.join(" ") : await Bun.stdin.text()).trim();
	if (text === "") {
		console.error("submit: no task text");
		return EXIT.usage;
	}
	const paths = pathsFromEnv();
	const file = submitTask(paths.inbox, text);
	console.log(`queued ${file} (${readInbox(paths.inbox).length} waiting)`);
	return EXIT.ok;
}

async function journal(args: string[]): Promise<number> {
	const json = flag(args, "--json");
	const count = Number(option(args, "-n") ?? 20);
	const entries = (await withStoredState((harness) => readJournal(harness, BACKGROUND_CONTEXT))) ?? [];
	const shown = entries.slice(-count);
	if (json) console.log(JSON.stringify(shown, null, 2));
	else console.log(shown.length === 0 ? "no wakes recorded yet" : shown.map(formatEntry).join("\n"));
	return EXIT.ok;
}

async function memory(): Promise<number> {
	const documents = (await withStoredState((harness) => loadMemory(harness, agent.memory, BACKGROUND_CONTEXT))) ?? {};
	for (const name of agent.memory) console.log(`## ${name}\n${documents[name]?.trim() || "(empty)"}\n`);
	return EXIT.ok;
}

function service(command: "install" | "uninstall", args: string[]): number {
	const print = flag(args, "--print");
	const platform = (option(args, "--platform") as Platform | undefined) ?? currentPlatform();
	if (platform !== "launchd" && platform !== "systemd") {
		console.error("--platform must be launchd or systemd");
		return EXIT.usage;
	}
	const input = { agent, paths: pathsFromEnv(), projectRoot: PROJECT_ROOT, bun: process.env.AGENT_BUN || process.execPath };
	if (print) {
		for (const file of serviceFiles(input, platform)) console.log(`# ${file.path}\n${file.content}`);
		return EXIT.ok;
	}
	const files = command === "install" ? installService(input, platform) : uninstallService(input, platform);
	for (const file of files) console.log(`${command === "install" ? "installed" : "removed"} ${file.path}`);
	return EXIT.ok;
}

async function main(): Promise<number> {
	const [command, ...args] = process.argv.slice(2);
	switch (command) {
		case "check":
			return check();
		case "wake":
			return wake(args);
		case "submit":
			return submit(args);
		case "journal":
			return journal(args);
		case "memory":
			return memory();
		case "install":
		case "uninstall":
			return service(command, args);
		default:
			console.error(USAGE);
			return command === undefined || command === "help" || command === "--help" ? EXIT.ok : EXIT.usage;
	}
}

main().then(
	(code) => process.exit(code),
	(error) => {
		console.error(`error: ${(error as Error).message}`);
		process.exit(EXIT.failed);
	},
);
