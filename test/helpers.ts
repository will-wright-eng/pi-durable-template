import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type FauxResponseFactory, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { createWriteTool } from "@earendil-works/pi-durable/tools";
import { int, obj } from "@earendil-works/pi-schema";
import { type AgentDefinition, type Paths, pathsFromEnv } from "../src/definition.ts";
import { scriptedModels } from "../src/models.ts";
import { runWake, type WakeOptions } from "../src/wake.ts";

export const SPECIFICATION = "# Specification: test agent\n";

export function scratch(): Paths {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-durable-template-")));
	mkdirSync(join(base, "workspace"));
	return pathsFromEnv({ AGENT_WORKSPACE: join(base, "workspace"), AGENT_STATE_DIR: join(base, "state") });
}

/** Appends its number to effects.log. The first call with `n === 2` then hangs, so a test can kill the process mid-tool. */
export const stepTool = defineTool({
	name: "step",
	description: "Do step n",
	parameters: obj({ n: int() }),
	execute: async (args, api) => {
		const cwd = api.env?.cwd as string;
		appendFileSync(join(cwd, "effects.log"), `${args.n}\n`);
		if (args.n === 2 && !existsSync(join(cwd, "hung"))) {
			writeFileSync(join(cwd, "hung"), "");
			await new Promise((resolve) => setTimeout(resolve, 60_000));
		}
		return { output: [{ type: "text", text: `step ${args.n} done` }] };
	},
});

/** Calls each tool call in turn, one per model request, moving on after every successful result; then answers. */
export function sequence(calls: ReturnType<typeof fauxToolCall>[], answer = "finished"): FauxResponseFactory {
	return (context) => {
		const lastUser = context.messages.findLastIndex((message) => message.role === "user");
		const succeeded = context.messages.slice(lastUser + 1).filter((message) => message.role === "toolResult" && !message.isError).length;
		const next = calls[succeeded];
		return next === undefined ? fauxAssistantMessage([fauxText(answer)]) : fauxAssistantMessage([next], { stopReason: "toolUse" });
	};
}

export const threeSteps = sequence([1, 2, 3].map((n) => fauxToolCall("step", { n })));

export function testAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
	return {
		name: "test-agent",
		trigger: { kind: "queue" },
		output: { type: "file", path: "out.txt" },
		tools: [stepTool, createWriteTool()],
		doneCheck: "test -s out.txt",
		budget: { tokens: 1_000_000, wallSeconds: 60, steps: 20 },
		memory: ["backlog", "decisions"],
		standingTask: "Do the standing task.",
		dryRun: threeSteps,
		...overrides,
	};
}

export function wake(paths: Paths, agent: AgentDefinition, script: FauxResponseFactory, options: Partial<WakeOptions> = {}) {
	return runWake({ agent, paths, specification: SPECIFICATION, access: scriptedModels(script), ...options });
}
