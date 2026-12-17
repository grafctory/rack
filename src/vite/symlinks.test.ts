/*
 * Copyright © 2026 Metreeca srl
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer, isFileLoadingAllowed, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { symlinks } from "./symlinks.js";


describe("symlinks()", () => {

	const root = realpathSync(mkdtempSync(join(tmpdir(), "rack-symlinks-")));

	const project = join(root, "project");
	const checkout = join(root, "checkout");
	const fork = join(root, "fork");
	const other = join(root, "other");
	const bound = join(root, "bound");
	const installed = join(project, "node_modules", "installed");

	function manifest(condition: string) {
		return {
			type: "module",
			exports: {
				".": { [condition]: "./src/index.ts", default: "./dist/index.js" },
				"./sub": { [condition]: "./src/sub.ts", default: "./dist/sub.js" },
				"./hidden": null
			}
		};
	}

	let server: ViteDevServer; // assigned once by the setup hook


	function file(path: string, content: string) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}

	function pkg(path: string, name: string, condition = "source", peerDependencies = {}) {
		file(join(path, "package.json"), JSON.stringify({ name, ...manifest(condition), peerDependencies }));
		["src/index.ts", "src/sub.ts", "dist/index.js", "dist/sub.js", "dist/hidden.js"].forEach(source =>
			file(join(path, source), "export {};\n")
		);
	}

	function dep(path: string, name: string) {
		file(join(path, "package.json"), JSON.stringify({ name, type: "module", exports: "./index.js" }));
		file(join(path, "index.js"), "export {};\n");
	}

	async function resolved(id: string, importer = "index.ts") {
		return (await server.environments.ssr.pluginContainer.resolveId(id, join(project, importer)))?.id;
	}


	beforeAll(async () => {

		file(join(project, "package.json"), JSON.stringify({
			name: "project", workspaces: ["packages/*"], dependencies: { direct: "*" }
		}));

		pkg(checkout, "linked");
		pkg(fork, "linked", "source", { nested: "*" });
		pkg(other, "other", "development");
		pkg(join(root, "scoped"), "@scope/linked");
		pkg(installed, "installed", "source", { "installed-peer": "*" });

		pkg(bound, "bound", "source", { peer: "*" });

		["peer", "private", "direct"].forEach(name => {
			dep(join(project, "node_modules", name), name);
			dep(join(bound, "node_modules", name), name);
		});

		dep(join(bound, "node_modules", "linked"), "linked"); // a registry copy of a package the project links

		["installed-peer"].forEach(name => {
			dep(join(project, "node_modules", name), name);
			dep(join(bound, "node_modules", name), name);
		});

		dep(join(installed, "node_modules", "direct"), "direct"); // a version of its own, nested by npm

		mkdirSync(join(project, "node_modules", "@scope"), { recursive: true });
		mkdirSync(join(project, "packages", "nested", "node_modules"), { recursive: true });
		file(join(project, "packages", "nested", "package.json"), JSON.stringify({ name: "nested-member" }));

		symlinkSync(checkout, join(project, "node_modules", "linked"), "dir");
		symlinkSync(join(root, "scoped"), join(project, "node_modules", "@scope", "linked"), "dir");
		symlinkSync(other, join(project, "node_modules", "other"), "dir");
		symlinkSync(bound, join(project, "node_modules", "bound"), "dir");
		symlinkSync(fork, join(project, "packages", "nested", "node_modules", "linked"), "dir");

		server = await createServer({
			root: project,
			configFile: false,
			logLevel: "silent",
			server: { middlewareMode: true, hmr: false, ws: false },
			plugins: [symlinks({ conditions: ["source", "development"] })]
		});

	});

	afterAll(async () => {
		await server?.close();
		rmSync(root, { recursive: true, force: true });
	});


	describe("linked packages", () => {

		it("should resolve the root export to source", async () => {
			expect(await resolved("linked")).toBe(join(checkout, "src/index.ts"));
		});

		it("should resolve subpath exports to source", async () => {
			expect(await resolved("linked/sub")).toBe(join(checkout, "src/sub.ts"));
		});

		it("should resolve scoped packages to source", async () => {
			expect(await resolved("@scope/linked/sub")).toBe(join(root, "scoped", "src/sub.ts"));
		});

		it("should resolve packages matching any of the listed conditions", async () => {
			expect(await resolved("other")).toBe(join(other, "src/index.ts"));
		});

		it("should leave subpaths excluded by a null target to the default resolution", async () => {
			await expect(resolved("linked/hidden")).rejects.toThrow();
		});

		it("should leave subpaths not exported to the default resolution", async () => {
			await expect(resolved("linked/missing")).rejects.toThrow();
		});

	});

	describe("lookup", () => {

		it("should find links hoisted to an ancestor of the importer", async () => {
			expect(await resolved("linked", "packages/member/src/index.ts")).toBe(join(checkout, "src/index.ts"));
		});

		it("should prefer the links nearest to the importer", async () => {
			expect(await resolved("linked", "packages/nested/src/index.ts")).toBe(join(fork, "src/index.ts"));
		});

		it("should look up imports with no importer from the project root", async () => {
			expect((await server.environments.ssr.pluginContainer.resolveId("linked"))?.id).toBe(
				join(checkout, "src/index.ts")
			);
		});

	});

	describe("dependencies of linked packages", () => {

		async function imported(id: string) {
			return (await server.environments.ssr.pluginContainer.resolveId(id, join(bound, "src/index.ts")))?.id;
		}

		it("should deduplicate linked packages", async () => {
			expect(server.config.resolve.dedupe).toEqual(expect.arrayContaining(["linked", "@scope/linked", "bound"]));
		});

		it("should deduplicate the peers of linked packages", async () => {
			expect(server.config.resolve.dedupe).toContain("peer");
		});

		it("should deduplicate the peers of packages linked into workspace members", async () => {
			expect(server.config.resolve.dedupe).toContain("nested");
		});

		it("should resolve peers from the project", async () => {
			expect(await imported("peer")).toBe(join(project, "node_modules", "peer", "index.js"));
		});

		it("should resolve dependencies of the project from the project", async () => {
			expect(await imported("direct")).toBe(join(project, "node_modules", "direct", "index.js"));
		});

		it("should resolve the peers of installed packages from the project", async () => {
			expect(await imported("installed-peer")).toBe(join(project, "node_modules", "installed-peer", "index.js"));
		});

		it("should leave installed packages on their own copies of the dependencies of the project", async () => {
			expect(await resolved("direct", "node_modules/installed/src/index.ts")).toBe(
				join(installed, "node_modules", "direct", "index.js")
			);
		});

		it("should resolve linked packages installed in the checkout from the project links", async () => {
			expect(await imported("linked")).toBe(join(checkout, "src/index.ts"));
		});

		it("should resolve other dependencies from their checkout", async () => {
			expect(await imported("private")).toBe(join(bound, "node_modules", "private", "index.js"));
		});

	});

	describe("file serving", () => {

		function allowed(path: string, { environments } = server) {
			return isFileLoadingAllowed(environments.client.config, path);
		}

		it("should allow files of linked packages", async () => {
			expect(allowed(join(checkout, "src/index.ts"))).toBe(true);
		});

		it("should allow files of packages linked into workspace members", async () => {
			expect(allowed(join(fork, "src/index.ts"))).toBe(true);
		});

		it("should allow dependencies installed in linked checkouts", async () => {
			expect(allowed(join(bound, "node_modules", "private", "index.js"))).toBe(true);
		});

		it("should keep the workspace root allowed", async () => {
			expect(allowed(join(project, "index.ts"))).toBe(true);
		});

		it("should keep files outside the workspace and linked packages denied", async () => {
			expect(allowed(join(root, "outside.ts"))).toBe(false);
		});

		describe("with a configured allow list", () => {

			const extra = join(root, "extra");

			let configured: ViteDevServer; // assigned once by the setup hook

			beforeAll(async () => {
				mkdirSync(extra, { recursive: true });
				configured = await createServer({
					root: project,
					configFile: false,
					logLevel: "silent",
					server: { middlewareMode: true, hmr: false, ws: false, fs: { allow: [extra] } },
					plugins: [symlinks({ conditions: ["source", "development"] })]
				});
			});

			afterAll(async () => {
				await configured?.close();
			});

			it("should keep the configured entries allowed", async () => {
				expect(allowed(join(extra, "index.ts"), configured)).toBe(true);
			});

			it("should allow files of linked packages", async () => {
				expect(allowed(join(checkout, "src/index.ts"), configured)).toBe(true);
			});

			it("should leave the workspace root to the configured list", async () => {
				expect(allowed(join(project, "index.ts"), configured)).toBe(false);
			});

		});

	});

	describe("installed packages", () => {

		it("should resolve to the build", async () => {
			expect(await resolved("installed")).toBe(join(installed, "dist/index.js"));
		});

	});

	describe("virtual modules", () => {

		it("should leave virtual module ids to the default resolution", async () => {
			expect(await resolved("\0vite/preload-helper.js")).toBeUndefined();
		});

	});

});

describe("duplicate copies", () => {

	const root = realpathSync(mkdtempSync(join(tmpdir(), "rack-duplicates-")));

	const skewed = join(root, "skewed");
	const transitive = join(root, "transitive");
	const tooling = join(root, "tooling");
	const dev = join(root, "dev");
	const linked = join(root, "linked");
	const workspace = join(root, "workspace");
	const checkout = join(root, "checkout");

	const members = join(root, "members"); // the client loads a second copy through a fellow member
	const apart = join(root, "apart"); // the second copy is loaded by a fellow member alone


	function pkg(path: string, manifest: Readonly<Record<string, unknown>>) {
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "package.json"), JSON.stringify(manifest));
	}

	function link(target: string, path: string) {
		mkdirSync(dirname(path), { recursive: true });
		symlinkSync(target, path, "dir");
	}

	const runtime = { dependencies: { direct: "^2.0.0", lib: "*" } };


	function skew(project: string, manifest: Readonly<Record<string, unknown>> = runtime) { // a second copy of direct
		pkg(project, { name: "project", ...manifest });
		pkg(join(project, "node_modules", "direct"), { name: "direct", version: "2.0.0" });
		pkg(join(project, "node_modules", "lib"), { name: "lib", version: "1.0.0", dependencies: { direct: "^1.0.0" } });
		pkg(join(project, "node_modules", "lib", "node_modules", "direct"), { name: "direct", version: "1.0.0" });
	}

	function start(project: string, ignore?: readonly string[]) {
		return createServer({
			root: project,
			configFile: false,
			logLevel: "silent",
			server: { middlewareMode: true, hmr: false, ws: false },
			plugins: [symlinks({ conditions: "source", ignore })]
		}).then(server => server.close());
	}


	beforeAll(async () => {

		skew(skewed);

		pkg(transitive, { name: "project", dependencies: { lib: "*", tool: "*" } });
		pkg(join(transitive, "node_modules", "lib"), { name: "lib", version: "1.0.0", dependencies: { helper: "^1" } });
		pkg(join(transitive, "node_modules", "helper"), { name: "helper", version: "1.0.0" });
		pkg(join(transitive, "node_modules", "tool"), { name: "tool", version: "1.0.0", dependencies: { helper: "^2" } });
		pkg(join(transitive, "node_modules", "tool", "node_modules", "helper"), { name: "helper", version: "2.0.0" });

		skew(tooling, { devDependencies: runtime.dependencies });

		skew(dev, { dependencies: { direct: "^2.0.0" }, devDependencies: { lib: "*" } }); // direct loaded, lib not

		skew(linked);
		pkg(checkout, { name: "checkout", version: "0.1.0" });
		link(checkout, join(linked, "node_modules", "checkout"));

		skew(workspace, { ...runtime, workspaces: ["packages/*"] });
		pkg(join(workspace, "packages", "member"), { name: "member", version: "0.1.0" });
		link(join(workspace, "packages", "member"), join(workspace, "node_modules", "member"));

		pkg(members, { name: "members", workspaces: ["packages/*"] });
		pkg(join(members, "packages", "client"), { name: "client", dependencies: { shared: "*", direct: "^2.0.0" } });
		pkg(join(members, "packages", "shared"), { name: "shared", dependencies: { direct: "^1.0.0" } });
		pkg(join(members, "packages", "client", "node_modules", "direct"), { name: "direct", version: "2.0.0" });
		pkg(join(members, "node_modules", "direct"), { name: "direct", version: "1.0.0" });
		mkdirSync(join(members, "packages", "client", "src"), { recursive: true });
		link(join(members, "packages", "client"), join(members, "node_modules", "client"));
		link(join(members, "packages", "shared"), join(members, "node_modules", "shared"));

		pkg(apart, { name: "apart", workspaces: ["packages/*"] });
		pkg(join(apart, "packages", "client"), { name: "client", dependencies: { direct: "^2.0.0" } });
		pkg(join(apart, "packages", "server"), { name: "server", dependencies: { direct: "^1.0.0" } });
		pkg(join(apart, "node_modules", "direct"), { name: "direct", version: "2.0.0" });
		pkg(join(apart, "packages", "server", "node_modules", "direct"), { name: "direct", version: "1.0.0" });
		link(join(apart, "packages", "client"), join(apart, "node_modules", "client"));
		link(join(apart, "packages", "server"), join(apart, "node_modules", "server"));

	});

	afterAll(async () => {
		rmSync(root, { recursive: true, force: true });
	});


	it("should fail on duplicate copies of a package loaded once", async () => {
		await expect(start(skewed)).rejects.toThrow(Error);
	});

	it("should point duplicate copies to the ranges and to the ignore option", async () => {
		await expect(start(skewed)).rejects.toThrow(/align the dependency ranges.*ignore/s);
	});

	it("should ignore duplicate copies of the packages listed as ignored", async () => {
		await expect(start(skewed, ["direct"])).resolves.toBeUndefined();
	});

	it("should fail on duplicate copies when only workspace members are linked", async () => {
		await expect(start(workspace)).rejects.toThrow(Error);
	});

	it("should fail on duplicate copies when the Vite root is a workspace member", async () => {
		await expect(start(join(members, "packages", "client"))).rejects.toThrow(Error);
	});

	it("should fail on duplicate copies when the Vite root is a folder inside a workspace member", async () => {
		await expect(start(join(members, "packages", "client", "src"))).rejects.toThrow(Error);
	});

	it("should ignore duplicate copies loaded by fellow workspace members alone", async () => {
		await expect(start(join(apart, "packages", "client"))).resolves.toBeUndefined();
	});

	it("should ignore duplicate copies of packages outside the shared set", async () => {
		await expect(start(transitive)).resolves.toBeUndefined();
	});

	it("should ignore duplicate copies of development dependencies", async () => {
		await expect(start(tooling)).resolves.toBeUndefined();
	});

	it("should ignore second copies reached only through development dependencies", async () => {
		await expect(start(dev)).resolves.toBeUndefined();
	});

	it("should deduplicate rather than fail when checkouts are linked", async () => {
		await expect(start(linked)).resolves.toBeUndefined();
	});

});
