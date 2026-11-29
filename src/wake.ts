import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	createRegistry,
	defineExtension,
	Harness,
	MemoryStorage,
	type SettledSubmissionRecord,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentDefinition, AnyTool, Paths } from "./definition.ts";
import { guardExtension, totalTokens } from "./guard.ts";
import { readInbox, removeTasks } from "./inbox.ts";
import {
	appendJournal,
	escalateTool,
	JournalDoc,
	type JournalEntry,
	loadMemory,
	rememberTool,
	WakeDoc,
	type WakeOutcome,
	type WakeState,
} from "./memory.ts";
import type { ModelAccess } from "./models.ts";

const CHECK_TIMEOUT_MS = 120_000;
const context = BACKGROUND_CONTEXT;

export type WakeOptions = {
	readonly agent: AgentDefinition;
	readonly paths: Paths;
	readonly specification: string;
	readonly access: ModelAccess;
	/** Stubbed tools, in-memory storage, no lock, no accept-check or done-check; the inbox is read but left in place. */
	readonly dryRun?: boolean;
	readonly log?: (line: string) => void;
};

export class WakeLocked extends Error {
	constructor(readonly pid: number) {
		super(`another wake is running (pid ${pid})`);
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function acquireLock(path: string): () => void {
	for (;;) {
		try {
			writeFileSync(path, String(process.pid), { flag: "wx" });
			return () => rmSync(path, { force: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const pid = Number(readFileSync(path, "utf8"));
			if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) throw new WakeLocked(pid);
			rmSync(path, { force: true });
		}
	}
}

function stubTool(tool: AnyTool): AnyTool {
	return {
		...tool,
		replay: "safe",
		execute: async (args: unknown) => ({
			output: [{ type: "text" as const, text: `[dry-run] ${tool.name} ${JSON.stringify(args)}` }],
		}),
	};
}

function briefing(agent: AgentDefinition, state: WakeState, memory: Record<string, string>): string {
	const documents = Object.entries(memory).map(([name, text]) => `## ${name}\n${text.trim() === "" ? "(empty)" : text.trim()}`);
	const tasks =
		state.tasks.length > 0
			? state.tasks.map((task, index) => `${index + 1}. ${task.text.trim()}`).join("\n")
			: (agent.standingTask ?? "");
	const output = agent.output.type === "file" ? `the file ${agent.output.path}` : `a ${agent.output.type} on branch ${agent.output.branch}`;
	return [
		`Wake ${state.wake}, ${state.startedAt}. You remember nothing from earlier wakes except the memory documents below.`,
		`# Memory\n${documents.join("\n\n")}`,
		`# Tasks\n${tasks}`,
		`# Output\nProduce exactly one output: ${output}. Success is decided afterwards by this command's exit code: ${agent.doneCheck}`,
		"# Before you finish\nCall `remember` for every memory document that should change, with its full new text. Call `escalate` instead of guessing when the specification says to ask a human.",
	].join("\n\n");
}

function runCheck(command: string, workspace: string): { exit: number; output: string } {
	const result = spawnSync("sh", ["-c", command], { cwd: workspace, timeout: CHECK_TIMEOUT_MS, encoding: "utf8" });
	return { exit: result.status ?? 124, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().slice(-500) };
}

async function answerText(harness: Harness, settled: SettledSubmissionRecord): Promise<string> {
	if (settled.status !== "done" || settled.type === "write") return "";
	const entry = await harness.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") return "";
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.slice(0, 2000);
}

/**
 * One wake: open storage, restore state, drain the inbox, run the accept-check, load memory, run the agent, run the
 * done-check, append the journal entry. Every step that must not repeat is committed before the next one starts, so a
 * wake killed at any point is finished by the next one.
 */
export async function runWake(options: WakeOptions): Promise<JournalEntry> {
	const { agent, paths, access } = options;
	const dryRun = options.dryRun ?? false;
	const log = options.log ?? (() => {});
	mkdirSync(paths.stateDir, { recursive: true });
	const release = dryRun ? () => {} : acquireLock(paths.lock);
	try {
		const storage = dryRun ? new MemoryStorage() : await openNodeSqliteStorage(paths.database);
		const tools = [...(dryRun ? agent.tools.map(stubTool) : agent.tools), rememberTool(agent.memory), escalateTool];
		const registry = createRegistry();
		registry.install(defineExtension({ name: "agent", tools }));
		registry.install(guardExtension(paths.workspace, tools));
		const harness = await Harness.open(
			storage,
			{
				models: access.models,
				registry,
				env: () => new NodeExecutionEnv({ cwd: paths.workspace }),
				settings: { afterFailedRun: "withdraw" },
				onReport: (report) => log(`report ${report.kind}: ${String(report.error)}`),
			},
			context,
		);
		const onSignal = () => {
			void harness
				.close(context)
				.catch(() => {})
				.finally(() => {
					release();
					process.exit(143);
				});
		};
		process.once("SIGTERM", onSignal);
		process.once("SIGINT", onSignal);
		try {
			return await wakeCycle(harness, options, dryRun, log);
		} finally {
			process.off("SIGTERM", onSignal);
			process.off("SIGINT", onSignal);
			await harness.close(context);
		}
	} finally {
		release();
	}
}

async function wakeCycle(harness: Harness, options: WakeOptions, dryRun: boolean, log: (line: string) => void): Promise<JournalEntry> {
	const { agent, paths, access, specification } = options;
	const root = await harness.root(context);
	await root.configure({ model: access.model, instructions: specification, cwd: paths.workspace, maxTurns: agent.budget.steps }, context);
	const usedTokens = async () => totalTokens(await harness.snapshot(UsageDoc, root.id, context));

	const stored = await harness.snapshot(WakeDoc, context);
	let state: WakeState;
	if (stored?.current) {
		state = await harness.commit(async (tx) => {
			const current = (await tx.doc(WakeDoc)).current as WakeState;
			current.resumed += 1;
			return JSON.parse(JSON.stringify(current)) as WakeState;
		}, context);
		log(`resuming wake ${state.wake} at phase ${state.phase}`);
	} else {
		const wake = (stored?.count ?? 0) + 1;
		const startedAt = new Date().toISOString();
		const tasks = readInbox(paths.inbox);
		if (tasks.length === 0 && agent.standingTask === undefined) {
			const idle: JournalEntry = {
				wake,
				startedAt,
				endedAt: startedAt,
				outcome: "idle",
				detail: "inbox empty",
				tasks: [],
				tokens: 0,
				doneCheckExit: null,
				resumed: 0,
				answer: "",
			};
			await harness.commit(async (tx) => {
				(await tx.doc(WakeDoc)).count = wake;
				appendJournal(await tx.doc(JournalDoc), idle);
			}, context);
			return idle;
		}
		state = {
			wake,
			phase: "start",
			startedAt,
			tokenBaseline: await usedTokens(),
			requestId: `wake-${wake}`,
			tasks,
			resumed: 0,
			escalation: null,
		};
		await harness.commit(async (tx) => {
			const doc = await tx.doc(WakeDoc);
			doc.count = wake;
			doc.current = state;
		}, context);
		log(`wake ${wake}: ${tasks.length} inbox task(s)`);
	}
	if (!dryRun) removeTasks(
		paths.inbox,
		state.tasks.map((task) => task.file),
	);

	if (state.phase === "start") {
		const accept = dryRun || agent.acceptCheck === undefined ? undefined : runCheck(agent.acceptCheck, paths.workspace);
		if (accept !== undefined && accept.exit !== 0) {
			const rejected: JournalEntry = {
				wake: state.wake,
				startedAt: state.startedAt,
				endedAt: new Date().toISOString(),
				outcome: "accept_check_failed",
				detail: [`exit ${accept.exit}`, accept.output].filter(Boolean).join(": "),
				tasks: state.tasks.map((task) => task.text.trim()),
				tokens: 0,
				doneCheckExit: null,
				resumed: state.resumed,
				answer: "",
			};
			await harness.commit(async (tx) => {
				appendJournal(await tx.doc(JournalDoc), rejected);
				(await tx.doc(WakeDoc)).current = null;
			}, context);
			log(`wake ${state.wake}: accept check failed`);
			return rejected;
		}
		await root.reset(undefined, context);
		const content = briefing(agent, state, await loadMemory(harness, agent.memory, context));
		await harness.commit(async (tx) => {
			await root.admit(tx, { type: "input", content, requestId: state.requestId });
			((await tx.doc(WakeDoc)).current as WakeState).phase = "run";
		}, context);
	}

	harness.resume();
	const record = await harness.commit((tx) => tx.submissionByRequest(root.id, state.requestId), context);
	const submission = record && (await harness.submission(record.id, context));
	if (!submission) throw new Error(`wake ${state.wake}: submission ${state.requestId} not found`);

	let stopped: WakeOutcome | undefined;
	const stop = (outcome: WakeOutcome) => {
		if (stopped !== undefined) return;
		stopped = outcome;
		log(`stopping: ${outcome}`);
		void root.abort(context).catch(() => {});
	};
	const timer = setTimeout(() => stop("budget_wall_time"), agent.budget.wallSeconds * 1000);
	const usage = await harness.watchDoc(UsageDoc, root.id, context);
	usage?.start(async (call) => {
		if (call.kind === "value" && totalTokens(call.value) - state.tokenBaseline > agent.budget.tokens) stop("budget_tokens");
	});
	let settled: SettledSubmissionRecord;
	try {
		settled = await submission.wait(context);
	} finally {
		clearTimeout(timer);
		await usage?.stop();
	}
	await root.waitForIdle(context);

	const escalation = (await harness.snapshot(WakeDoc, context))?.current?.escalation ?? null;
	const check = dryRun || escalation !== null ? undefined : runCheck(agent.doneCheck, paths.workspace);
	let outcome: WakeOutcome;
	let detail = "";
	if (escalation !== null) {
		outcome = "escalated";
		detail = escalation;
	} else if (stopped !== undefined) {
		outcome = stopped;
	} else if (settled.status === "unanswered") {
		outcome = settled.reason === "turn_limit" ? "budget_steps" : "failed";
		detail = [settled.reason, typeof settled.detail === "string" ? settled.detail : ""].filter(Boolean).join(": ");
	} else if (check !== undefined && check.exit !== 0) {
		outcome = "done_check_failed";
		detail = check.output;
	} else {
		outcome = "done";
	}

	const entry: JournalEntry = {
		wake: state.wake,
		startedAt: state.startedAt,
		endedAt: new Date().toISOString(),
		outcome,
		detail,
		tasks: state.tasks.map((task) => task.text.trim()),
		tokens: (await usedTokens()) - state.tokenBaseline,
		doneCheckExit: check?.exit ?? null,
		resumed: state.resumed,
		answer: await answerText(harness, settled),
	};
	await harness.commit(async (tx) => {
		appendJournal(await tx.doc(JournalDoc), entry);
		(await tx.doc(WakeDoc)).current = null;
	}, context);
	return entry;
}
