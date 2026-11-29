import { expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { agent as exampleAgent } from "../src/agent.ts";
import { insideWorkspace } from "../src/guard.ts";
import { readInbox, submitTask } from "../src/inbox.ts";
import { WakeLocked } from "../src/wake.ts";
import { scratch, sequence, testAgent, wake } from "./helpers.ts";

const writeOut = fauxToolCall("write", { path: "out.txt", content: "result\n" });
const slow = async () => {
	await Bun.sleep(5_000);
	return fauxAssistantMessage([fauxText("too late")]);
};
const forever = () => fauxAssistantMessage([fauxToolCall("write", { path: "out.txt", content: "x" })], { stopReason: "toolUse" });

test("dry run: scripted model, stubbed tools, nothing stored or consumed", async () => {
	const paths = scratch();
	submitTask(paths.inbox, "a task");
	const entry = await wake(paths, exampleAgent, exampleAgent.dryRun, { dryRun: true });
	expect(entry.outcome).toBe("done");
	expect(entry.tasks).toEqual(["a task"]);
	expect(entry.doneCheckExit).toBeNull();
	expect(existsSync(join(paths.workspace, "CHANGELOG.draft.md"))).toBe(false);
	expect(existsSync(paths.database)).toBe(false);
	expect(readInbox(paths.inbox)).toHaveLength(1);
});

test("a wake drains the inbox, runs real tools, passes the done-check and journals", async () => {
	const paths = scratch();
	submitTask(paths.inbox, "first task");
	submitTask(paths.inbox, "second task");
	const entry = await wake(paths, testAgent(), sequence([writeOut], "wrote it"));
	expect(entry).toMatchObject({ wake: 1, outcome: "done", doneCheckExit: 0, tasks: ["first task", "second task"], answer: "wrote it", resumed: 0 });
	expect(entry.tokens).toBeGreaterThan(0);
	expect(readFileSync(join(paths.workspace, "out.txt"), "utf8")).toBe("result\n");
	expect(readInbox(paths.inbox)).toHaveLength(0);
	expect(existsSync(paths.lock)).toBe(false);
});

test("memory documents are the only thing the next wake sees", async () => {
	const paths = scratch();
	const remember = fauxToolCall("remember", { document: "decisions", content: "use tabs" });
	await wake(paths, testAgent(), sequence([writeOut, remember], "SECRET-TRANSCRIPT-TEXT"));

	let seen = "";
	const entry = await wake(paths, testAgent(), (context) => {
		seen = JSON.stringify(context.messages);
		return fauxAssistantMessage([fauxText("ok")]);
	});
	expect(entry.wake).toBe(2);
	expect(seen).toContain("use tabs");
	expect(seen).toContain("Do the standing task.");
	expect(seen).not.toContain("SECRET-TRANSCRIPT-TEXT");
});

test("a failing done-check fails the wake", async () => {
	const entry = await wake(scratch(), testAgent(), sequence([], "did nothing"));
	expect(entry.outcome).toBe("done_check_failed");
	expect(entry.doneCheckExit).not.toBe(0);
});

test("a failing accept-check ends the wake before the model runs, and consumes and journals its tasks", async () => {
	const paths = scratch();
	const agent = testAgent({ acceptCheck: "test -s in.txt" });
	submitTask(paths.inbox, "handle in.txt");
	let asked = false;
	const rejected = await wake(paths, agent, () => {
		asked = true;
		return fauxAssistantMessage([fauxText("should not run")]);
	});
	expect(rejected).toMatchObject({ wake: 1, outcome: "accept_check_failed", detail: "exit 1", tasks: ["handle in.txt"], tokens: 0, doneCheckExit: null });
	expect(asked).toBe(false);
	expect(readInbox(paths.inbox)).toHaveLength(0);

	writeFileSync(join(paths.workspace, "in.txt"), "input\n");
	const accepted = await wake(paths, agent, sequence([writeOut]));
	expect(accepted).toMatchObject({ wake: 2, outcome: "done", resumed: 0 });
});

test("a path outside the workspace is rejected before the tool runs", async () => {
	const paths = scratch();
	const escape = fauxToolCall("write", { path: "../escaped.txt", content: "x" });
	let blocked = "";
	await wake(paths, testAgent(), (context) => {
		const last = context.messages.at(-1);
		if (last?.role !== "toolResult") return fauxAssistantMessage([escape], { stopReason: "toolUse" });
		blocked = JSON.stringify(last.content);
		return fauxAssistantMessage([fauxText("gave up")]);
	});
	expect(blocked).toContain("outside the workspace");
	expect(existsSync(join(dirname(paths.workspace), "escaped.txt"))).toBe(false);
});

test("insideWorkspace follows symlinks and handles missing files", () => {
	const paths = scratch();
	const outside = dirname(paths.workspace);
	writeFileSync(join(outside, "secret"), "s");
	symlinkSync(outside, join(paths.workspace, "link"));
	expect(insideWorkspace(paths.workspace, "a/b/new.txt")).toBe(true);
	expect(insideWorkspace(paths.workspace, ".")).toBe(true);
	expect(insideWorkspace(paths.workspace, "../secret")).toBe(false);
	expect(insideWorkspace(paths.workspace, join(outside, "secret"))).toBe(false);
	expect(insideWorkspace(paths.workspace, "link/secret")).toBe(false);
	expect(insideWorkspace(paths.workspace, "link/new/file.txt")).toBe(false);
});

test("a tool that is not on the allowlist never runs", async () => {
	const paths = scratch();
	let result = "";
	await wake(paths, testAgent({ tools: [] }), (context) => {
		const last = context.messages.at(-1);
		if (last?.role !== "toolResult") return fauxAssistantMessage([fauxToolCall("write", { path: "out.txt", content: "x" })], { stopReason: "toolUse" });
		result = JSON.stringify(last);
		return fauxAssistantMessage([fauxText("gave up")]);
	});
	expect(result).toContain('"isError":true');
	expect(existsSync(join(paths.workspace, "out.txt"))).toBe(false);
});

test("the step budget ends the run", async () => {
	const entry = await wake(scratch(), testAgent({ budget: { tokens: 1_000_000, wallSeconds: 60, steps: 2 } }), forever);
	expect(entry.outcome).toBe("budget_steps");
});

test("the token budget ends the run", async () => {
	const entry = await wake(scratch(), testAgent({ budget: { tokens: 1, wallSeconds: 60, steps: 1000 } }), forever);
	expect(entry.outcome).toBe("budget_tokens");
});

test("the wall-time budget ends the run", async () => {
	const entry = await wake(scratch(), testAgent({ budget: { tokens: 1_000_000, wallSeconds: 1, steps: 20 } }), slow);
	expect(entry.outcome).toBe("budget_wall_time");
}, 20_000);

test("escalate stops the wake and records the reason", async () => {
	const entry = await wake(scratch(), testAgent(), sequence([fauxToolCall("escalate", { reason: "history was rewritten" })]));
	expect(entry.outcome).toBe("escalated");
	expect(entry.detail).toBe("history was rewritten");
});

test("an empty inbox without a standing task is an idle wake", async () => {
	const entry = await wake(scratch(), testAgent({ standingTask: undefined }), forever);
	expect(entry.outcome).toBe("idle");
	expect(entry.tokens).toBe(0);
});

test("a second wake cannot start while one holds the lock", async () => {
	const paths = scratch();
	await wake(paths, testAgent(), sequence([writeOut]));
	writeFileSync(paths.lock, String(process.pid));
	expect(wake(paths, testAgent(), sequence([]))).rejects.toBeInstanceOf(WakeLocked);
	writeFileSync(paths.lock, "999999999");
	expect((await wake(paths, testAgent(), sequence([]))).wake).toBe(2);
});
