/*
 * THE EXAMPLE AGENT, matching docs/SPECIFICATION.example.md. Everything specific to an agent lives in this file and
 * in SPECIFICATION.md in the repository root; replace both to make another agent. This one watches a single git
 * repository and keeps CHANGELOG.draft.md current.
 */
import { spawnSync } from "node:child_process";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentDefinition } from "./definition.ts";

const DRAFT = "CHANGELOG.draft.md";

const gitLog = defineTool({
	name: "git_log",
	description: "List commits of the workspace repository, newest first, as `<hash> <date> <subject>`. `since` is a commit or tag to start after.",
	parameters: obj({ since: opt(str()), limit: opt(int({ minimum: 1, maximum: 200 })) }),
	replay: "safe",
	execute: async (args, api) => {
		if (api.env === undefined) throw new Error("no workspace");
		if (args.since !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/~^-]*$/.test(args.since)) {
			return { output: [{ type: "text", text: `"${args.since}" is not a commit or tag name.` }], isError: true };
		}
		const range = args.since === undefined ? [] : [`${args.since}..HEAD`];
		const argv = ["log", "--no-merges", "--date=short", "--pretty=format:%h %ad %s", "-n", String(args.limit ?? 50), ...range];
		const result = spawnSync("git", argv, { cwd: api.env.cwd, encoding: "utf8" });
		if (result.status !== 0) return { output: [{ type: "text", text: result.stderr || "git log failed" }], isError: true };
		return { output: [{ type: "text", text: result.stdout || "(no commits)" }] };
	},
});

export const agent: AgentDefinition = {
	name: "changelog-drafter",
	trigger: { kind: "timer", everySeconds: 3600 },
	output: { type: "file", path: DRAFT },
	tools: [gitLog, createReadTool(), createWriteTool()],
	doneCheck: `test -s ${DRAFT}`,
	budget: { tokens: 200_000, wallSeconds: 600, steps: 20 },
	memory: ["backlog", "decisions", "known-failures"],
	standingTask: `Bring ${DRAFT} up to date with the commits made since the last commit recorded in the decisions document. Then record the newest commit hash you covered in decisions.`,
	dryRun: (context) => {
		const lastUser = context.messages.findLastIndex((message) => message.role === "user");
		const results = context.messages.slice(lastUser + 1).filter((message) => message.role === "toolResult").length;
		const steps = [
			fauxToolCall("git_log", { limit: 20 }),
			fauxToolCall("write", { path: DRAFT, content: "# Changelog (draft)\n\n## Unreleased\n\n- (dry run)\n" }),
			fauxToolCall("remember", { document: "decisions", content: "Last covered commit: (dry run)" }),
		];
		const step = steps[results];
		return step === undefined
			? fauxAssistantMessage([fauxText(`Dry run finished: ${DRAFT} drafted and decisions updated.`)])
			: fauxAssistantMessage([step], { stopReason: "toolUse" });
	},
};
