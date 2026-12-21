/**
 * Capability inventory: what a Pi package or the current setup registers once loaded.
 *
 * The inventory is built by loading resources the way Pi does at startup (the extension
 * factories run), then reading what they registered: tools, commands, shortcuts, flags,
 * providers, MCP servers, event hooks, skills, prompt templates and themes. It is an
 * inventory, not a security review: anything an extension registers later (inside a
 * command, after a network call, on session start) is not seen, and the inventory says so.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { VERSION } from "../config.ts";
import { loadThemeFromPath, type Theme } from "../modes/interactive/theme/theme.ts";
import { stripBom } from "../utils/text.ts";
import { loadExtensions } from "./extensions/loader.ts";
import { buildBuiltinKeybindings } from "./extensions/runner.ts";
import type { Extension, InlineExtension, LoadExtensionsResult, ToolDefinition } from "./extensions/types.ts";
import { KeybindingsManager } from "./keybindings.ts";
import { DefaultPackageManager, type ResolvedResource } from "./package-manager.ts";
import { loadPromptTemplates, type PromptTemplate } from "./prompt-templates.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { DEFAULT_TOOL_NAMES, type SettingsManager } from "./settings-manager.ts";
import { formatSkillsForPrompt, loadSkills, type Skill } from "./skills.ts";
import { BUILTIN_SLASH_COMMANDS } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, type SourceInfo } from "./source-info.ts";
import { allToolNames, createToolDefinition } from "./tools/index.ts";

/** Version of the inventory JSON shape. Bump it when a field changes meaning or is removed. */
export const CAPABILITY_INVENTORY_SCHEMA_VERSION = 1;

/** Who provides a capability and from which file. */
export interface CapabilityOwner {
	/** Package source (`npm:foo`), `builtin`, or the path of a top-level resource. */
	owner: string;
	/** Path relative to the package root inside a package, `builtin:<name>` for built-ins, else absolute. */
	file: string;
}

export interface InventoryTool extends CapabilityOwner {
	name: string;
	/** How the model reaches the tool; see `ToolExposure`. */
	exposure: NonNullable<ToolDefinition["exposure"]>;
	namespace?: string;
	/** The author's read-only hint (`annotations.readOnlyHint`); undefined when not declared. */
	readOnly?: boolean;
	/**
	 * Approximate tokens the tool adds to every request while active; 0 when not declared to the model.
	 * A built-in tool counts only when the `defaultTools` setting (or Pi's default) selects it.
	 */
	schemaTokens: number;
}

export interface InventoryNamedItem extends CapabilityOwner {
	name: string;
	description?: string;
}

export interface InventoryFlag extends CapabilityOwner {
	name: string;
	type: "boolean" | "string";
}

export interface InventorySkill extends CapabilityOwner {
	name: string;
	/** Approximate tokens the skill's entry adds to the system prompt; 0 when the model cannot invoke it. */
	promptTokens: number;
}

/** What a subscription to an event allows, highest impact first. */
export type HookRole = "model-request" | "tool-gate" | "messages" | "session-gate" | "observe";

export interface InventoryHook extends CapabilityOwner {
	event: string;
	role: HookRole;
}

/** Why an inventory may miss registrations. */
export type IncompleteReason =
	| { kind: "load-error"; file: string; error: string }
	| { kind: "late-registration"; file: string; event: string };

export interface CapabilityInventory {
	schemaVersion: typeof CAPABILITY_INVENTORY_SCHEMA_VERSION;
	/** The source the inventory was built for, such as `npm:foo`, or `current-setup`. */
	source: string;
	/** `name` and `version` from the package's package.json, when it has one. */
	package?: string;
	version?: string;
	scannedWith: string;
	/** Time of the scan as an ISO 8601 UTC timestamp (`Date.prototype.toISOString`). */
	scannedAt: string;
	/** Where the scan ran. Only local scans exist: pi.dev does not publish inventories. */
	scan: "local";
	complete: boolean;
	incomplete: IncompleteReason[];
	tools: InventoryTool[];
	commands: InventoryNamedItem[];
	shortcuts: InventoryNamedItem[];
	flags: InventoryFlag[];
	providers: InventoryNamedItem[];
	mcpServers: InventoryNamedItem[];
	skills: InventorySkill[];
	prompts: InventoryNamedItem[];
	themes: InventoryNamedItem[];
	hooks: InventoryHook[];
	/** Approximate tokens added to every request by active tool schemas and skill entries; see `countContextTokens`. */
	contextTokens: number;
}

/** Plain-language meaning of each hook role, for previews and docs. */
export const HOOK_ROLE_DESCRIPTIONS: Record<HookRole, string> = {
	"model-request": "Can read and change every model request",
	"tool-gate": "Can block or change tool calls, their results and shell commands",
	messages: "Can change user input and messages, or steer the agent loop",
	"session-gate": "Can cancel or change session operations and resource discovery",
	observe: "Observes only",
};

/** Hook roles ordered by impact, highest first. */
export const HOOK_ROLES: readonly HookRole[] = ["model-request", "tool-gate", "messages", "session-gate", "observe"];

// Events whose handlers can return a result that changes what Pi does, by what the result type allows
// (see the ExtensionAPI `on` overloads). Every other event is notification-only.
const HOOK_EVENT_ROLES: Record<string, HookRole> = {
	before_provider_request: "model-request",
	before_provider_headers: "model-request",
	context: "model-request",
	context_with_system: "model-request",
	before_agent_start: "model-request",
	tool_call: "tool-gate",
	tool_result: "tool-gate",
	user_bash: "tool-gate",
	input: "messages",
	message_end: "messages",
	turn_end: "messages",
	agent_before_settle: "messages",
	session_before_switch: "session-gate",
	session_before_fork: "session-gate",
	session_before_compact: "session-gate",
	session_before_tree: "session-gate",
	cache_warming_decision: "session-gate",
	project_trust: "session-gate",
	resources_discover: "session-gate",
};

// Extensions that handle these events can register tools or resources after the scan.
const LATE_REGISTRATION_EVENTS = new Set(["session_start", "resources_discover"]);

/** Role of a subscription to `event`: what its handler can change. */
export function classifyHook(event: string): HookRole {
	return HOOK_EVENT_ROLES[event] ?? "observe";
}

/** Approximate tokens per request for a tool, by the repository's chars/4 heuristic; 0 when not declared. */
export function estimateToolSchemaTokens(tool: ToolDefinition): number {
	const exposure = tool.exposure ?? "direct";
	if ((exposure !== "direct" && exposure !== "model-only") || tool.defaultActive === false) return 0;
	const declaration = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
	const promptText = [tool.promptSnippet ?? "", ...(tool.promptGuidelines ?? [])].join("\n");
	return Math.ceil((declaration.length + promptText.length) / 4);
}

/** Approximate tokens a skill's entry adds to the system prompt; 0 when the model cannot invoke it. */
export function estimateSkillPromptTokens(skill: Skill): number {
	if (skill.disableModelInvocation) return 0;
	// The shared preamble of the skills block is counted once per setup, not per skill: leave it out.
	const block = formatSkillsForPrompt([skill]);
	const start = block.indexOf("  <skill>");
	const end = block.indexOf("</available_skills>");
	return Math.ceil(block.slice(start, end).length / 4);
}

/**
 * Approximate tokens per request when `inventories` load together. Each tool and skill name counts
 * once, because only one definition per name reaches the model.
 */
export function countContextTokens(inventories: readonly CapabilityInventory[]): number {
	const tools = new Map<string, InventoryTool>();
	for (const inventory of inventories) {
		for (const tool of inventory.tools) {
			const seen = tools.get(tool.name);
			// An extension tool replaces the built-in tool of its name. Between extensions load order
			// decides, so the first one stands in for both.
			if (!seen || (seen.owner === "builtin" && tool.owner !== "builtin")) tools.set(tool.name, tool);
		}
	}
	const skills = new Map<string, number>();
	for (const inventory of inventories) {
		for (const skill of inventory.skills) {
			if (!skills.has(skill.name)) skills.set(skill.name, skill.promptTokens);
		}
	}
	let total = 0;
	for (const tool of tools.values()) total += tool.schemaTokens;
	for (const tokens of skills.values()) total += tokens;
	return total;
}

export interface CollectInventoryOptions {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
}

/**
 * Build the inventory of one package source without adding it to settings.
 *
 * npm and git sources are installed into Pi's temporary package cache, as `pi -e` does; local
 * sources are read in place. The package's extension factories run in this process.
 */
export async function collectPackageInventory(
	source: string,
	options: CollectInventoryOptions,
): Promise<CapabilityInventory> {
	const packageManager = new DefaultPackageManager({
		cwd: options.cwd,
		agentDir: options.agentDir,
		settingsManager: options.settingsManager,
		// Keep stdout clean for `pi info --json`; a failure still carries the end of the output.
		commandOutput: "capture",
	});
	const resolved = await packageManager.resolveExtensionSources([source], { temporary: true });
	const failure = resolved.installFailures?.[0];
	if (failure) throw new Error(`Could not fetch ${source}: ${failure.message}`);

	const enabledPaths = (resources: ResolvedResource[]) => resources.filter((r) => r.enabled).map((r) => r.path);
	const packageRoot = [...resolved.extensions, ...resolved.skills, ...resolved.prompts, ...resolved.themes].find(
		(resource) => resource.metadata.packageRoot,
	)?.metadata.packageRoot;
	const ownerOf = (path: string): CapabilityOwner => ({
		owner: source,
		file: packageRoot ? toPosix(relative(packageRoot, path)) : path,
	});

	const extensions = await loadExtensions(enabledPaths(resolved.extensions), options.cwd);
	const skills = loadSkills({
		cwd: options.cwd,
		agentDir: options.agentDir,
		skillPaths: enabledPaths(resolved.skills),
		includeDefaults: false,
	});
	const prompts = loadPromptTemplates({
		cwd: options.cwd,
		agentDir: options.agentDir,
		promptPaths: enabledPaths(resolved.prompts),
		includeDefaults: false,
	});
	const themes: Theme[] = [];
	const themeErrors: IncompleteReason[] = [];
	for (const path of enabledPaths(resolved.themes)) {
		try {
			themes.push(loadThemeFromPath(path));
		} catch (error) {
			themeErrors.push({ kind: "load-error", file: ownerOf(path).file, error: errorMessage(error) });
		}
	}

	const inventory = buildInventory(
		source,
		{ extensions, skills: skills.skills, prompts: prompts.templates, themes },
		ownerOf,
	);
	inventory.incomplete.push(...themeErrors);
	inventory.complete = inventory.incomplete.length === 0;
	inventory.contextTokens = countContextTokens([inventory]);
	const manifest = packageRoot ? readPackageNameAndVersion(packageRoot) : undefined;
	if (manifest?.name) inventory.package = manifest.name;
	if (manifest?.version) inventory.version = manifest.version;
	return inventory;
}

export interface CollectCurrentInventoryOptions extends CollectInventoryOptions {
	/** Built-in and SDK extensions, as passed to `main()`. */
	extensionFactories?: InlineExtension[];
}

/**
 * Build the inventory of what the current setup loads: configured packages, top-level resources,
 * built-in extensions, and Pi's own tools, slash commands and keybindings.
 */
export async function collectCurrentInventory(options: CollectCurrentInventoryOptions): Promise<CapabilityInventory> {
	const loader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir: options.agentDir,
		settingsManager: options.settingsManager,
		extensionFactories: options.extensionFactories,
		noContextFiles: true,
		packageCommandOutput: "capture",
	});
	await loader.reload();
	const sourceInfoByPath = new Map<string, SourceInfo>();
	for (const extension of loader.getExtensions().extensions) {
		sourceInfoByPath.set(extension.path, extension.sourceInfo);
	}
	const { skills } = loader.getSkills();
	const { prompts } = loader.getPrompts();
	const { themes } = loader.getThemes();
	for (const item of [...skills, ...prompts]) sourceInfoByPath.set(item.filePath, item.sourceInfo);
	for (const theme of themes) {
		if (theme.sourcePath && theme.sourceInfo) sourceInfoByPath.set(theme.sourcePath, theme.sourceInfo);
	}

	const inventory = buildInventory(
		"current-setup",
		{ extensions: loader.getExtensions(), skills, prompts, themes },
		(path) => ownerFromSourceInfo(path, sourceInfoByPath.get(path)),
	);
	addBuiltins(inventory, options);
	inventory.contextTokens = countContextTokens([inventory]);
	return inventory;
}

interface LoadedResources {
	extensions: LoadExtensionsResult;
	skills: Skill[];
	prompts: PromptTemplate[];
	themes: Theme[];
}

function buildInventory(
	source: string,
	resources: LoadedResources,
	ownerOf: (path: string) => CapabilityOwner,
): CapabilityInventory {
	const inventory: CapabilityInventory = {
		schemaVersion: CAPABILITY_INVENTORY_SCHEMA_VERSION,
		source,
		scannedWith: `pi ${VERSION}`,
		scannedAt: new Date().toISOString(),
		scan: "local",
		complete: true,
		incomplete: [],
		tools: [],
		commands: [],
		shortcuts: [],
		flags: [],
		providers: [],
		mcpServers: [],
		skills: [],
		prompts: [],
		themes: [],
		hooks: [],
		contextTokens: 0,
	};

	for (const extension of resources.extensions.extensions) {
		addExtension(inventory, extension, ownerOf(extension.path));
	}
	const { runtime } = resources.extensions;
	for (const registration of runtime.pendingProviderRegistrations) {
		inventory.providers.push({ name: registration.name, ...ownerOf(registration.extensionPath) });
	}
	for (const registration of runtime.pendingNativeProviderRegistrations) {
		inventory.providers.push({ name: registration.provider.id, ...ownerOf(registration.extensionPath) });
	}
	for (const server of runtime.mcpServers.list()) {
		inventory.mcpServers.push({ name: server.name, ...ownerOf(server.extensionPath) });
	}
	for (const error of resources.extensions.errors) {
		inventory.incomplete.push({ kind: "load-error", file: ownerOf(error.path).file, error: error.error });
	}
	for (const skill of resources.skills) {
		inventory.skills.push({
			name: skill.name,
			promptTokens: estimateSkillPromptTokens(skill),
			...ownerOf(skill.filePath),
		});
	}
	for (const prompt of resources.prompts) {
		inventory.prompts.push({ name: prompt.name, description: prompt.description, ...ownerOf(prompt.filePath) });
	}
	for (const theme of resources.themes) {
		if (!theme.sourcePath) continue;
		inventory.themes.push({ name: theme.name ?? "unnamed", ...ownerOf(theme.sourcePath) });
	}
	inventory.complete = inventory.incomplete.length === 0;
	return inventory;
}

function addExtension(inventory: CapabilityInventory, extension: Extension, owner: CapabilityOwner): void {
	for (const { definition } of extension.tools.values()) {
		inventory.tools.push({
			name: definition.name,
			exposure: definition.exposure ?? "direct",
			...(definition.namespace ? { namespace: definition.namespace.name } : {}),
			...(definition.annotations?.readOnlyHint !== undefined
				? { readOnly: definition.annotations.readOnlyHint }
				: {}),
			schemaTokens: estimateToolSchemaTokens(definition),
			...owner,
		});
	}
	for (const command of extension.commands.values()) {
		inventory.commands.push({ name: command.name, description: command.description, ...owner });
	}
	for (const shortcut of extension.shortcuts.values()) {
		inventory.shortcuts.push({ name: shortcut.shortcut, description: shortcut.description, ...owner });
	}
	for (const flag of extension.flags.values()) {
		inventory.flags.push({ name: flag.name, type: flag.type, ...owner });
	}
	for (const event of extension.handlers.keys()) {
		inventory.hooks.push({ event, role: classifyHook(event), ...owner });
		if (LATE_REGISTRATION_EVENTS.has(event)) {
			inventory.incomplete.push({ kind: "late-registration", file: owner.file, event });
		}
	}
}

function addBuiltins(inventory: CapabilityInventory, options: CollectInventoryOptions): void {
	// The session starts with these built-in tools active; the others are declared only when enabled.
	const activeTools = new Set(options.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES);
	for (const name of allToolNames) {
		inventory.tools.push({
			name,
			exposure: "direct",
			schemaTokens: activeTools.has(name) ? estimateToolSchemaTokens(createToolDefinition(name, options.cwd)) : 0,
			owner: "builtin",
			file: `${BUILTIN_PATH_PREFIX}${name}`,
		});
	}
	for (const command of BUILTIN_SLASH_COMMANDS) {
		inventory.commands.push({
			name: command.name,
			description: command.description,
			owner: "builtin",
			file: `${BUILTIN_PATH_PREFIX}${command.name}`,
		});
	}
	const keybindings = buildBuiltinKeybindings(KeybindingsManager.create(options.agentDir).getEffectiveConfig());
	for (const [key, binding] of Object.entries(keybindings)) {
		if (!binding) continue;
		inventory.shortcuts.push({
			name: key,
			description: binding.restrictOverride
				? `${binding.keybinding} (reserved: Pi skips extension shortcuts on this key)`
				: binding.keybinding,
			owner: "builtin",
			file: `${BUILTIN_PATH_PREFIX}${binding.keybinding}`,
		});
	}
}

function ownerFromSourceInfo(path: string, sourceInfo: SourceInfo | undefined): CapabilityOwner {
	if (path.startsWith(BUILTIN_PATH_PREFIX)) return { owner: "builtin", file: path };
	if (sourceInfo?.origin === "package") {
		return {
			owner: sourceInfo.source,
			file: sourceInfo.baseDir ? toPosix(relative(sourceInfo.baseDir, path)) : path,
		};
	}
	return { owner: path, file: path };
}

function readPackageNameAndVersion(packageRoot: string): { name?: string; version?: string } | undefined {
	const packageJsonPath = join(packageRoot, "package.json");
	if (!existsSync(packageJsonPath)) return undefined;
	try {
		// package.json is file input: check the field types.
		const parsed: { name?: unknown; version?: unknown } = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf8")));
		return {
			...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
			...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
		};
	} catch {
		return undefined;
	}
}

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
