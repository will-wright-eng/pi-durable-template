import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, defineTool, type Harness } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const JOURNAL_LIMIT = 500;

export type WakeOutcome =
	| "done"
	| "done_check_failed"
	| "accept_check_failed"
	| "escalated"
	| "idle"
	| "budget_tokens"
	| "budget_wall_time"
	| "budget_steps"
	| "failed";

export type JournalEntry = {
	wake: number;
	startedAt: string;
	endedAt: string;
	outcome: WakeOutcome;
	detail: string;
	tasks: string[];
	tokens: number;
	doneCheckExit: number | null;
	resumed: number;
	answer: string;
};

export type WakeState = {
	wake: number;
	phase: "start" | "run";
	startedAt: string;
	tokenBaseline: number;
	requestId: string;
	tasks: { file: string; text: string }[];
	resumed: number;
	escalation: string | null;
};

export const MemoryDoc = defineDocFamily<{ text: string }, null>({
	kind: "agent.memory",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ text: "" }),
	checkpointWhen: () => true,
});

export const JournalDoc = defineDoc<{ entries: JournalEntry[] }>({
	kind: "agent.journal",
	version: 1,
	scope: "session",
	initial: () => ({ entries: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export const WakeDoc = defineDoc<{ count: number; current: WakeState | null }>({
	kind: "agent.wake",
	version: 1,
	scope: "session",
	initial: () => ({ count: 0, current: null }),
	checkpointWhen: () => true,
});

export async function loadMemory(harness: Harness, names: readonly string[], context: Context): Promise<Record<string, string>> {
	const memory: Record<string, string> = {};
	for (const name of names) memory[name] = (await harness.snapshot(MemoryDoc, name, context))?.text ?? "";
	return memory;
}

export async function readJournal(harness: Harness, context: Context): Promise<readonly JournalEntry[]> {
	return (await harness.snapshot(JournalDoc, context))?.entries ?? [];
}

export function appendJournal(journal: { entries: JournalEntry[] }, entry: JournalEntry): void {
	journal.entries.push(entry);
	if (journal.entries.length > JOURNAL_LIMIT) journal.entries.splice(0, journal.entries.length - JOURNAL_LIMIT);
}

export function rememberTool(names: readonly string[]) {
	return defineTool({
		name: "remember",
		description: `Replace one memory document with new full text. The next wake starts from these documents and nothing else. Documents: ${names.join(", ")}.`,
		parameters: obj({ document: str(), content: str() }),
		replay: "safe",
		execute: async (args, api, context) => {
			if (!names.includes(args.document)) {
				return { output: [{ type: "text", text: `Unknown document "${args.document}". Use one of: ${names.join(", ")}.` }], isError: true };
			}
			await api.commit(async (tx) => {
				(await tx.doc(MemoryDoc, args.document, null)).text = args.content;
			}, context);
			return { output: [{ type: "text", text: `Saved ${args.document} (${args.content.length} characters).` }] };
		},
	});
}

export const escalateTool = defineTool({
	name: "escalate",
	description: "Stop this wake and ask a human, for the situations the specification's Escalation section names. Give the reason and what you need.",
	parameters: obj({ reason: str() }),
	replay: "safe",
	execute: async (args, api, context) => {
		await api.commit(async (tx) => {
			const state = await tx.doc(WakeDoc);
			if (state.current !== null) state.current.escalation = args.reason;
		}, context);
		return { output: [{ type: "text", text: "Escalated. This wake ends now." }], control: { terminate: true } };
	},
});
