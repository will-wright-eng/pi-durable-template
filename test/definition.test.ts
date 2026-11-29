import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent } from "../src/agent.ts";
import { agreementProblems, definitionProblems, PROJECT_ROOT, pathsFromEnv, SPECIFICATION_SECTIONS, STATE_DIR, specificationProblems } from "../src/definition.ts";
import { type ServiceInput, serviceFiles } from "../src/service.ts";
import { stepTool, testAgent } from "./helpers.ts";

test("the shipped example agent and example specification are valid", () => {
	expect(definitionProblems(agent)).toEqual([]);
	expect(specificationProblems(join(PROJECT_ROOT, "docs/SPECIFICATION.example.md"))).toEqual([]);
});

test("definition limits", () => {
	const seven = Array.from({ length: 7 }, (_, index) => ({ ...stepTool, name: `step_${index}` }));
	expect(definitionProblems(testAgent({ tools: seven }))).toEqual(["7 tools; the limit is 6"]);
	expect(definitionProblems(testAgent({ tools: [{ ...stepTool, name: "remember" }] }))).toHaveLength(1);
	expect(definitionProblems(testAgent({ budget: { tokens: 0, wallSeconds: 1.5, steps: -1 } }))).toHaveLength(3);
	expect(definitionProblems(testAgent({ name: "Bad Name", memory: [], doneCheck: " " }))).toHaveLength(3);
});

test("a file_drop trigger needs a standing task, and an accept check cannot be empty", () => {
	const drop = { kind: "file_drop", path: "incoming" } as const;
	expect(definitionProblems(testAgent({ trigger: drop }))).toEqual([]);
	expect(definitionProblems(testAgent({ trigger: drop, standingTask: undefined }))[0]).toContain("needs a standingTask");
	expect(definitionProblems(testAgent({ acceptCheck: "test -s in.txt" }))).toEqual([]);
	expect(definitionProblems(testAgent({ acceptCheck: " " }))[0]).toContain("acceptCheck is empty");
});

test("the specification and the definition must name the same agent, tools and memory documents", () => {
	const example = readFileSync(join(PROJECT_ROOT, "docs/SPECIFICATION.example.md"), "utf8");
	expect(agreementProblems(agent, example)).toEqual([]);

	const specification = [
		"## Name\n\n`other-agent`",
		"## Tools\n\n- `step`: do a step.\n- `fetch`: fetch a page.\n\n`remember` and `escalate` are always available.",
		"## Memory\n\n- `backlog`: what is left.",
	].join("\n\n");
	expect(agreementProblems(testAgent(), specification)).toEqual([
		'SPECIFICATION.md names the agent "other-agent" but src/agent.ts names it "test-agent"',
		'SPECIFICATION.md lists tool "fetch" but src/agent.ts does not define it',
		'src/agent.ts defines tool "write" but "## Tools" has no `- `write`: ...` bullet for it',
		'src/agent.ts defines memory document "decisions" but "## Memory" has no `- `decisions`: ...` bullet for it',
	]);
});

test("a specification must have every section", () => {
	const path = join(mkdtempSync(join(tmpdir(), "spec-")), "SPECIFICATION.md");
	expect(specificationProblems(path)[0]).toContain("is missing");
	writeFileSync(path, SPECIFICATION_SECTIONS.filter((section) => section !== "Budget").map((section) => `## ${section}\n`).join("\n"));
	expect(specificationProblems(path)).toEqual(['SPECIFICATION.md has no "## Budget" section']);
});

test("paths come from the environment and must be absolute", () => {
	expect(() => pathsFromEnv({})).toThrow("AGENT_WORKSPACE");
	expect(() => pathsFromEnv({ AGENT_WORKSPACE: "relative", AGENT_STATE_DIR: "/s" })).toThrow("absolute");
	expect(pathsFromEnv({ AGENT_WORKSPACE: "/w" }).stateDir).toBe(STATE_DIR);
	expect(STATE_DIR).toEndWith("/.agent");
	expect(pathsFromEnv({ AGENT_WORKSPACE: "/w", AGENT_STATE_DIR: "/s" }).database).toBe("/s/agent.sqlite");
});

const input = (overrides = {}): ServiceInput => ({
	agent: testAgent(overrides),
	paths: pathsFromEnv({ AGENT_WORKSPACE: "/work/repo", AGENT_STATE_DIR: "/var/agent" }),
	projectRoot: "/opt/agent",
	bun: "/opt/bun/bin/bun",
});

test("launchd plist sets PATH, loads the env file and maps each trigger", () => {
	const timer = serviceFiles(input({ trigger: { kind: "timer", everySeconds: 900 } }), "launchd", "/home/u")[0];
	expect(timer?.path).toBe("/home/u/Library/LaunchAgents/com.pi-durable.test-agent.plist");
	expect(timer?.content).toContain("<string>/opt/bun/bin/bun</string>\n\t\t<string>--env-file=/var/agent/env</string>\n\t\t<string>/opt/agent/src/cli.ts</string>\n\t\t<string>wake</string>");
	expect(timer?.content).toContain("<key>PATH</key>\n\t\t<string>/opt/bun/bin:");
	expect(timer?.content).toContain("<key>StartInterval</key>\n\t<integer>900</integer>");
	const queue = serviceFiles(input(), "launchd", "/home/u")[0];
	expect(queue?.content).toContain("<key>QueueDirectories</key>\n\t<array>\n\t\t<string>/var/agent/inbox</string>");
	const drop = serviceFiles(input({ trigger: { kind: "file_drop", path: "incoming" } }), "launchd", "/home/u")[0];
	expect(drop?.content).toContain("<key>WatchPaths</key>\n\t<array>\n\t\t<string>/work/repo/incoming</string>");
});

test("systemd units are equivalent: a oneshot service plus a timer or path unit", () => {
	const [service, timer] = serviceFiles(input({ trigger: { kind: "timer", everySeconds: 900 } }), "systemd", "/home/u");
	expect(service?.path).toBe("/home/u/.config/systemd/user/pi-durable-test-agent.service");
	expect(service?.content).toContain("EnvironmentFile=/var/agent/env");
	expect(service?.content).toContain("Environment=PATH=/opt/bun/bin:");
	expect(service?.content).toContain("ExecStart=/opt/bun/bin/bun /opt/agent/src/cli.ts wake");
	expect(timer?.path).toEndWith("pi-durable-test-agent.timer");
	expect(timer?.content).toContain("OnUnitActiveSec=900");
	expect(serviceFiles(input(), "systemd", "/home/u")[1]?.content).toContain("DirectoryNotEmpty=/var/agent/inbox");
	const drop = serviceFiles(input({ trigger: { kind: "file_drop", path: "incoming" } }), "systemd", "/home/u")[1];
	expect(drop?.path).toEndWith(".path");
	expect(drop?.content).toContain("PathChanged=/work/repo/incoming");
});
