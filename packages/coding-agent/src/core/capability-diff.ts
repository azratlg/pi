/**
 * Capability diff: which of a package's capabilities collide with the current setup, and which
 * package files a resource filter must exclude to skip them.
 */

import { isAbsolute } from "node:path";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type { CapabilityInventory, CapabilityOwner } from "./capability-inventory.ts";

export type ConflictKind =
	| "tool"
	| "command"
	| "shortcut"
	| "flag"
	| "provider"
	| "mcp-server"
	| "skill"
	| "prompt"
	| "theme";

export interface CapabilityConflict {
	kind: ConflictKind;
	name: string;
	/** The package's item. */
	incoming: CapabilityOwner;
	/** The item the current setup already has. */
	existing: CapabilityOwner;
	/** What Pi does when both load. */
	outcome: string;
}

/** Package files to exclude so that conflicting items do not load. */
export interface ConflictExclusions {
	/** Paths relative to the package root, by resource type, for `-path` filters. */
	extensions: string[];
	skills: string[];
	prompts: string[];
	themes: string[];
	/** Items the excluded files also provide without conflicting; they are skipped too. */
	collateral: Array<{ kind: ConflictKind | "hook"; name: string; file: string }>;
	/** Conflicts no filter can skip: the item does not come from a file inside a package directory. */
	unskippable: CapabilityConflict[];
}

/**
 * Conflicts between `incoming` and `current`. Items of `current` whose owner is `ignoreOwner`
 * (the package's own configured entry, when it is reinstalled) are left out.
 */
export function findConflicts(
	incoming: CapabilityInventory,
	current: CapabilityInventory,
	ignoreOwner?: string,
): CapabilityConflict[] {
	const existing = <T extends CapabilityOwner>(items: T[]) => items.filter((item) => item.owner !== ignoreOwner);
	return [
		...matchByName("tool", incoming.tools, existing(current.tools), (name) => name, toolOutcome),
		...matchByName("command", incoming.commands, existing(current.commands), (name) => name, commandOutcome),
		...matchByName(
			"shortcut",
			incoming.shortcuts,
			existing(current.shortcuts),
			(name) => name.toLowerCase(),
			shortcutOutcome,
		),
		...matchByName(
			"flag",
			incoming.flags,
			existing(current.flags),
			(name) => name,
			() => FLAG_OUTCOME,
		),
		...matchByName(
			"provider",
			incoming.providers,
			existing(current.providers),
			(name) => name,
			() => PROVIDER_OUTCOME,
		),
		...matchByName("mcp-server", incoming.mcpServers, existing(current.mcpServers), mcpNamespace, () => MCP_OUTCOME),
		...matchByName(
			"skill",
			incoming.skills,
			existing(current.skills),
			(name) => name,
			() => RESOURCE_OUTCOME,
		),
		...matchByName(
			"prompt",
			incoming.prompts,
			existing(current.prompts),
			(name) => name,
			() => RESOURCE_OUTCOME,
		),
		...matchByName(
			"theme",
			incoming.themes,
			existing(current.themes),
			(name) => name,
			() => RESOURCE_OUTCOME,
		),
	];
}

const FLAG_OUTCOME = "both load; Pi reports a flag conflict";
const PROVIDER_OUTCOME = "both register the provider; the one registered last replaces the other";
// Registering an MCP server name another extension owns throws, so that extension fails to load.
const MCP_OUTCOME = "the extension that loads second fails to load";
const RESOURCE_OUTCOME = "only one loads; Pi reports a name collision";

function toolOutcome(existing: CapabilityOwner): string {
	return existing.owner === "builtin"
		? "the package's tool replaces the built-in tool"
		: "both load; Pi reports a tool conflict and load order decides which one the model sees";
}

function commandOutcome(existing: CapabilityOwner): string {
	return existing.owner === "builtin"
		? "same name as a built-in slash command"
		: "Pi renames both, for example /name:1 and /name:2";
}

function shortcutOutcome(existing: CapabilityOwner & { description?: string }): string {
	if (existing.owner !== "builtin") return "only one handler runs; Pi warns at startup";
	return existing.description?.includes("reserved")
		? "Pi skips the package's shortcut: the key is reserved"
		: "the package's shortcut replaces the built-in keybinding";
}

function matchByName<T extends CapabilityOwner & { name: string }>(
	kind: ConflictKind,
	incomingItems: T[],
	existingItems: T[],
	key: (name: string) => string,
	outcome: (existing: T) => string,
): CapabilityConflict[] {
	const byKey = new Map<string, T>();
	for (const item of existingItems) {
		const itemKey = key(item.name);
		if (!byKey.has(itemKey)) byKey.set(itemKey, item);
	}
	const conflicts: CapabilityConflict[] = [];
	for (const item of incomingItems) {
		const match = byKey.get(key(item.name));
		if (!match) continue;
		conflicts.push({
			kind,
			name: item.name,
			incoming: { owner: item.owner, file: item.file },
			existing: { owner: match.owner, file: match.file },
			outcome: outcome(match),
		});
	}
	return conflicts;
}

/** Package files whose exclusion skips every skippable conflict, and what else they take with them. */
export function getConflictExclusions(
	incoming: CapabilityInventory,
	conflicts: CapabilityConflict[],
): ConflictExclusions {
	const exclusions: ConflictExclusions = {
		extensions: [],
		skills: [],
		prompts: [],
		themes: [],
		collateral: [],
		unskippable: [],
	};
	for (const conflict of conflicts) {
		const file = conflict.incoming.file;
		if (!isPackageRelative(file)) {
			exclusions.unskippable.push(conflict);
			continue;
		}
		const list = exclusions[resourceTypeOf(conflict.kind)];
		if (!list.includes(file)) list.push(file);
	}

	const excludedExtensionFiles = new Set(exclusions.extensions);
	const conflicting = new Set(conflicts.map((conflict) => `${conflict.kind}\0${conflict.name}`));
	const addCollateral = (kind: ConflictKind | "hook", items: Array<CapabilityOwner & { name: string }>) => {
		for (const item of items) {
			if (excludedExtensionFiles.has(item.file) && !conflicting.has(`${kind}\0${item.name}`)) {
				exclusions.collateral.push({ kind, name: item.name, file: item.file });
			}
		}
	};
	addCollateral("tool", incoming.tools);
	addCollateral("command", incoming.commands);
	addCollateral("shortcut", incoming.shortcuts);
	addCollateral("flag", incoming.flags);
	addCollateral("provider", incoming.providers);
	addCollateral("mcp-server", incoming.mcpServers);
	addCollateral(
		"hook",
		incoming.hooks.map((hook) => ({ ...hook, name: hook.event })),
	);
	return exclusions;
}

function resourceTypeOf(kind: ConflictKind): "extensions" | "skills" | "prompts" | "themes" {
	switch (kind) {
		case "skill":
			return "skills";
		case "prompt":
			return "prompts";
		case "theme":
			return "themes";
		default:
			return "extensions";
	}
}

function isPackageRelative(file: string): boolean {
	return !isAbsolute(file) && !file.startsWith("..") && !file.startsWith("<") && !file.startsWith("builtin:");
}
