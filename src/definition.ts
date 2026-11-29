import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ToolRegistration } from "@earendil-works/pi-durable";

export const MAX_TOOLS = 6;
export const PROJECT_ROOT = resolve(import.meta.dir, "..");
export const SPECIFICATION_PATH = join(PROJECT_ROOT, "SPECIFICATION.md");
/** Every artifact of the agent (env file, database, inbox, lock, logs, backups) lives here, inside the repository. */
export const STATE_DIR = join(PROJECT_ROOT, ".agent");
export const SPECIFICATION_SECTIONS = [
	"Name",
	"Job",
	"Non-goals",
	"Trigger",
	"Workspace",
	"Output",
	"Tools",
	"Done check",
	"Budget",
	"Memory",
	"Escalation",
] as const;

export type Trigger =
	| { readonly kind: "timer"; readonly everySeconds: number }
	| { readonly kind: "file_drop"; readonly path: string }
	| { readonly kind: "queue" };

export type Output =
	| { readonly type: "file"; readonly path: string }
	| { readonly type: "commit"; readonly branch: string }
	| { readonly type: "draft_pr"; readonly branch: string };

export type Budget = {
	readonly tokens: number;
	readonly wallSeconds: number;
	readonly steps: number;
};

export type AnyTool = ToolRegistration<any, any, any>;

export type AgentDefinition = {
	readonly name: string;
	readonly trigger: Trigger;
	readonly output: Output;
	readonly tools: readonly AnyTool[];
	/** Run with `sh -c` in the workspace after every run; exit code 0 means the wake succeeded. */
	readonly doneCheck: string;
	readonly budget: Budget;
	readonly memory: readonly string[];
	/** What a wake works on when the inbox is empty. Without it, an empty inbox ends the wake as `idle`. */
	readonly standingTask?: string;
	/** Scripted model for `wake --dry-run`: called for every model request, decides the next response from the context. */
	readonly dryRun: FauxResponseFactory;
};

export type Paths = {
	readonly workspace: string;
	readonly stateDir: string;
	readonly envFile: string;
	readonly database: string;
	readonly inbox: string;
	readonly lock: string;
	readonly logs: string;
};

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set (run \`make env\`, then edit .agent/env)`);
	return value;
}

export function pathsFromEnv(env: NodeJS.ProcessEnv = process.env): Paths {
	const workspace = requireEnv(env, "AGENT_WORKSPACE");
	const stateDir = env.AGENT_STATE_DIR || STATE_DIR;
	for (const [name, value] of [
		["AGENT_WORKSPACE", workspace],
		["AGENT_STATE_DIR", stateDir],
	] as const) {
		if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path, got "${value}"`);
	}
	return {
		workspace,
		stateDir,
		envFile: join(stateDir, "env"),
		database: join(stateDir, "agent.sqlite"),
		inbox: join(stateDir, "inbox"),
		lock: join(stateDir, "wake.lock"),
		logs: join(stateDir, "logs"),
	};
}

const positiveInt = (value: number) => Number.isInteger(value) && value > 0;

export function definitionProblems(agent: AgentDefinition): string[] {
	const problems: string[] = [];
	if (!/^[a-z0-9][a-z0-9-]*$/.test(agent.name)) problems.push(`name "${agent.name}" must be lowercase letters, digits and dashes`);
	if (agent.tools.length > MAX_TOOLS) problems.push(`${agent.tools.length} tools; the limit is ${MAX_TOOLS}`);
	const names = agent.tools.map((tool) => tool.name);
	if (new Set(names).size !== names.length) problems.push("tool names must be unique");
	for (const reserved of ["remember", "escalate"]) {
		if (names.includes(reserved)) problems.push(`"${reserved}" is a built-in tool name`);
	}
	for (const [key, value] of Object.entries(agent.budget)) {
		if (!positiveInt(value)) problems.push(`budget.${key} must be a positive integer`);
	}
	if (agent.trigger.kind === "timer" && !positiveInt(agent.trigger.everySeconds)) {
		problems.push("trigger.everySeconds must be a positive integer");
	}
	if (agent.trigger.kind === "file_drop" && !isAbsolute(agent.trigger.path) && agent.trigger.path.startsWith("..")) {
		problems.push("trigger.path must stay inside the workspace or be absolute");
	}
	if (agent.doneCheck.trim() === "") problems.push("doneCheck is empty");
	if (agent.memory.length === 0) problems.push("memory needs at least one document name");
	for (const name of agent.memory) {
		if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) problems.push(`memory document "${name}" must be lowercase letters, digits and dashes`);
	}
	return problems;
}

export function specificationProblems(path: string = SPECIFICATION_PATH): string[] {
	if (!existsSync(path)) {
		return [`${path} is missing: the new-pi-durable-agent skill writes it; docs/SPECIFICATION.example.md shows the format`];
	}
	const headings = new Set(
		readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("## "))
			.map((line) => line.slice(3).trim().toLowerCase()),
	);
	return SPECIFICATION_SECTIONS.filter((section) => !headings.has(section.toLowerCase())).map(
		(section) => `SPECIFICATION.md has no "## ${section}" section`,
	);
}

export function loadSpecification(path: string = SPECIFICATION_PATH): string {
	const problems = specificationProblems(path);
	if (problems.length > 0) throw new Error(problems.join("\n"));
	return readFileSync(path, "utf8");
}
