/**
 * Terminal rendering of capability inventories and the `pi install` preview prompt.
 */

import { createInterface } from "node:readline";
import chalk from "chalk";
import type { CapabilityConflict, ConflictExclusions } from "../core/capability-diff.ts";
import {
	type CapabilityInventory,
	countContextTokens,
	HOOK_ROLE_DESCRIPTIONS,
	HOOK_ROLES,
	type IncompleteReason,
} from "../core/capability-inventory.ts";

export type PreviewAction = "install" | "skip" | "details" | "cancel";

/** Notice printed before a local scan, which runs the package's extension code. */
export const LOCAL_SCAN_NOTICE =
	"Building the capability inventory locally: this loads the package and runs its extension code, as starting pi with it would.";

const INVENTORY_DISCLAIMER = "This is an inventory, not a security review. Read the source before installing.";

/** Summary lines: scan status, counts, context cost, hooks by role, conflicts, incompleteness. */
export function formatInventorySummary(
	inventory: CapabilityInventory,
	conflicts: CapabilityConflict[],
	current?: CapabilityInventory,
): string[] {
	const title = [inventory.package ?? inventory.source, inventory.version].filter(Boolean).join(" ");
	const status = inventory.complete ? chalk.green("complete") : chalk.yellow("partial");
	const lines = [
		`  ${chalk.bold(title)} · scanned locally with ${inventory.scannedWith} on ${formatLocalDate(inventory.scannedAt)} (${status})`,
		"",
		`  ${label("Adds")}${formatCounts(inventory)}`,
		`  ${label("Context")}${formatContext(inventory, current)}`,
	];
	const hookLines = formatHooks(inventory);
	lines.push(`  ${label("Hooks")}${hookLines[0]}`, ...hookLines.slice(1).map((line) => `  ${label("")}${line}`));
	if (conflicts.length > 0) lines.push("");
	for (const conflict of conflicts) {
		lines.push(
			chalk.yellow(
				`  ! Conflict  ${formatItemName(conflict.kind, conflict.name)} is already provided by ${formatOwner(conflict.existing.owner)}: ${conflict.outcome}`,
			),
		);
	}
	if (!inventory.complete) {
		lines.push("");
		for (const reason of inventory.incomplete) lines.push(chalk.yellow(`  Partial     ${formatIncomplete(reason)}`));
	}
	lines.push("", chalk.dim(`  ${INVENTORY_DISCLAIMER}`));
	return lines;
}

/** Every item, grouped by type, with the file it comes from. */
export function formatInventoryDetails(inventory: CapabilityInventory): string[] {
	const lines: string[] = [];
	const group = (title: string, items: string[]) => {
		if (items.length === 0) return;
		lines.push(`  ${chalk.bold(title)}`);
		for (const item of items) lines.push(`    ${item}`);
	};
	group(
		"Tools",
		inventory.tools.map((tool) => {
			const notes = [
				tool.exposure,
				tool.namespace ? `namespace ${tool.namespace}` : undefined,
				tool.readOnly === undefined ? undefined : tool.readOnly ? "read-only hint" : "may modify",
				tool.schemaTokens > 0 ? `~${formatTokens(tool.schemaTokens)} tokens` : "not in requests",
			].filter(Boolean);
			return `${tool.name} (${notes.join(", ")})  ${chalk.dim(tool.file)}`;
		}),
	);
	group("Commands and shortcuts", [
		...inventory.commands.map((item) => `/${item.name}${describe(item.description)}  ${chalk.dim(item.file)}`),
		...inventory.shortcuts.map((item) => `${item.name}${describe(item.description)}  ${chalk.dim(item.file)}`),
		...inventory.flags.map((item) => `--${item.name} (${item.type} flag)  ${chalk.dim(item.file)}`),
	]);
	group(
		"Hooks",
		HOOK_ROLES.flatMap((role) =>
			inventory.hooks
				.filter((hook) => hook.role === role)
				.map((hook) => `${hook.event}: ${HOOK_ROLE_DESCRIPTIONS[role]}  ${chalk.dim(hook.file)}`),
		),
	);
	group(
		"Providers",
		inventory.providers.map((item) => `${item.name}  ${chalk.dim(item.file)}`),
	);
	group(
		"MCP servers",
		inventory.mcpServers.map((item) => `${item.name}  ${chalk.dim(item.file)}`),
	);
	group("Skills and prompts", [
		...inventory.skills.map(
			(item) => `skill ${item.name} (~${formatTokens(item.promptTokens)} tokens)  ${chalk.dim(item.file)}`,
		),
		...inventory.prompts.map((item) => `/${item.name} prompt${describe(item.description)}  ${chalk.dim(item.file)}`),
	]);
	group(
		"Themes",
		inventory.themes.map((item) => `${item.name}  ${chalk.dim(item.file)}`),
	);
	if (lines.length === 0) lines.push(chalk.dim("  The package registers nothing Pi can list."));
	return lines;
}

/** What "skip conflicting items" writes and what it takes along. */
export function formatExclusions(exclusions: ConflictExclusions): string[] {
	const lines: string[] = [];
	for (const type of ["extensions", "skills", "prompts", "themes"] as const) {
		for (const file of exclusions[type]) lines.push(`  Excludes ${type} file ${file}`);
	}
	for (const item of exclusions.collateral) {
		lines.push(chalk.yellow(`  Also skips ${formatItemName(item.kind, item.name)} (same file, ${item.file})`));
	}
	for (const conflict of exclusions.unskippable) {
		lines.push(
			chalk.yellow(
				`  Cannot skip ${formatItemName(conflict.kind, conflict.name)}: it is not in a package directory`,
			),
		);
	}
	return lines;
}

/** Ask what to do with the preview. `canSkip` offers "skip conflicting items". */
export async function promptPreviewAction(canSkip: boolean): Promise<PreviewAction> {
	const choices = canSkip
		? "[I]nstall  [S]kip conflicting items  [D]etails  [C]ancel"
		: "[I]nstall  [D]etails  [C]ancel";
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		for (;;) {
			const answer = await new Promise<string>((resolve) => rl.question(`  ${choices} `, resolve));
			const key = answer.trim().toLowerCase();
			if (key === "i" || key === "install" || key === "y" || key === "yes") return "install";
			if (canSkip && (key === "s" || key === "skip")) return "skip";
			if (key === "d" || key === "details") return "details";
			if (key === "c" || key === "cancel" || key === "n" || key === "no" || key === "q") return "cancel";
		}
	} finally {
		rl.close();
	}
}

function label(text: string): string {
	return text.padEnd(12);
}

function formatCounts(inventory: CapabilityInventory): string {
	const counts: Array<[number, string]> = [
		[inventory.tools.length, "tool"],
		[inventory.commands.length, "command"],
		[inventory.shortcuts.length, "shortcut"],
		[inventory.flags.length, "flag"],
		[inventory.providers.length, "provider"],
		[inventory.mcpServers.length, "MCP server"],
		[inventory.skills.length, "skill"],
		[inventory.prompts.length, "prompt"],
		[inventory.themes.length, "theme"],
	];
	// The first three always show, so "0 shortcuts" reads as checked rather than unknown.
	return counts
		.filter(([count], index) => index < 3 || count > 0)
		.map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`)
		.join(" · ");
}

function formatContext(inventory: CapabilityInventory, current: CapabilityInventory | undefined): string {
	const added = `~${formatTokens(inventory.contextTokens)} tokens per request (approx.)`;
	if (!current) return added;
	const combined = countContextTokens([current, inventory]);
	return `${added}; tools and skills now add ~${formatTokens(current.contextTokens)} → ~${formatTokens(combined)}`;
}

// `YYYY-MM-DD` in the user's time zone; the inventory keeps the UTC timestamp.
function formatLocalDate(timestamp: string): string {
	const date = new Date(timestamp);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatHooks(inventory: CapabilityInventory): string[] {
	const lines = HOOK_ROLES.flatMap((role) => {
		const events = [...new Set(inventory.hooks.filter((hook) => hook.role === role).map((hook) => hook.event))];
		if (events.length === 0) return [];
		const text = `${HOOK_ROLE_DESCRIPTIONS[role]}: ${events.join(", ")}`;
		return [role === "observe" ? text : chalk.yellow(text)];
	});
	return lines.length > 0 ? lines : ["none"];
}

function formatIncomplete(reason: IncompleteReason): string {
	switch (reason.kind) {
		case "load-error":
			return `${reason.file} failed to load: ${reason.error}`;
		case "late-registration":
			return `${reason.file} handles ${reason.event}: it may register more after startup`;
	}
}

function formatItemName(kind: string, name: string): string {
	switch (kind) {
		case "command":
		case "prompt":
			return `/${name}`;
		case "flag":
			return `--${name}`;
		case "hook":
			return `hook ${name}`;
		default:
			return `${kind} ${name}`;
	}
}

function formatOwner(owner: string): string {
	return owner === "builtin" ? "Pi itself" : owner;
}

function formatTokens(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

function describe(description: string | undefined): string {
	return description ? chalk.dim(` - ${description}`) : "";
}
