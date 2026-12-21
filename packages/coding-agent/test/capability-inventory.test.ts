import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CAPABILITY_INVENTORY_SCHEMA_VERSION,
	type CapabilityInventory,
	classifyHook,
	collectCurrentInventory,
	collectPackageInventory,
	countContextTokens,
	estimateToolSchemaTokens,
	type InventorySkill,
	type InventoryTool,
} from "../src/core/capability-inventory.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const FULL_EXTENSION = `
export default function (pi) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Run a sub-agent",
		parameters: { type: "object", properties: { task: { type: "string" } } },
		annotations: { readOnlyHint: false },
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	});
	pi.registerTool({
		name: "hidden_helper",
		label: "Hidden",
		description: "Only reachable from codemode",
		exposure: "codemode",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	});
	pi.registerCommand("agents", { description: "List agents", handler: async () => {} });
	pi.registerShortcut("ctrl+shift+a", { description: "Open agents", handler: () => {} });
	pi.registerFlag("agents-model", { type: "string" });
	pi.registerMcpServer("agent-tools", { command: "node", args: ["server.js"] });
	pi.on("before_provider_request", () => {});
	pi.on("tool_call", () => {});
	pi.on("agent_end", () => {});
}
`;

describe("capability inventory", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-capability-inventory-"));
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writePackage(name: string, files: Record<string, string>): string {
		const root = join(tempDir, name);
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(join(root, file, ".."), { recursive: true });
			writeFileSync(join(root, file), content);
		}
		return root;
	}

	function options() {
		return { cwd: projectDir, agentDir, settingsManager: SettingsManager.inMemory() };
	}

	describe("hook roles", () => {
		it("groups events by what their handlers can change", () => {
			expect(classifyHook("before_provider_request")).toBe("model-request");
			expect(classifyHook("context")).toBe("model-request");
			expect(classifyHook("tool_call")).toBe("tool-gate");
			expect(classifyHook("user_bash")).toBe("tool-gate");
			expect(classifyHook("input")).toBe("messages");
			expect(classifyHook("session_before_fork")).toBe("session-gate");
			expect(classifyHook("agent_end")).toBe("observe");
			expect(classifyHook("message_update")).toBe("observe");
		});
	});

	describe("context cost", () => {
		const tool = (overrides: Partial<ToolDefinition>) =>
			({
				name: "t",
				label: "t",
				description: "x".repeat(400),
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [], details: undefined }),
				...overrides,
			}) as unknown as ToolDefinition;

		it("counts tools declared to the model by chars/4", () => {
			expect(estimateToolSchemaTokens(tool({}))).toBeGreaterThan(100);
			expect(estimateToolSchemaTokens(tool({ promptSnippet: "y".repeat(400) }))).toBeGreaterThan(
				estimateToolSchemaTokens(tool({})),
			);
		});

		it("counts nothing for tools the model does not see", () => {
			expect(estimateToolSchemaTokens(tool({ exposure: "codemode" }))).toBe(0);
			expect(estimateToolSchemaTokens(tool({ exposure: "hidden" }))).toBe(0);
			expect(estimateToolSchemaTokens(tool({ defaultActive: false }))).toBe(0);
		});
	});

	describe("countContextTokens", () => {
		const entry = (name: string, owner: string, schemaTokens: number): InventoryTool => ({
			name,
			exposure: "direct",
			schemaTokens,
			owner,
			file: owner === "builtin" ? `builtin:${name}` : "extensions/a.ts",
		});
		const skill = (name: string, promptTokens: number): InventorySkill => ({
			name,
			promptTokens,
			owner: "npm:x",
			file: `skills/${name}/SKILL.md`,
		});
		const inventoryOf = (tools: InventoryTool[], skills: InventorySkill[] = []) =>
			({ tools, skills }) as unknown as CapabilityInventory;

		it("sums tool schemas and skill entries", () => {
			expect(
				countContextTokens([inventoryOf([entry("a", "npm:x", 10), entry("b", "npm:x", 5)], [skill("s", 7)])]),
			).toBe(22);
		});

		it("counts an extension tool that replaces a built-in tool once, at the extension's size", () => {
			const current = inventoryOf([entry("read", "builtin", 300)]);
			const incoming = inventoryOf([entry("read", "npm:x", 40)]);

			expect(countContextTokens([current, incoming])).toBe(40);
		});

		it("counts a tool or skill name provided twice once", () => {
			const current = inventoryOf([entry("subagent", "./crew.ts", 25)], [skill("delegate", 30)]);
			const incoming = inventoryOf(
				[entry("subagent", "npm:x", 25), entry("delegate", "npm:x", 25)],
				[skill("delegate", 30)],
			);

			expect(countContextTokens([current, incoming])).toBe(25 + 25 + 30);
		});
	});

	describe("package inventory", () => {
		it("records what a local package registers, with files relative to the package root", async () => {
			const root = writePackage("pi-subagents", {
				"package.json": JSON.stringify({ name: "pi-subagents", version: "2.3.1", keywords: ["pi-package"] }),
				"extensions/main.ts": FULL_EXTENSION,
				"skills/delegate/SKILL.md": "---\nname: delegate\ndescription: Delegate work to a sub-agent.\n---\nBody\n",
				"prompts/review.md": "---\ndescription: Review the diff\n---\nReview it.\n",
			});

			const inventory = await collectPackageInventory(root, options());

			expect(inventory.schemaVersion).toBe(CAPABILITY_INVENTORY_SCHEMA_VERSION);
			expect(inventory).toMatchObject({ source: root, package: "pi-subagents", version: "2.3.1", scan: "local" });
			expect(new Date(inventory.scannedAt).toISOString()).toBe(inventory.scannedAt);
			expect(inventory.complete).toBe(true);
			expect(inventory.tools.map((t) => [t.name, t.exposure, t.readOnly, t.file])).toEqual([
				["subagent", "direct", false, "extensions/main.ts"],
				["hidden_helper", "codemode", undefined, "extensions/main.ts"],
			]);
			expect(inventory.tools[0].schemaTokens).toBeGreaterThan(0);
			expect(inventory.tools[1].schemaTokens).toBe(0);
			expect(inventory.commands.map((c) => c.name)).toEqual(["agents"]);
			expect(inventory.shortcuts.map((s) => s.name)).toEqual(["ctrl+shift+a"]);
			expect(inventory.flags).toMatchObject([{ name: "agents-model", type: "string" }]);
			expect(inventory.mcpServers.map((s) => s.name)).toEqual(["agent-tools"]);
			expect(inventory.hooks.map((h) => [h.event, h.role])).toEqual([
				["before_provider_request", "model-request"],
				["tool_call", "tool-gate"],
				["agent_end", "observe"],
			]);
			expect(inventory.skills).toMatchObject([{ name: "delegate", file: "skills/delegate/SKILL.md" }]);
			expect(inventory.skills[0].promptTokens).toBeGreaterThan(0);
			expect(inventory.prompts).toMatchObject([{ name: "review", file: "prompts/review.md" }]);
			expect(inventory.contextTokens).toBe(inventory.tools[0].schemaTokens + inventory.skills[0].promptTokens);
		});

		it("marks the inventory partial when an extension can register more after startup", async () => {
			const root = writePackage("late", {
				"extensions/late.ts": `export default function (pi) { pi.on("session_start", () => {}); }`,
			});

			const inventory = await collectPackageInventory(root, options());

			expect(inventory.complete).toBe(false);
			expect(inventory.incomplete).toEqual([
				{ kind: "late-registration", file: "extensions/late.ts", event: "session_start" },
			]);
		});

		it("marks the inventory partial when an extension fails to load", async () => {
			const root = writePackage("broken", {
				"extensions/broken.ts": `export default function () { throw new Error("needs a token"); }`,
			});

			const inventory = await collectPackageInventory(root, options());

			expect(inventory.complete).toBe(false);
			expect(inventory.incomplete).toHaveLength(1);
			expect(inventory.incomplete[0]).toMatchObject({ kind: "load-error", file: "extensions/broken.ts" });
		});
	});

	describe("current setup inventory", () => {
		it("includes Pi's built-in tools, commands and keybindings and the user's extensions", async () => {
			mkdirSync(join(agentDir, "extensions"), { recursive: true });
			writeFileSync(
				join(agentDir, "extensions", "mine.ts"),
				`export default function (pi) { pi.registerCommand("mine", { handler: async () => {} }); }`,
			);
			const settingsManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			const inventory = await collectCurrentInventory({ cwd: projectDir, agentDir, settingsManager });

			expect(inventory.tools).toContainEqual(expect.objectContaining({ name: "read", owner: "builtin" }));
			expect(inventory.commands).toContainEqual(expect.objectContaining({ name: "model", owner: "builtin" }));
			expect(inventory.commands).toContainEqual(expect.objectContaining({ name: "mine" }));
			expect(inventory.shortcuts.some((shortcut) => shortcut.owner === "builtin")).toBe(true);
		});

		it("counts the context cost of the built-in tools the session starts with", async () => {
			const settingsManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			const inventory = await collectCurrentInventory({ cwd: projectDir, agentDir, settingsManager });

			const tokensOf = (name: string) => inventory.tools.find((tool) => tool.name === name)?.schemaTokens;
			for (const name of ["read", "bash", "edit", "write"]) expect(tokensOf(name)).toBeGreaterThan(0);
			for (const name of ["grep", "find", "ls", "powershell"]) expect(tokensOf(name)).toBe(0);
			expect(inventory.contextTokens).toBe(countContextTokens([inventory]));
			expect(inventory.contextTokens).toBeGreaterThan(0);
		});

		it("follows the defaultTools setting for built-in tools", async () => {
			const settingsManager = SettingsManager.inMemory({ defaultTools: ["read", "grep"] });

			const inventory = await collectCurrentInventory({ cwd: projectDir, agentDir, settingsManager });

			const tokensOf = (name: string) => inventory.tools.find((tool) => tool.name === name)?.schemaTokens;
			expect(tokensOf("read")).toBeGreaterThan(0);
			expect(tokensOf("grep")).toBeGreaterThan(0);
			expect(tokensOf("bash")).toBe(0);
		});
	});
});
