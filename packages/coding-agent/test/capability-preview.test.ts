import { afterEach, describe, expect, it, vi } from "vitest";
import { formatInventorySummary } from "../src/cli/capability-preview.ts";
import {
	CAPABILITY_INVENTORY_SCHEMA_VERSION,
	type CapabilityInventory,
	type InventoryTool,
} from "../src/core/capability-inventory.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function inventory(overrides: Partial<CapabilityInventory>): CapabilityInventory {
	return {
		schemaVersion: CAPABILITY_INVENTORY_SCHEMA_VERSION,
		source: "test",
		package: "pi-subagents",
		version: "2.3.1",
		scannedWith: "pi test",
		scannedAt: "2026-12-20T23:13:00.000Z",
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

const tool = (name: string, owner: string, schemaTokens: number): InventoryTool => ({
	name,
	exposure: "direct",
	schemaTokens,
	owner,
	file: owner === "builtin" ? `builtin:${name}` : "extensions/main.ts",
});

// Strip chalk colors so the assertions read the plain text.
const plain = (lines: string[]) => stripAnsi(lines.join("\n"));

describe("capability preview", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	describe("scan date", () => {
		it("shows the date in the user's time zone", () => {
			const scanned = inventory({ scannedAt: "2026-12-20T23:13:00.000Z" });

			vi.stubEnv("TZ", "Pacific/Kiritimati");
			expect(plain(formatInventorySummary(scanned, []))).toContain("on 2026-12-21 (complete)");

			vi.stubEnv("TZ", "America/Los_Angeles");
			expect(plain(formatInventorySummary(scanned, []))).toContain("on 2026-12-20 (complete)");
		});
	});

	describe("context line", () => {
		it("counts a tool the package shares with the current setup once in the new total", () => {
			const current = inventory({
				tools: [tool("read", "builtin", 300), tool("subagent", "./crew.ts", 25)],
				contextTokens: 325,
			});
			const incoming = inventory({
				tools: [tool("subagent", "npm:pi-subagents", 25), tool("delegate", "npm:pi-subagents", 25)],
				contextTokens: 50,
			});

			expect(plain(formatInventorySummary(incoming, [], current))).toContain(
				"~50 tokens per request (approx.); tools and skills now add ~325 → ~350",
			);
		});
	});
});
