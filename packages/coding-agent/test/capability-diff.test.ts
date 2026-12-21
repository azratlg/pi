import { describe, expect, it } from "vitest";
import { findConflicts, getConflictExclusions } from "../src/core/capability-diff.ts";
import { CAPABILITY_INVENTORY_SCHEMA_VERSION, type CapabilityInventory } from "../src/core/capability-inventory.ts";

function inventory(overrides: Partial<CapabilityInventory>): CapabilityInventory {
	return {
		schemaVersion: CAPABILITY_INVENTORY_SCHEMA_VERSION,
		source: "test",
		scannedWith: "pi test",
		scannedAt: "2026-12-21T01:13:00.000Z",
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
		...overrides,
	};
}

const pkg = (file: string) => ({ owner: "npm:pi-subagents", file });
const tool = (name: string, owner: { owner: string; file: string }) => ({
	name,
	exposure: "direct" as const,
	schemaTokens: 10,
	...owner,
});

describe("capability diff", () => {
	describe("findConflicts", () => {
		it("reports overrides of built-in tools and clashes with other packages", () => {
			const incoming = inventory({
				tools: [tool("read", pkg("extensions/a.ts")), tool("subagent", pkg("extensions/a.ts"))],
				commands: [{ name: "agents", ...pkg("extensions/b.ts") }],
			});
			const current = inventory({
				tools: [tool("read", { owner: "builtin", file: "builtin:read" })],
				commands: [{ name: "agents", owner: "npm:pi-crew", file: "extensions/crew.ts" }],
			});

			const conflicts = findConflicts(incoming, current);

			expect(conflicts.map((c) => [c.kind, c.name, c.existing.owner])).toEqual([
				["tool", "read", "builtin"],
				["command", "agents", "npm:pi-crew"],
			]);
			expect(conflicts[0].outcome).toContain("replaces the built-in tool");
		});

		it("matches shortcuts case-insensitively and tells reserved keys apart", () => {
			const incoming = inventory({ shortcuts: [{ name: "Ctrl+C", ...pkg("extensions/a.ts") }] });
			const current = inventory({
				shortcuts: [
					{
						name: "ctrl+c",
						description: "app.interrupt (reserved: Pi skips...)",
						owner: "builtin",
						file: "builtin:x",
					},
				],
			});

			const [conflict] = findConflicts(incoming, current);

			expect(conflict.kind).toBe("shortcut");
			expect(conflict.outcome).toContain("skips the package's shortcut");
		});

		it("treats MCP server names that differ only in - and _ as the same", () => {
			const incoming = inventory({ mcpServers: [{ name: "agent-tools", ...pkg("extensions/a.ts") }] });
			const current = inventory({ mcpServers: [{ name: "agent_tools", owner: "npm:other", file: "index.ts" }] });

			expect(findConflicts(incoming, current).map((c) => c.kind)).toEqual(["mcp-server"]);
		});

		it("ignores the package's own configured copy on reinstall", () => {
			const incoming = inventory({ tools: [tool("subagent", pkg("extensions/a.ts"))] });
			const current = inventory({
				tools: [tool("subagent", { owner: "npm:pi-subagents@2.3.0", file: "extensions/a.ts" })],
			});

			expect(findConflicts(incoming, current, "npm:pi-subagents@2.3.0")).toEqual([]);
			expect(findConflicts(incoming, current)).toHaveLength(1);
		});
	});

	describe("getConflictExclusions", () => {
		it("excludes the files of conflicting items and lists what else those files provide", () => {
			const incoming = inventory({
				tools: [tool("subagent", pkg("extensions/a.ts")), tool("other", pkg("extensions/b.ts"))],
				commands: [{ name: "agents", ...pkg("extensions/a.ts") }],
				hooks: [{ event: "agent_end", role: "observe", ...pkg("extensions/a.ts") }],
				skills: [{ name: "delegate", promptTokens: 5, ...pkg("skills/delegate/SKILL.md") }],
			});
			const current = inventory({
				commands: [{ name: "agents", owner: "npm:pi-crew", file: "x.ts" }],
				skills: [{ name: "delegate", promptTokens: 5, owner: "npm:pi-crew", file: "skills/delegate/SKILL.md" }],
			});

			const exclusions = getConflictExclusions(incoming, findConflicts(incoming, current));

			expect(exclusions.extensions).toEqual(["extensions/a.ts"]);
			expect(exclusions.skills).toEqual(["skills/delegate/SKILL.md"]);
			expect(exclusions.collateral).toEqual([
				{ kind: "tool", name: "subagent", file: "extensions/a.ts" },
				{ kind: "hook", name: "agent_end", file: "extensions/a.ts" },
			]);
			expect(exclusions.unskippable).toEqual([]);
		});

		it("cannot skip items of a single-file source", () => {
			const incoming = inventory({ commands: [{ name: "agents", owner: "/abs/ext.ts", file: "/abs/ext.ts" }] });
			const current = inventory({ commands: [{ name: "agents", owner: "npm:pi-crew", file: "x.ts" }] });

			const exclusions = getConflictExclusions(incoming, findConflicts(incoming, current));

			expect(exclusions.extensions).toEqual([]);
			expect(exclusions.unskippable.map((c) => c.name)).toEqual(["agents"]);
		});
	});
});
