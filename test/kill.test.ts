import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { submitTask } from "../src/inbox.ts";
import type { JournalEntry } from "../src/memory.ts";
import { scratch } from "./helpers.ts";

const fixture = join(import.meta.dir, "fixtures/kill-wake.ts");

test("a wake killed mid-tool is finished by the next one without redoing committed work", async () => {
	const paths = scratch();
	submitTask(paths.inbox, "run the three steps");
	const env = { ...process.env, AGENT_WORKSPACE: paths.workspace, AGENT_STATE_DIR: paths.stateDir };
	const spawn = () => Bun.spawn(["bun", fixture], { env, stdout: "pipe", stderr: "inherit" });

	const first = spawn();
	const deadline = Date.now() + 20_000;
	while (!existsSync(join(paths.workspace, "hung"))) {
		if (Date.now() > deadline) throw new Error("the first process never reached step 2");
		await Bun.sleep(50);
	}
	first.kill("SIGKILL");
	await first.exited;
	expect(readFileSync(join(paths.workspace, "effects.log"), "utf8")).toBe("1\n2\n");

	const second = spawn();
	const output = await new Response(second.stdout).text();
	expect(await second.exited).toBe(0);
	const entry = JSON.parse(output.trim().split("\n").at(-1) as string) as JournalEntry;

	expect(entry.wake).toBe(1);
	expect(entry.resumed).toBe(1);
	expect(entry.outcome).toBe("done");
	expect(entry.tasks).toEqual(["run the three steps"]);
	const effects = readFileSync(join(paths.workspace, "effects.log"), "utf8").trim().split("\n");
	expect(effects.filter((n) => n === "1")).toHaveLength(1);
	expect(effects.filter((n) => n === "3")).toHaveLength(1);
	expect(effects).toEqual(["1", "2", "2", "3"]);
}, 60_000);
