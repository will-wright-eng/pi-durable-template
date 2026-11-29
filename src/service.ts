import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentDefinition, Paths } from "./definition.ts";

export type ServiceInput = {
	readonly agent: AgentDefinition;
	readonly paths: Paths;
	readonly projectRoot: string;
	/** Absolute path of the bun executable: service managers start with a minimal PATH. */
	readonly bun: string;
};

export type ServiceFile = { readonly path: string; readonly content: string };
export type Platform = "launchd" | "systemd";

const unitName = (agent: AgentDefinition) => `pi-durable-${agent.name}`;
const launchdLabel = (agent: AgentDefinition) => `com.pi-durable.${agent.name}`;
const basePath = (bun: string, extra: string[] = []) => [dirname(bun), "/usr/local/bin", ...extra, "/usr/bin", "/bin"].join(":");

function watchedPath(input: ServiceInput): string {
	const { trigger } = input.agent;
	return trigger.kind === "file_drop" ? resolve(input.paths.workspace, trigger.path) : input.paths.inbox;
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const strings = (values: string[]) => `<array>\n${values.map((value) => `\t\t<string>${xml(value)}</string>`).join("\n")}\n\t</array>`;

export function launchdPlist(input: ServiceInput): string {
	const { agent, paths, projectRoot, bun } = input;
	const trigger =
		agent.trigger.kind === "timer"
			? `<key>StartInterval</key>\n\t<integer>${agent.trigger.everySeconds}</integer>\n\t<key>RunAtLoad</key>\n\t<true/>`
			: `<key>${agent.trigger.kind === "queue" ? "QueueDirectories" : "WatchPaths"}</key>\n\t${strings([watchedPath(input)])}`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xml(launchdLabel(agent))}</string>
	<key>ProgramArguments</key>
	${strings([bun, `--env-file=${join(projectRoot, ".env")}`, join(projectRoot, "src/cli.ts"), "wake"])}
	<key>WorkingDirectory</key>
	<string>${xml(projectRoot)}</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${xml(basePath(bun, ["/opt/homebrew/bin"]))}</string>
	</dict>
	${trigger}
	<key>ThrottleInterval</key>
	<integer>30</integer>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardOutPath</key>
	<string>${xml(join(paths.logs, "wake.log"))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(join(paths.logs, "wake.log"))}</string>
</dict>
</plist>
`;
}

export function systemdUnits(input: ServiceInput): { service: string; trigger: string; triggerSuffix: "timer" | "path" } {
	const { agent, paths, projectRoot, bun } = input;
	const name = unitName(agent);
	const service = `[Unit]
Description=pi-durable agent ${agent.name}: one wake

[Service]
Type=oneshot
WorkingDirectory=${projectRoot}
EnvironmentFile=${join(projectRoot, ".env")}
Environment=PATH=${basePath(bun)}
ExecStart=${bun} ${join(projectRoot, "src/cli.ts")} wake
StandardOutput=append:${join(paths.logs, "wake.log")}
StandardError=append:${join(paths.logs, "wake.log")}
`;
	if (agent.trigger.kind === "timer") {
		const trigger = `[Unit]
Description=pi-durable agent ${agent.name}: wake every ${agent.trigger.everySeconds}s

[Timer]
OnBootSec=60
OnUnitActiveSec=${agent.trigger.everySeconds}
Unit=${name}.service

[Install]
WantedBy=timers.target
`;
		return { service, trigger, triggerSuffix: "timer" };
	}
	const directive = agent.trigger.kind === "queue" ? "DirectoryNotEmpty" : "PathChanged";
	const trigger = `[Unit]
Description=pi-durable agent ${agent.name}: wake on ${agent.trigger.kind}

[Path]
${directive}=${watchedPath(input)}
Unit=${name}.service

[Install]
WantedBy=default.target
`;
	return { service, trigger, triggerSuffix: "path" };
}

export function serviceFiles(input: ServiceInput, platform: Platform, home: string = homedir()): ServiceFile[] {
	if (platform === "launchd") {
		return [{ path: join(home, "Library/LaunchAgents", `${launchdLabel(input.agent)}.plist`), content: launchdPlist(input) }];
	}
	const units = systemdUnits(input);
	const directory = join(home, ".config/systemd/user");
	return [
		{ path: join(directory, `${unitName(input.agent)}.service`), content: units.service },
		{ path: join(directory, `${unitName(input.agent)}.${units.triggerSuffix}`), content: units.trigger },
	];
}

export function currentPlatform(): Platform {
	return process.platform === "darwin" ? "launchd" : "systemd";
}

function run(command: string, args: string[], tolerateFailure = false): void {
	const result = spawnSync(command, args, { encoding: "utf8" });
	if (result.status !== 0 && !tolerateFailure) {
		throw new Error(`${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout || String(result.error)).trim()}`);
	}
}

export function installService(input: ServiceInput, platform: Platform = currentPlatform()): ServiceFile[] {
	const files = serviceFiles(input, platform);
	mkdirSync(input.paths.logs, { recursive: true });
	mkdirSync(input.paths.inbox, { recursive: true });
	for (const file of files) {
		mkdirSync(dirname(file.path), { recursive: true });
		writeFileSync(file.path, file.content);
	}
	if (platform === "launchd") {
		const domain = `gui/${process.getuid?.()}`;
		run("launchctl", ["bootout", `${domain}/${launchdLabel(input.agent)}`], true);
		run("launchctl", ["bootstrap", domain, (files[0] as ServiceFile).path]);
	} else {
		run("systemctl", ["--user", "daemon-reload"]);
		run("systemctl", ["--user", "enable", "--now", `${unitName(input.agent)}.${systemdUnits(input).triggerSuffix}`]);
	}
	return files;
}

export function uninstallService(input: ServiceInput, platform: Platform = currentPlatform()): ServiceFile[] {
	const files = serviceFiles(input, platform);
	if (platform === "launchd") {
		run("launchctl", ["bootout", `gui/${process.getuid?.()}/${launchdLabel(input.agent)}`], true);
	} else {
		run("systemctl", ["--user", "disable", "--now", `${unitName(input.agent)}.${systemdUnits(input).triggerSuffix}`], true);
	}
	for (const file of files) rmSync(file.path, { force: true });
	if (platform === "systemd") run("systemctl", ["--user", "daemon-reload"], true);
	return files;
}
