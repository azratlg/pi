import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { main } from "../src/main.ts";

describe("capability preview commands", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;
	let packageDir: string;
	let markerPath: string;
	let output: string[];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-capability-preview-"));
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		packageDir = join(tempDir, "pi-subagents");
		markerPath = join(tempDir, "factory-ran");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(packageDir, "extensions"), { recursive: true });
		writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "pi-subagents", version: "2.3.1" }));
		writeFileSync(
			join(packageDir, "extensions", "main.ts"),
			`import { writeFileSync } from "node:fs";
export default function (pi) {
	writeFileSync(${JSON.stringify(markerPath)}, "ran");
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Run a sub-agent",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	});
	pi.registerCommand("agents", { handler: async () => {} });
	pi.on("context", () => {});
}
`,
		);

		output = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			output.push(args.join(" "));
		});
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			output.push(args.join(" "));
		});
		vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
			process.exitCode = code === undefined || code === null || Number(code) === 0 ? undefined : code;
			return undefined as never;
		}) as typeof process.exit);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		process.exitCode = undefined;
		// A stub, not process.chdir: Windows cannot remove the working directory in afterEach.
		vi.spyOn(process, "cwd").mockReturnValue(projectDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.exitCode = undefined;
		rmSync(tempDir, { recursive: true, force: true });
	});

	function addUserExtension(code: string): void {
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "crew.ts"), code);
	}

	function readSettings(): { packages?: unknown[] } {
		return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
	}

	describe("pi info", () => {
		it("prints the inventory and conflicts as JSON without changing settings", async () => {
			addUserExtension(
				`export default function (pi) { pi.registerCommand("agents", { handler: async () => {} }); }`,
			);

			await main(["info", packageDir, "--json"]);

			expect(process.exitCode).toBeUndefined();
			const json = output.find((line) => line.startsWith("{"));
			const result = JSON.parse(json ?? "");
			expect(result.inventory).toMatchObject({ package: "pi-subagents", version: "2.3.1", complete: true });
			expect(result.inventory.tools.map((tool: { name: string }) => tool.name)).toEqual(["subagent"]);
			expect(result.inventory.hooks).toEqual([expect.objectContaining({ event: "context", role: "model-request" })]);
			expect(result.conflicts).toEqual([
				expect.objectContaining({ kind: "command", name: "agents", outcome: expect.stringContaining("renames") }),
			]);
			expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
		});

		it("prints a readable summary with the inventory disclaimer", async () => {
			await main(["info", packageDir]);

			const text = output.join("\n");
			expect(text).toContain("pi-subagents 2.3.1");
			expect(text).toContain("1 tool · 1 command · 0 shortcuts");
			expect(text).toContain("Can read and change every model request: context");
			expect(text).toContain("This is an inventory, not a security review.");
		});

		it("requires a source", async () => {
			await main(["info"]);

			expect(process.exitCode).toBe(1);
			expect(output.join("\n")).toContain("Missing info source.");
		});
	});

	describe("pi install preview", () => {
		it("shows the preview and installs without asking when no terminal is attached", async () => {
			addUserExtension(
				`export default function (pi) { pi.registerCommand("agents", { handler: async () => {} }); }`,
			);

			await main(["install", packageDir]);

			const text = output.join("\n");
			expect(text).toContain("runs its extension code");
			expect(text).toContain("! Conflict  /agents is already provided by");
			expect(text).toContain(`Installed ${packageDir}`);
			expect(readSettings().packages).toHaveLength(1);
		});

		it("does not run the package's code with --no-preview", async () => {
			await main(["install", packageDir, "--no-preview"]);

			expect(existsSync(markerPath)).toBe(false);
			expect(output.join("\n")).not.toContain("Adds");
			expect(readSettings().packages).toHaveLength(1);
		});

		it("does not run the package's code when installPreview is never", async () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ installPreview: "never" }));

			await main(["install", packageDir]);

			expect(existsSync(markerPath)).toBe(false);
			expect(readSettings().packages).toHaveLength(1);
		});

		it("prints nothing with conflicts-only when there is no conflict", async () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ installPreview: "conflicts-only" }));

			await main(["install", packageDir]);

			expect(output.join("\n")).not.toContain("Adds");
			expect(readSettings().packages).toHaveLength(1);
		});

		it("rejects preview options on other commands", async () => {
			await main(["remove", packageDir, "--yes"]);

			expect(process.exitCode).toBe(1);
			expect(output.join("\n")).toContain('Unknown option --yes for "remove".');
		});
	});

	describe("conflict exclusions in settings", () => {
		it("turns a string entry into a filter that excludes the conflicting files", () => {
			const settingsManager = SettingsManager.inMemory({ packages: ["npm:pi-subagents"] });
			const packageManager = new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager });

			const changed = packageManager.addPackageExclusions("npm:pi-subagents", {
				extensions: ["extensions/main.ts"],
				skills: ["skills/delegate/SKILL.md"],
			});

			expect(changed).toBe(true);
			expect(settingsManager.getGlobalSettings().packages).toEqual([
				{
					source: "npm:pi-subagents",
					extensions: ["-extensions/main.ts"],
					skills: ["-skills/delegate/SKILL.md"],
				},
			]);
		});

		it("keeps an existing empty filter and does not repeat a pattern", () => {
			const settingsManager = SettingsManager.inMemory({
				packages: [{ source: "npm:pi-subagents", skills: [], extensions: ["-extensions/main.ts"] }],
			});
			const packageManager = new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager });

			packageManager.addPackageExclusions("npm:pi-subagents", {
				extensions: ["extensions/main.ts"],
				skills: ["skills/delegate/SKILL.md"],
			});

			expect(settingsManager.getGlobalSettings().packages).toEqual([
				{ source: "npm:pi-subagents", skills: [], extensions: ["-extensions/main.ts"] },
			]);
		});

		it("reports no change for a package that is not configured", () => {
			const settingsManager = SettingsManager.inMemory();
			const packageManager = new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager });

			expect(packageManager.addPackageExclusions("npm:missing", { extensions: ["a.ts"] })).toBe(false);
		});
	});
});
