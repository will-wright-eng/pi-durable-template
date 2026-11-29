import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { defineExtension, type Extension, hook, ToolTask, type UsageState } from "@earendil-works/pi-durable";
import type { AnyTool } from "./definition.ts";

/** Symlinks are resolved through the deepest existing ancestor, so a link inside the workspace cannot point out of it. */
export function insideWorkspace(workspace: string, path: string): boolean {
	const root = realpathSync(workspace);
	let existing = resolve(root, path);
	const missing: string[] = [];
	while (!existsSync(existing)) {
		const parent = dirname(existing);
		if (parent === existing) return false;
		missing.unshift(basename(existing));
		existing = parent;
	}
	const target = resolve(realpathSync(existing), ...missing);
	const offset = relative(root, target);
	return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

/**
 * The allowlist and the workspace boundary, checked before every tool call. A tool takes its file path in an argument
 * named `path`; that is the argument checked here.
 */
export function guardExtension(workspace: string, tools: readonly AnyTool[]): Extension {
	const allowed = new Set(tools.map((tool) => tool.name));
	return defineExtension({
		name: "guard",
		hooks: [
			hook(ToolTask, {
				beforeTool: (call) => {
					if (!allowed.has(call.name)) return { block: `Tool "${call.name}" is not on this agent's allowlist.` };
					const path = (call.arguments as Record<string, unknown>).path;
					if (typeof path === "string" && !insideWorkspace(workspace, path)) {
						return { block: `Path "${path}" is outside the workspace.` };
					}
					return undefined;
				},
			}),
		],
	});
}

export function totalTokens(usage: Readonly<UsageState> | undefined): number {
	if (usage === undefined) return 0;
	let total = 0;
	for (const bucket of [usage.models, usage.tools]) {
		for (const entry of Object.values(bucket)) total += entry.totalTokens;
	}
	return total;
}
