import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type InboxTask = { file: string; text: string };

let sequence = 0;

/**
 * Written under a dot name and renamed into place, so a draining wake never reads a half-written task. Names sort by
 * submission time, then by order within the submitting process.
 */
export function submitTask(inbox: string, text: string): string {
	mkdirSync(inbox, { recursive: true });
	const order = String(sequence++).padStart(4, "0");
	const file = `${new Date().toISOString().replace(/[:.]/g, "-")}-${order}-${randomBytes(4).toString("hex")}.txt`;
	const staging = join(inbox, `.${file}`);
	writeFileSync(staging, text);
	renameSync(staging, join(inbox, file));
	return file;
}

export function readInbox(inbox: string): InboxTask[] {
	mkdirSync(inbox, { recursive: true });
	return readdirSync(inbox)
		.filter((file) => !file.startsWith("."))
		.toSorted()
		.map((file) => ({ file, text: readFileSync(join(inbox, file), "utf8") }));
}

export function removeTasks(inbox: string, files: readonly string[]): void {
	for (const file of files) rmSync(join(inbox, file), { force: true });
}
