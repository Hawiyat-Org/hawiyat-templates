import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	buildVersionHistory,
	cliMain,
	createGitHubClient,
	createRegistryClient,
	extractComposeServiceImages,
	formatPinnedImage,
	inferPrimaryAppImageCandidate,
	parseArgs,
	parseGitHubRepoUrl,
	parseVersionTag,
	renderReport,
	resolveBlueprintFile,
	rewriteComposeServiceImage,
	runTemplateUpdate,
	selectLatestStableTag,
} from "./update-templates.mjs";

const digest = (char) => `sha256:${char.repeat(64)}`;
const DIGEST_A = digest("a");
const DIGEST_B = digest("b");
const DIGEST_C = digest("c");

const jsonResponse = (body, status = 200, headers = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

const writeFixture = async (meta, blueprints) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "hawiyat-template-update-"));
	await writeFile(
		path.join(root, "meta.json"),
		`${JSON.stringify(meta, null, 2)}\n`,
		"utf8",
	);
	for (const [id, files] of Object.entries(blueprints)) {
		const dir = path.join(root, "blueprints", id);
		await mkdir(dir, { recursive: true });
		for (const [name, content] of Object.entries(files)) {
			await writeFile(path.join(dir, name), content, "utf8");
		}
	}
	return root;
};

const baseMeta = (id, overrides = {}) => ({
	id,
	name: id,
	version: "1.0.0",
	description: "Test template",
	logo: "logo.png",
	links: {
		github: `https://github.com/acme/${id}`,
		website: "https://example.com",
		docs: "https://example.com/docs",
	},
	tags: ["test"],
	...overrides,
});

test("resolveLatestStable selection excludes prerelease, dynamic and wrong variants", () => {
	const tags = [
		"1.2.3",
		"1.2.4",
		"1.2.4-rc.1",
		"1.2.5-beta2",
		"latest",
		"stable",
		"edge",
		"release",
		"1.3.0-alpine",
		"nightly-2025",
	];
	const result = selectLatestStableTag(tags, "1.2.3");
	assert.equal(result.tag, "1.2.4");
	assert.equal(result.variant, "");
	assert.equal(result.isCurrent, false);

	const variant = selectLatestStableTag(
		["1.2.3-alpine", "1.2.4", "1.3.0-rc1-alpine", "1.3.0-alpine", "1.4.0"],
		"1.2.3-alpine",
	);
	assert.equal(variant.tag, "1.3.0-alpine");

	const latest = selectLatestStableTag(["1.0.0", "1.0.1", "latest"], "latest");
	assert.equal(latest.tag, "1.0.1");

	const current = selectLatestStableTag(["1.2.3", "1.2.4-rc1"], "1.2.3");
	assert.equal(current.tag, "1.2.3");
	assert.equal(current.isCurrent, true);

	assert.equal(parseVersionTag("1.0.0-rc.1"), null);
	assert.equal(parseVersionTag("1.0.0-alpine").variant, "alpine");
	assert.equal(parseVersionTag("RELEASE.2025-01-01T00-00-00Z"), null);

	// Date/build suffixes like 2026.1.24-1 are build revisions, not variants.
	assert.equal(parseVersionTag("2026.1.24-1").variant, "");
	assert.equal(parseVersionTag("2026.1.24-2").variant, "");
	assert.deepEqual(parseVersionTag("2026.1.24-1").version, [
		2026, 1, 24, 0, 1,
	]);
	assert.equal(parseVersionTag("2026.1.24-1-alpine").variant, "alpine");
	assert.equal(parseVersionTag("2026.1.24-1-rc1"), null);

	const buildRevision = selectLatestStableTag(
		["2026.1.24-1", "2026.1.24-2", "2026.1.25-1", "2027.1.1"],
		"2026.1.24-1",
	);
	assert.equal(buildRevision.tag, "2026.1.25-1");
	const sameDayBuild = selectLatestStableTag(
		["2026.1.24-1", "2026.1.24-2", "2027.1.1"],
		"2026.1.24-1",
	);
	assert.equal(sameDayBuild.tag, "2026.1.24-2");

	// Never jump major/version family: major-only current tag stays on 16.x.
	const majorOnly = selectLatestStableTag(
		["16", "16.4.1", "16.5.0-rc.1", "17.0.0", "18.2.0"],
		"16",
	);
	assert.equal(majorOnly.tag, "16.4.1");
	const majorOnlyCurrent = selectLatestStableTag(
		["16", "17.0.0", "18.2.0"],
		"16",
	);
	assert.equal(majorOnlyCurrent.tag, "16");
	assert.equal(majorOnlyCurrent.isCurrent, true);

	// Short major.minor tags keep the minor line; full versions may stay in major.
	const shortMinor = selectLatestStableTag(
		["1.2", "1.2.3", "1.2.4", "1.3.0", "2.0.0"],
		"1.2",
	);
	assert.equal(shortMinor.tag, "1.2.4");
	const fullVersion = selectLatestStableTag(
		["1.2.3", "1.2.4", "1.9.0", "2.0.0"],
		"1.2.3",
	);
	assert.equal(fullVersion.tag, "1.9.0");

	assert.throws(
		() => selectLatestStableTag(["1.9.9", "2.1.0"], "2.2.0"),
		(error) => error.code === "registry-behind-current",
	);
	assert.throws(
		() => selectLatestStableTag(["1.9.9"], "2.0.0"),
		(error) => error.code === "no-stable-tags",
	);

	assert.throws(
		() => selectLatestStableTag(["v1.1.0", "1.1.0"], "1.0.0"),
		(error) => error.code === "ambiguous-tags",
	);
	assert.throws(
		() => selectLatestStableTag(["1.0.0"], "php8.2-apache"),
		(error) => error.code === "unparseable-current-tag",
	);
	assert.throws(
		() => selectLatestStableTag(["1.2.3"], "v1.2.3"),
		(error) => error.code === "ambiguous-current-tag",
	);
	assert.throws(
		() => selectLatestStableTag(["latest", "nightly"], "latest"),
		(error) => error.code === "no-stable-tags",
	);
});

test("buildVersionHistory dedupes, orders newest-first and caps at 20", () => {
	const existing = Array.from({ length: 19 }, (_, index) => ({
		tag: `0.0.${19 - index}`,
		digest: digest(String(index % 10)),
	}));
	const newCurrent = { tag: "2.0.0", digest: DIGEST_C };
	const previous = { tag: "1.2.3", digest: DIGEST_A };
	const history = buildVersionHistory(
		[{ tag: "1.2.3", digest: DIGEST_A }, ...existing],
		previous,
		newCurrent,
	);
	assert.equal(history.length, 20);
	assert.deepEqual(history[0], newCurrent);
	assert.deepEqual(history[1], previous);
	assert.equal(new Set(history.map((entry) => entry.tag)).size, 20);
	assert.equal(history.at(-1).tag, "0.0.2");

	const sameTag = buildVersionHistory(
		[
			{ tag: "1.2.3", digest: DIGEST_A },
			{ tag: "1.2.2", digest: DIGEST_B },
		],
		{ tag: "1.2.3", digest: DIGEST_A },
		{ tag: "1.2.3", digest: DIGEST_C },
	);
	assert.deepEqual(sameTag, [
		{ tag: "1.2.3", digest: DIGEST_C },
		{ tag: "1.2.2", digest: DIGEST_B },
	]);
	assert.equal(
		buildVersionHistory(null, null, newCurrent, 1).length,
		1,
	);
});

test("compose rewrite changes only the selected service image", () => {
	const compose = `# keep this comment
version: "3.8"
services:
  demo:
    image: "ghcr.io/acme/demo:1.2.3@${DIGEST_A}"
    ports:
      - "3000"
  postgres:
    image: postgres:16-alpine
`;
	const newRef = formatPinnedImage("ghcr.io/acme/demo", "1.2.4", DIGEST_C);
	const rewritten = rewriteComposeServiceImage(compose, "demo", newRef);
	const images = extractComposeServiceImages(rewritten);
	assert.equal(images.demo, newRef);
	assert.equal(images.postgres, "postgres:16-alpine");
	assert.ok(rewritten.includes("# keep this comment"));
	const originalLines = compose.split("\n");
	const rewrittenLines = rewritten.split("\n");
	assert.equal(rewrittenLines.length, originalLines.length);
	const changedLines = rewrittenLines.filter(
		(line, index) => line !== originalLines[index],
	);
	assert.equal(changedLines.length, 1);
	assert.ok(changedLines[0].includes(newRef));
	assert.throws(
		() => rewriteComposeServiceImage(compose, "missing", newRef),
		(error) => error.code === "compose-service-missing",
	);
});

test("primary app image inference finds unambiguous services and reports ambiguity", () => {
	const template = { id: "newapp", name: "New App" };
	const single = inferPrimaryAppImageCandidate(
		template,
		`services:\n  newapp:\n    image: docker.io/acme/newapp:latest\n  db:\n    image: postgres:16\n`,
	);
	assert.equal(single.status, "ok");
	assert.equal(single.service, "newapp");
	assert.equal(single.parsed.repository, "docker.io/acme/newapp");

	const singleService = inferPrimaryAppImageCandidate(
		{ id: "other", name: "Other" },
		`services:\n  web:\n    image: ghcr.io/acme/other:1.0.0\n`,
	);
	assert.equal(singleService.status, "ok");
	assert.equal(singleService.service, "web");

	const ambiguous = inferPrimaryAppImageCandidate(
		{ id: "multi", name: "Multi" },
		`services:\n  frontend:\n    image: ghcr.io/acme/frontend:1.0.0\n  backend:\n    image: ghcr.io/acme/backend:1.0.0\n`,
	);
	assert.equal(ambiguous.status, "ambiguous");
	assert.equal(ambiguous.reason, "no-matching-service");

	const dynamic = inferPrimaryAppImageCandidate(
		{ id: "dyn", name: "Dyn" },
		`services:\n  dyn:\n    image: ghcr.io/acme/dyn:\${TAG}\n`,
	);
	assert.equal(dynamic.status, "ambiguous");
	assert.equal(dynamic.reason, "dynamic-image");
});

test("registry client handles bearer auth, retries and digest resolution", async () => {
	const calls = [];
	const sleeps = [];
	const fetchImpl = async (url, init = {}) => {
		const target = String(url);
		calls.push({ url: target, auth: init.headers?.Authorization ?? null });
		if (target === "https://ghcr.io/v2/acme/demoapp/tags/list?n=1000") {
			if (init.headers?.Authorization !== "Bearer tok-123") {
				return new Response("unauthorized", {
					status: 401,
					headers: {
						"www-authenticate":
							'Bearer realm="https://auth.test/token",service="ghcr.io",scope="repository:acme/demoapp:pull"',
					},
				});
			}
			const tagCalls = calls.filter((call) =>
				call.url.includes("/tags/list"),
			).length;
			if (tagCalls === 2) return new Response("retry", { status: 503 });
			return jsonResponse({
				tags: ["1.2.3", "1.2.4", "1.2.5-rc.1", "latest", "1.2.5-alpine"],
			});
		}
		if (target.startsWith("https://auth.test/token")) {
			assert.match(target, /service=ghcr\.io/);
			assert.match(target, /scope=repository%3Aacme%2Fdemoapp%3Apull/);
			return jsonResponse({ token: "tok-123" });
		}
		if (
			target ===
			"https://ghcr.io/v2/acme/demoapp/manifests/1.2.4"
		) {
			if (init.headers?.Authorization !== "Bearer tok-123") {
				return new Response("unauthorized", { status: 401 });
			}
			return new Response("{}", {
				status: 200,
				headers: { "docker-content-digest": DIGEST_C },
			});
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const client = createRegistryClient({
		fetchImpl,
		retries: 1,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	const result = await client.resolveLatestStable(
		"ghcr.io/acme/demoapp",
		"1.2.3",
	);
	assert.equal(result.tag, "1.2.4");
	assert.equal(result.digest, DIGEST_C);
	assert.ok(sleeps.length >= 1);
	assert.ok(calls.some((call) => call.auth === "Bearer tok-123"));
	assert.ok(
		calls.some(
			(call) =>
				call.url ===
				"https://ghcr.io/v2/acme/demoapp/manifests/1.2.4",
		),
	);

	const body = "manifest-body";
	const fallbackFetch = async (url) => {
		const target = String(url);
		if (target.includes("/tags/list")) {
			return jsonResponse({ tags: ["1.0.0", "1.0.1"] });
		}
		if (target.includes("/manifests/1.0.1")) {
			return new Response(body, { status: 200 });
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const fallbackClient = createRegistryClient({
		fetchImpl: fallbackFetch,
		sleep: async () => {},
	});
	const fallback = await fallbackClient.resolveLatestStable(
		"registry-1.docker.io",
		"1.0.0",
	);
	const expected = `sha256:${createHash("sha256").update(body).digest("hex")}`;
	assert.equal(fallback.digest, expected);
});

test("registry client resolves equal-digest alias tags and rejects conflicting ones", async () => {
	const fetchImpl = async (url, init = {}) => {
		const target = String(url);
		const tagsByRepo = {
			aliased: ["v1.2.3", "1.2.3", "v1.2.4", "1.2.4", "latest"],
			zeropad: ["9.16.0", "9.17", "9.17.0"],
			conflict: ["v1.2.3", "1.2.3", "v1.2.4", "1.2.4"],
		};
		const listMatch = /\/v2\/acme\/([^/]+)\/tags\/list/.exec(target);
		if (listMatch) {
			return jsonResponse({ tags: tagsByRepo[listMatch[1]] ?? [] });
		}
		const manifestMatch = /\/v2\/acme\/([^/]+)\/manifests\/(.+)$/.exec(
			target,
		);
		if (manifestMatch) {
			const repo = manifestMatch[1];
			const tag = decodeURIComponent(manifestMatch[2]);
			const digest =
				repo === "conflict" && tag === "1.2.4" ? DIGEST_B : DIGEST_C;
			return new Response("{}", {
				status: 200,
				headers: { "docker-content-digest": digest },
			});
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const client = createRegistryClient({
		fetchImpl,
		retries: 0,
		sleep: async () => {},
	});

	const styled = await client.resolveLatestStable(
		"ghcr.io/acme/aliased",
		"1.2.3",
	);
	assert.equal(styled.tag, "1.2.4");
	assert.equal(styled.digest, DIGEST_C);

	const zeroPadded = await client.resolveLatestStable(
		"ghcr.io/acme/zeropad",
		"9.16.0",
	);
	assert.equal(zeroPadded.tag, "9.17.0");
	assert.equal(zeroPadded.digest, DIGEST_C);

	await assert.rejects(
		() => client.resolveLatestStable("ghcr.io/acme/conflict", "1.2.3"),
		(error) => error.code === "ambiguous-tags",
	);
});

test("GitHub client parses URLs and reports archived state without leaking tokens", async () => {
	assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/demo.git"), {
		owner: "acme",
		repo: "demo",
		fullName: "acme/demo",
	});
	assert.equal(parseGitHubRepoUrl("https://gitlab.com/acme/demo"), null);
	assert.equal(parseGitHubRepoUrl("https://github.com/acme"), null);
	assert.equal(parseGitHubRepoUrl("not a url"), null);
	assert.deepEqual(parseGitHubRepoUrl("git@github.com:acme/demo.git"), {
		owner: "acme",
		repo: "demo",
		fullName: "acme/demo",
	});

	const seen = [];
	const client = createGitHubClient({
		token: "super-secret-token",
		sleep: async () => {},
		retries: 0,
		fetchImpl: async (url, init = {}) => {
			seen.push({ url: String(url), headers: init.headers });
			if (String(url).endsWith("/repos/acme/missing")) {
				return new Response("not found", { status: 404 });
			}
			return jsonResponse({ archived: true });
		},
	});
	const result = await client.checkArchived("https://github.com/acme/demo");
	assert.equal(result.archived, true);
	assert.equal(seen[0].url, "https://api.github.com/repos/acme/demo");
	assert.equal(
		seen[0].headers.Authorization,
		"Bearer super-secret-token",
	);
	await assert.rejects(
		() => client.checkArchived("https://github.com/acme/missing"),
		(error) =>
			error.code === "github-request-failed" &&
			!error.message.includes("super-secret-token"),
	);
});

test("update-all updates pinned image, history, version and GitHub status", async () => {
	const olderVersions = Array.from({ length: 19 }, (_, index) => ({
		tag: `0.0.${19 - index}`,
		digest: digest(String((index % 9) + 1)),
	}));
	const template = baseMeta("demoapp", {
		version: "1.2.3",
		appImage: {
			service: "demoapp",
			repository: "ghcr.io/acme/demoapp",
			tag: "1.2.3",
			digest: DIGEST_A,
		},
		versions: [
			{ tag: "1.2.3", digest: DIGEST_A },
			...olderVersions,
		],
	});
	const compose = `services:
  demoapp:
    image: ghcr.io/acme/demoapp:1.2.3@${DIGEST_A}
    ports:
      - "3000"
  postgres:
    image: postgres:16-alpine
`;
	const root = await writeFixture(template ? [template] : [], {
		demoapp: { "docker-compose.yml": compose },
	});
	try {
		const fetchImpl = async (url, init = {}) => {
			const target = String(url);
			if (target.includes("/tags/list")) {
				return jsonResponse({
					tags: ["1.2.3", "1.2.4", "1.2.4-rc.1", "latest", "1.2.4-alpine"],
				});
			}
			if (target.includes("/manifests/1.2.4")) {
				return new Response("{}", {
					status: 200,
					headers: { "docker-content-digest": DIGEST_C },
				});
			}
			if (target === "https://api.github.com/repos/acme/demoapp") {
				assert.equal(
					init.headers?.Authorization,
					"Bearer secret-token",
				);
				return jsonResponse({ archived: true });
			}
			throw new Error(`unexpected fetch ${target}`);
		};
		const report = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			fetchImpl,
			githubToken: "secret-token",
			now: "2026-12-24T12:00:00.000Z",
			concurrency: 2,
		});
		assert.equal(report.totals.updated, 1);
		assert.equal(report.totals.errors, 0);
		assert.equal(report.totals.warnings, 0);
		assert.ok(!renderReport(report).includes("secret-token"));
		const meta = JSON.parse(
			await readFile(path.join(root, "meta.json"), "utf8"),
		);
		const updated = meta[0];
		assert.deepEqual(updated.appImage, {
			service: "demoapp",
			repository: "ghcr.io/acme/demoapp",
			tag: "1.2.4",
			digest: DIGEST_C,
		});
		assert.equal(updated.version, "1.2.4");
		assert.equal(updated.versions.length, 20);
		assert.deepEqual(updated.versions[0], {
			tag: "1.2.4",
			digest: DIGEST_C,
		});
		assert.deepEqual(updated.versions[1], {
			tag: "1.2.3",
			digest: DIGEST_A,
		});
		assert.equal(new Set(updated.versions.map((entry) => entry.tag)).size, 20);
		assert.equal(updated.status, "archived");
		assert.equal(updated.githubArchived, true);
		assert.equal(updated.statusCheckedAt, "2026-12-24T12:00:00.000Z");
		const newCompose = await readFile(
			path.join(root, "blueprints/demoapp/docker-compose.yml"),
			"utf8",
		);
		assert.deepEqual(extractComposeServiceImages(newCompose), {
			demoapp: formatPinnedImage("ghcr.io/acme/demoapp", "1.2.4", DIGEST_C),
			postgres: "postgres:16-alpine",
		});
		const metaAfterFirst = await readFile(path.join(root, "meta.json"), "utf8");

		const second = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			fetchImpl,
			githubToken: "secret-token",
			now: "2026-12-25T12:00:00.000Z",
			concurrency: 2,
		});
		assert.equal(second.totals.updated, 0);
		assert.equal(second.totals.unchanged, 1);
		assert.equal(second.totals.errors, 0);
		assert.equal(second.totals.warnings, 0);
		assert.equal(second.applied.changedCount, 0);
		assert.equal(
			await readFile(path.join(root, "meta.json"), "utf8"),
			metaAfterFirst,
		);
		assert.equal(
			await readFile(
				path.join(root, "blueprints/demoapp/docker-compose.yml"),
				"utf8",
			),
			newCompose,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("manual statusOverride wins over GitHub archived state", async () => {
	const template = baseMeta("overrideapp", {
		version: "1.0.0",
		appImage: {
			service: "overrideapp",
			repository: "ghcr.io/acme/overrideapp",
			tag: "1.0.0",
			digest: DIGEST_A,
		},
		versions: [{ tag: "1.0.0", digest: DIGEST_A }],
		status: "active",
		statusOverride: "active",
		githubArchived: false,
	});
	const compose = `services:\n  overrideapp:\n    image: ghcr.io/acme/overrideapp:1.0.0@${DIGEST_A}\n`;
	const root = await writeFixture([template], {
		overrideapp: { "docker-compose.yml": compose },
	});
	try {
		const fetchImpl = async (url) => {
			const target = String(url);
			if (target.includes("/tags/list")) {
				return jsonResponse({ tags: ["1.0.0"] });
			}
			if (target.includes("/manifests/1.0.0")) {
				return new Response("{}", {
					status: 200,
					headers: { "docker-content-digest": DIGEST_A },
				});
			}
			if (target === "https://api.github.com/repos/acme/overrideapp") {
				return jsonResponse({ archived: true });
			}
			throw new Error(`unexpected fetch ${target}`);
		};
		const report = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			fetchImpl,
			now: "2026-12-24T12:00:00.000Z",
		});
		assert.equal(report.totals.errors, 0);
		const meta = JSON.parse(
			await readFile(path.join(root, "meta.json"), "utf8"),
		);
		assert.equal(meta[0].githubArchived, true);
		assert.equal(meta[0].statusOverride, "active");
		assert.equal(meta[0].status, "active");
		assert.equal(meta[0].statusCheckedAt, "2026-12-24T12:00:00.000Z");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("backfill-app-image pins unambiguous templates and skips ambiguous ones", async () => {
	const meta = [
		baseMeta("newapp", { version: "latest" }),
		baseMeta("multi", { version: "latest" }),
	];
	const blueprints = {
		newapp: {
			"docker-compose.yml": `services:
  newapp:
    image: docker.io/acme/newapp:latest
  database:
    image: postgres:16
`,
		},
		multi: {
			"docker-compose.yml": `services:
  frontend:
    image: ghcr.io/acme/frontend:1.0.0
  backend:
    image: ghcr.io/acme/backend:1.0.0
`,
		},
	};
	const root = await writeFixture(meta, blueprints);
	try {
		const fetchImpl = async (url) => {
			const target = String(url);
			if (target === "https://registry-1.docker.io/v2/acme/newapp/tags/list?n=1000") {
				return jsonResponse({ tags: ["1.0.0", "1.0.1", "latest"] });
			}
			if (target === "https://registry-1.docker.io/v2/acme/newapp/manifests/1.0.1") {
				return new Response("{}", {
					status: 200,
					headers: { "docker-content-digest": DIGEST_C },
				});
			}
			if (target === "https://api.github.com/repos/acme/newapp") {
				return jsonResponse({ archived: false });
			}
			throw new Error(`unexpected fetch ${target}`);
		};
		const report = await runTemplateUpdate({
			mode: "backfill-app-image",
			repoRoot: root,
			fetchImpl,
			now: "2026-12-24T12:00:00.000Z",
		});
		assert.equal(report.totals.updated, 1);
		assert.equal(report.totals.skipped, 1);
		assert.equal(report.totals.errors, 0);
		const skipped = report.results.find((result) => result.id === "multi");
		assert.equal(skipped.action, "skipped");
		assert.equal(skipped.skippedReason, "ambiguous:no-matching-service");
		assert.deepEqual(skipped.candidates, ["frontend", "backend"]);
		const updatedMeta = JSON.parse(
			await readFile(path.join(root, "meta.json"), "utf8"),
		);
		const newapp = updatedMeta.find((entry) => entry.id === "newapp");
		const multi = updatedMeta.find((entry) => entry.id === "multi");
		assert.deepEqual(newapp.appImage, {
			service: "newapp",
			repository: "docker.io/acme/newapp",
			tag: "1.0.1",
			digest: DIGEST_C,
		});
		assert.equal(newapp.version, "1.0.1");
		assert.deepEqual(newapp.versions, [{ tag: "1.0.1", digest: DIGEST_C }]);
		assert.equal(newapp.status, "active");
		assert.equal(newapp.githubArchived, false);
		assert.equal(newapp.statusCheckedAt, "2026-12-24T12:00:00.000Z");
		assert.equal(multi.appImage, undefined);
		assert.equal(multi.status, undefined);
		const newCompose = await readFile(
			path.join(root, "blueprints/newapp/docker-compose.yml"),
			"utf8",
		);
		assert.deepEqual(extractComposeServiceImages(newCompose), {
			newapp: formatPinnedImage("docker.io/acme/newapp", "1.0.1", DIGEST_C),
			database: "postgres:16",
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("backfill-app-image skips unparseable legacy tags without erroring", async () => {
	const meta = [baseMeta("weirdtag", { version: "1.2.3" })];
	const blueprints = {
		weirdtag: {
			"docker-compose.yml": `services:
  weirdtag:
    image: docker.io/acme/weirdtag:version-v1.2.3@${DIGEST_A}
`,
		},
	};
	const root = await writeFixture(meta, blueprints);
	try {
		const fetchImpl = async (url) => {
			const target = String(url);
			if (
				target ===
				"https://registry-1.docker.io/v2/acme/weirdtag/tags/list?n=1000"
			) {
				return jsonResponse({ tags: ["1.2.3", "latest"] });
			}
			throw new Error(`unexpected fetch ${target}`);
		};
		const report = await runTemplateUpdate({
			mode: "backfill-app-image",
			repoRoot: root,
			fetchImpl,
			now: "2026-12-24T12:00:00.000Z",
		});
		assert.equal(report.totals.errors, 0);
		assert.equal(report.totals.skipped, 1);
		const skipped = report.results.find((result) => result.id === "weirdtag");
		assert.equal(skipped.action, "skipped");
		assert.equal(
			skipped.skippedReason,
			"unresolvable:unparseable-current-tag",
		);
		assert.equal(skipped.warnings[0].code, "unparseable-current-tag");
		const updatedMeta = JSON.parse(
			await readFile(path.join(root, "meta.json"), "utf8"),
		);
		assert.equal(updatedMeta[0].appImage, undefined);
		assert.equal(updatedMeta[0].version, "1.2.3");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("set-status sets manual override and supports returning to auto", async () => {
	const template = baseMeta("statusapp", {
		version: "1.0.0",
		appImage: {
			service: "statusapp",
			repository: "ghcr.io/acme/statusapp",
			tag: "1.0.0",
			digest: DIGEST_A,
		},
		versions: [{ tag: "1.0.0", digest: DIGEST_A }],
		status: "active",
	});
	const root = await writeFixture([template], {
		statusapp: {
			"docker-compose.yml": `services:\n  statusapp:\n    image: ghcr.io/acme/statusapp:1.0.0@${DIGEST_A}\n`,
		},
	});
	try {
		const fetchImpl = async (url) => {
			if (String(url) === "https://api.github.com/repos/acme/statusapp") {
				return jsonResponse({ archived: true });
			}
			throw new Error(`unexpected fetch ${url}`);
		};
		const first = await runTemplateUpdate({
			mode: "set-status",
			templateId: "statusapp",
			statusOverride: "active",
			repoRoot: root,
			fetchImpl,
			now: "2026-12-24T12:00:00.000Z",
		});
		assert.equal(first.totals.errors, 0);
		let meta = JSON.parse(await readFile(path.join(root, "meta.json"), "utf8"));
		assert.equal(meta[0].statusOverride, "active");
		assert.equal(meta[0].status, "active");
		assert.equal(meta[0].githubArchived, true);
		assert.equal(meta[0].statusCheckedAt, "2026-12-24T12:00:00.000Z");

		const second = await runTemplateUpdate({
			mode: "set-status",
			templateId: "statusapp",
			statusOverride: "auto",
			repoRoot: root,
			fetchImpl,
			now: "2026-12-24T13:00:00.000Z",
		});
		assert.equal(second.totals.errors, 0);
		meta = JSON.parse(await readFile(path.join(root, "meta.json"), "utf8"));
		assert.equal(meta[0].statusOverride, "auto");
		assert.equal(meta[0].status, "archived");
		assert.equal(meta[0].statusCheckedAt, "2026-12-24T13:00:00.000Z");
		const metaAfterSecond = await readFile(path.join(root, "meta.json"), "utf8");

		const third = await runTemplateUpdate({
			mode: "set-status",
			templateId: "statusapp",
			statusOverride: "auto",
			repoRoot: root,
			fetchImpl,
			now: "2026-12-24T14:00:00.000Z",
		});
		assert.equal(third.totals.updated, 0);
		assert.equal(third.totals.unchanged, 1);
		assert.equal(third.totals.errors, 0);
		assert.equal(
			await readFile(path.join(root, "meta.json"), "utf8"),
			metaAfterSecond,
		);

		await assert.rejects(
			() =>
				runTemplateUpdate({
					mode: "set-status",
					templateId: "statusapp",
					statusOverride: "paused",
					repoRoot: root,
					fetchImpl,
				}),
			(error) => error.code === "invalid-status-override",
		);
		await assert.rejects(
			() =>
				runTemplateUpdate({
					mode: "set-status",
					templateId: "missing",
					statusOverride: "active",
					repoRoot: root,
					fetchImpl,
				}),
			(error) => error.code === "template-not-found",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("dry-run and batch commits do not write to main", async () => {
	const template = baseMeta("batchapp", {
		version: "1.0.0",
		appImage: {
			service: "batchapp",
			repository: "ghcr.io/acme/batchapp",
			tag: "1.0.0",
			digest: DIGEST_A,
		},
		versions: [{ tag: "1.0.0", digest: DIGEST_A }],
	});
	const compose = `services:\n  batchapp:\n    image: ghcr.io/acme/batchapp:1.0.0@${DIGEST_A}\n`;
	const root = await writeFixture([template], {
		batchapp: { "docker-compose.yml": compose },
	});
	const fetchImpl = async (url) => {
		const target = String(url);
		if (target.includes("/tags/list")) {
			return jsonResponse({ tags: ["1.0.0", "1.0.1"] });
		}
		if (target.includes("/manifests/1.0.1")) {
			return new Response("{}", {
				status: 200,
				headers: { "docker-content-digest": DIGEST_C },
			});
		}
		if (target === "https://api.github.com/repos/acme/batchapp") {
			return jsonResponse({ archived: false });
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	try {
		const before = await readFile(path.join(root, "meta.json"), "utf8");
		const dry = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			fetchImpl,
			dryRun: true,
			now: "2026-12-24T12:00:00.000Z",
		});
		assert.equal(dry.totals.updated, 1);
		assert.equal(dry.applied.changedCount, 1);
		assert.equal(await readFile(path.join(root, "meta.json"), "utf8"), before);

		const calls = [];
		const mockedGit = (args) => {
			calls.push(args);
			if (args[0] === "rev-parse") return "feat/template-update-test\n";
			if (args[0] === "status") return " M meta.json\n";
			return "";
		};
		const committed = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			fetchImpl,
			commitBatches: true,
			batchSize: 1,
			execGit: mockedGit,
			now: "2026-12-24T12:00:00.000Z",
		});
		assert.equal(committed.applied.commits, 1);
		assert.ok(calls.some((args) => args[0] === "add"));
		const commitCall = calls.find((args) => args[0] === "commit");
		assert.ok(commitCall);
		assert.match(commitCall[2], /update template catalog/);

		const mainRoot = await writeFixture([template], {
			batchapp: { "docker-compose.yml": compose },
		});
		try {
			const mainBefore = await readFile(
				path.join(mainRoot, "meta.json"),
				"utf8",
			);
			await assert.rejects(
				() =>
					runTemplateUpdate({
						mode: "update-all",
						repoRoot: mainRoot,
						fetchImpl,
						commitBatches: true,
						execGit: (args) =>
							args[0] === "rev-parse" ? "main\n" : "",
						now: "2026-12-24T12:00:00.000Z",
					}),
				(error) => error.code === "refuse-main-commit",
			);
			assert.equal(
				await readFile(path.join(mainRoot, "meta.json"), "utf8"),
				mainBefore,
			);
		} finally {
			await rm(mainRoot, { recursive: true, force: true });
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Docker Hub registry client paginates, sends Basic auth only to token endpoint and caches tags/digests", async () => {
	const digestValue = DIGEST_C;
	let tokenRequests = 0;
	let tagsRequests = 0;
	let manifestRequests = 0;
	const expectedBasic = `Basic ${Buffer.from("hubuser:hubpass").toString("base64")}`;
	const fetchImpl = async (url, init = {}) => {
		const target = String(url);
		if (target.startsWith("https://auth.docker.io/token")) {
			tokenRequests += 1;
			assert.equal(init.headers?.Authorization, expectedBasic);
			assert.match(target, /service=registry\.docker\.io/);
			assert.match(target, /scope=repository%3Alibrary%2Fredis%3Apull/);
			return jsonResponse({ token: "hub-token" });
		}
		if (target.startsWith("https://registry-1.docker.io/v2/library/redis/tags/list")) {
			tagsRequests += 1;
			if (init.headers?.Authorization !== "Bearer hub-token") {
				return new Response("unauthorized", {
					status: 401,
					headers: {
						"www-authenticate":
							'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/redis:pull"',
					},
				});
			}
			if (target === "https://registry-1.docker.io/v2/library/redis/tags/list?n=1000") {
				return jsonResponse(
					{ tags: ["7.2.0", "7.2.1"] },
					200,
					{
						link: '<https://registry-1.docker.io/v2/library/redis/tags/list?n=1000&last=7.2.1>; rel="next"',
					},
				);
			}
			assert.match(target, /last=7\.2\.1/);
			return jsonResponse({ tags: ["7.4.0", "8.0.0", "latest"] });
		}
		if (target.includes("/manifests/")) {
			manifestRequests += 1;
			assert.equal(init.headers?.Authorization, "Bearer hub-token");
			return new Response("{}", {
				status: 200,
				headers: { "docker-content-digest": digestValue },
			});
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const client = createRegistryClient({
		fetchImpl,
		dockerHubUsername: "hubuser",
		dockerHubToken: "hubpass",
		retries: 0,
		sleep: async () => {},
	});
	const first = await client.resolveLatestStable("redis", "7.2.0");
	assert.equal(first.tag, "7.4.0");
	assert.equal(first.digest, digestValue);
	const second = await client.resolveLatestStable("redis", "7.2.1");
	assert.equal(second.tag, "7.4.0");
	assert.equal(tokenRequests, 1);
	assert.equal(tagsRequests, 3); // 401 challenge + two pages, then cached
	assert.equal(manifestRequests, 1); // cached digest by repo@tag
});

test("Docker Hub manifest rate limit falls back to public Docker Hub API digest", async () => {
	const digestValue = DIGEST_C;
	const urls = [];
	const client = createRegistryClient({
		fetchImpl: async (url) => {
			const target = String(url);
			urls.push(target);
			if (target.startsWith("https://auth.docker.io/token")) {
				return jsonResponse({ token: "hub-token" });
			}
			if (
				target.startsWith(
					"https://registry-1.docker.io/v2/library/redis/tags/list",
				)
			) {
				return jsonResponse({ tags: ["8.0.0", "latest"] });
			}
			if (target.includes("/manifests/8.0.0")) {
				return new Response("rate limited", {
					status: 429,
					headers: { "retry-after": "0" },
				});
			}
			if (
				target ===
				"https://hub.docker.com/v2/repositories/library/redis/tags/8.0.0"
			) {
				return jsonResponse({ digest: digestValue });
			}
			throw new Error(`unexpected fetch ${target}`);
		},
		retries: 0,
	});
	const result = await client.resolveLatestStable("redis", "8.0.0");
	assert.equal(result.tag, "8.0.0");
	assert.equal(result.digest, digestValue);
	assert.ok(
		urls.includes(
			"https://hub.docker.com/v2/repositories/library/redis/tags/8.0.0",
		),
	);
});

test("Docker Hub API digest fallback handles legacy single-image and multi-platform tags", async () => {
	const fetchFor = (hubBody) => async (url) => {
		const target = String(url);
		if (target.startsWith("https://auth.docker.io/token")) {
			return jsonResponse({ token: "hub-token" });
		}
		if (target.includes("/tags/list")) {
			return jsonResponse({ tags: ["1.0.0"] });
		}
		if (target.includes("registry-1.docker.io") && target.includes("/manifests/1.0.0")) {
			return new Response("rate", { status: 429, headers: { "retry-after": "0" } });
		}
		if (target.startsWith("https://hub.docker.com/v2/repositories/")) {
			return jsonResponse(hubBody);
		}
		if (target.startsWith("https://mirror.gcr.io/v2/")) {
			return new Response(null, {
				status: 200,
				headers: { "docker-content-digest": DIGEST_B },
			});
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const single = createRegistryClient({
		fetchImpl: fetchFor({
			digest: null,
			images: [{ digest: DIGEST_A, architecture: "amd64" }],
		}),
		retries: 0,
	});
	assert.equal(
		(await single.resolveLatestStable("acme/single", "1.0.0")).digest,
		DIGEST_A,
	);
	const multi = createRegistryClient({
		fetchImpl: fetchFor({
			digest: null,
			images: [
				{ digest: DIGEST_A, architecture: "amd64" },
				{ digest: DIGEST_B, architecture: "arm64" },
			],
		}),
		retries: 0,
	});
	assert.equal(
		(await multi.resolveLatestStable("acme/multi", "1.0.0")).digest,
		DIGEST_B,
	);
});

test("registry rate-limit exhaustion fails loudly with registry-rate-limited", async () => {
	let requests = 0;
	const sleeps = [];
	const client = createRegistryClient({
		fetchImpl: async () => {
			requests += 1;
			return new Response("rate limited", {
				status: 429,
				headers: { "retry-after": "0" },
			});
		},
		retries: 1,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	await assert.rejects(
		() => client.resolveLatestStable("ghcr.io/acme/limited", "1.2.3"),
		(error) =>
			error.code === "registry-rate-limited" &&
			/rate limit exhausted/i.test(error.message),
	);
	assert.equal(requests, 2);
	assert.ok(sleeps.length >= 1);
});

test("GitHub client retries 403 secondary rate limits and reports exhaustion", async () => {
	let calls = 0;
	const sleeps = [];
	const client = createGitHubClient({
		fetchImpl: async () => {
			calls += 1;
			if (calls === 1) {
				return new Response("secondary rate limit", {
					status: 403,
					headers: { "retry-after": "0" },
				});
			}
			return jsonResponse({ archived: false });
		},
		retries: 1,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	const result = await client.checkArchived("https://github.com/acme/demo");
	assert.equal(result.archived, false);
	assert.equal(calls, 2);
	assert.ok(sleeps.length >= 1);

	const exhausted = createGitHubClient({
		fetchImpl: async () =>
			new Response("secondary rate limit", {
				status: 403,
				headers: { "retry-after": "0" },
			}),
		retries: 1,
		sleep: async () => {},
	});
	await assert.rejects(
		() => exhausted.checkArchived("https://github.com/acme/demo"),
		(error) =>
			error.code === "github-rate-limited" &&
			/rate limit exhausted/i.test(error.message),
	);
});

test("broad GitHub status check failures become a global error", async () => {
	const meta = [baseMeta("failone"), baseMeta("failtwo")];
	const root = await writeFixture(meta, {});
	try {
		const report = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			retries: 0,
			now: "2026-12-24T12:00:00.000Z",
			fetchImpl: async () => new Response("not found", { status: 404 }),
		});
		assert.deepEqual(report.statusChecks, {
			attempted: 2,
			succeeded: 0,
			failed: 2,
		});
		assert.equal(report.globalErrors.length, 1);
		assert.equal(report.globalErrors[0].code, "github-status-checks-failed");
		assert.equal(report.totals.errors, 1);
		assert.equal(report.totals.updated, 0);
		assert.match(renderReport(report), /### Errors \(1\)/);
		assert.match(renderReport(report), /github-status-checks-failed/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("GitHub rate-limit failure becomes a global error", async () => {
	const root = await writeFixture([baseMeta("limited")], {});
	try {
		const report = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			retries: 0,
			now: "2026-12-24T12:00:00.000Z",
			fetchImpl: async () =>
				new Response("rate limited", {
					status: 403,
					headers: { "retry-after": "0" },
				}),
		});
		assert.equal(report.statusChecks.failed, 1);
		assert.equal(report.globalErrors.length, 1);
		assert.equal(report.globalErrors[0].code, "github-status-check-rate-limited");
		assert.equal(report.totals.errors, 1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("manual status without statusOverride is preserved as explicit override", async () => {
	const template = baseMeta("manualstatus", {
		status: "deprecated",
	});
	const root = await writeFixture([template], {});
	try {
		const report = await runTemplateUpdate({
			mode: "update-all",
			repoRoot: root,
			now: "2026-12-24T12:00:00.000Z",
			fetchImpl: async (url) => {
				if (String(url) === "https://api.github.com/repos/acme/manualstatus") {
					return jsonResponse({ archived: false });
				}
				throw new Error(`unexpected fetch ${url}`);
			},
		});
		assert.equal(report.totals.errors, 0);
		const meta = JSON.parse(
			await readFile(path.join(root, "meta.json"), "utf8"),
		);
		assert.equal(meta[0].status, "deprecated");
		assert.equal(meta[0].statusOverride, "deprecated");
		assert.equal(meta[0].githubArchived, false);
		assert.equal(meta[0].statusCheckedAt, "2026-12-24T12:00:00.000Z");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("scanner rejects duplicate IDs and unsafe template paths", async () => {
	const duplicateRoot = await mkdtemp(
		path.join(os.tmpdir(), "hawiyat-template-dupe-"),
	);
	try {
		await writeFile(
			path.join(duplicateRoot, "meta.json"),
			JSON.stringify([baseMeta("same"), baseMeta("same")]),
		);
		await assert.rejects(
			() =>
				runTemplateUpdate({
					mode: "update-all",
					repoRoot: duplicateRoot,
					dryRun: true,
				}),
			(error) => error.code === "duplicate-template-id",
		);
	} finally {
		await rm(duplicateRoot, { recursive: true, force: true });
	}

	const unsafeRoot = await mkdtemp(
		path.join(os.tmpdir(), "hawiyat-template-unsafe-"),
	);
	try {
		await writeFile(
			path.join(unsafeRoot, "meta.json"),
			JSON.stringify([{ ...baseMeta("escape"), id: "../escape" }]),
		);
		await assert.rejects(
			() =>
				runTemplateUpdate({
					mode: "update-all",
					repoRoot: unsafeRoot,
					dryRun: true,
				}),
			(error) => error.code === "invalid-template-id",
		);
	} finally {
		await rm(unsafeRoot, { recursive: true, force: true });
	}

	assert.equal(
		resolveBlueprintFile("/tmp/root/blueprints", "demo", "docker-compose.yml"),
		"/tmp/root/blueprints/demo/docker-compose.yml",
	);
	assert.throws(
		() => resolveBlueprintFile("/tmp/root/blueprints", "../escape", "docker-compose.yml"),
		(error) => error.code === "invalid-template-id",
	);
	assert.throws(
		() => resolveBlueprintFile("/tmp/root/blueprints", "demo", "../escape"),
		(error) => error.code === "invalid-blueprint-filename",
	);
});

test("compose rewrite handles quotes, anchors/aliases and rejects unsafe forms", () => {
	const oldRef = formatPinnedImage("ghcr.io/acme/demo", "1.2.3", DIGEST_A);
	const newRef = formatPinnedImage("ghcr.io/acme/demo", "1.2.4", DIGEST_C);

	const singleQuoted = `services:\n  demo:\n    image: '${oldRef}' # keep single\n`;
	const singleRewritten = rewriteComposeServiceImage(
		singleQuoted,
		"demo",
		newRef,
	);
	assert.equal(
		singleRewritten,
		`services:\n  demo:\n    image: '${newRef}' # keep single\n`,
	);

	const aliasCompose = `x-app-image: &app_image ${oldRef}\nservices:\n  demo:\n    image: *app_image\n  other:\n    image: *app_image\n`;
	const aliasRewritten = rewriteComposeServiceImage(
		aliasCompose,
		"demo",
		newRef,
	);
	assert.deepEqual(extractComposeServiceImages(aliasRewritten), {
		demo: newRef,
		other: oldRef,
	});
	assert.equal(aliasRewritten.includes(`x-app-image: &app_image ${oldRef}`), true);

	const sharedAnchor = `services:\n  demo:\n    image: &img ${oldRef}\n  other:\n    image: *img\n`;
	assert.throws(
		() => rewriteComposeServiceImage(sharedAnchor, "demo", newRef),
		(error) => error.code === "compose-image-anchor-shared",
	);

	const anchoredOnly = `services:\n  demo:\n    image: &img ${oldRef}\n`;
	const anchoredRewritten = rewriteComposeServiceImage(
		anchoredOnly,
		"demo",
		newRef,
	);
	assert.deepEqual(extractComposeServiceImages(anchoredRewritten), {
		demo: newRef,
	});

	const blockScalar = `services:\n  demo:\n    image: >-\n      ${oldRef}\n`;
	assert.throws(
		() => rewriteComposeServiceImage(blockScalar, "demo", newRef),
		(error) => error.code === "compose-image-unsupported-scalar",
	);
});

test("generic registry credentials require REGISTRY_HOST and only go to allowlisted HTTPS host", async () => {
	assert.throws(
		() =>
			createRegistryClient({
				registryUsername: "user",
				registryToken: "pass",
			}),
		(error) => error.code === "registry-host-required",
	);

	const expectedBasic = `Basic ${Buffer.from("user:pass").toString("base64")}`;
	const tokenRequests = [];
	const fetchImpl = async (url, init = {}) => {
		const target = String(url);
		if (target.startsWith("https://registry.example.com/v2/team/app/tags/list")) {
			if (init.headers?.Authorization !== "Bearer app-token") {
				return new Response("unauthorized", {
					status: 401,
					headers: {
						"www-authenticate":
							'Bearer realm="https://registry.example.com/token",service="registry.example.com",scope="repository:team/app:pull"',
					},
				});
			}
			return jsonResponse({ tags: ["1.0.0"] });
		}
		if (target.startsWith("https://registry.example.com/token")) {
			tokenRequests.push(init.headers?.Authorization ?? null);
			assert.equal(init.headers?.Authorization, expectedBasic);
			return jsonResponse({ token: "app-token" });
		}
		if (target.includes("/manifests/1.0.0")) {
			assert.equal(init.headers?.Authorization, "Bearer app-token");
			return new Response("{}", {
				status: 200,
				headers: { "docker-content-digest": DIGEST_C },
			});
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const allowed = createRegistryClient({
		fetchImpl,
		registryHost: "registry.example.com",
		registryUsername: "user",
		registryToken: "pass",
		retries: 0,
		sleep: async () => {},
	});
	const resolved = await allowed.resolveLatestStable(
		"registry.example.com/team/app",
		"1.0.0",
	);
	assert.equal(resolved.digest, DIGEST_C);
	assert.deepEqual(tokenRequests, [expectedBasic]);

	// HTTP token realm is refused before any credential-bearing request.
	let insecureFetchCalled = false;
	const insecure = createRegistryClient({
		registryHost: "registry.example.com",
		registryUsername: "user",
		registryToken: "pass",
		retries: 0,
		sleep: async () => {},
		fetchImpl: async (url) => {
			const target = String(url);
			if (target.includes("/tags/list")) {
				return new Response("unauthorized", {
					status: 401,
					headers: {
						"www-authenticate":
							'Bearer realm="http://registry.example.com/token",service="registry.example.com"',
					},
				});
			}
			insecureFetchCalled = true;
			throw new Error(`unexpected fetch ${target}`);
		},
	});
	await assert.rejects(
		() => insecure.resolveLatestStable("registry.example.com/team/app", "1.0.0"),
		(error) => error.code === "registry-token-realm-insecure",
	);
	assert.equal(insecureFetchCalled, false);
});

test("generic registry credentials are never sent to GHCR, Docker Hub or other hosts", async () => {
	const tokenAuthHeaders = [];
	const fetchImpl = async (url, init = {}) => {
		const target = String(url);
		if (
			target.startsWith("https://ghcr.io/token") ||
			target.startsWith("https://auth.docker.io/token") ||
			target.startsWith("https://other.example.com/token")
		) {
			tokenAuthHeaders.push({
				url: target,
				auth: init.headers?.Authorization ?? null,
			});
			return jsonResponse({ token: "anon-token" });
		}
		if (target.includes("/tags/list")) {
			if (init.headers?.Authorization !== "Bearer anon-token") {
				let realm = "https://other.example.com/token";
				if (target.startsWith("https://ghcr.io/")) {
					realm = "https://ghcr.io/token";
				} else if (target.startsWith("https://registry-1.docker.io/")) {
					realm = "https://auth.docker.io/token";
				}
				return new Response("unauthorized", {
					status: 401,
					headers: {
						"www-authenticate": `Bearer realm="${realm}",service="test"`,
					},
				});
			}
			return jsonResponse({ tags: ["1.0.0"] });
		}
		if (target.includes("/manifests/1.0.0")) {
			if (init.headers?.Authorization !== "Bearer anon-token") {
				return new Response("unauthorized", { status: 401 });
			}
			return new Response("{}", {
				status: 200,
				headers: { "docker-content-digest": DIGEST_C },
			});
		}
		throw new Error(`unexpected fetch ${target}`);
	};
	const client = createRegistryClient({
		fetchImpl,
		// Even when GHCR/Docker Hub are explicitly allowlisted, generic creds
		// are denied for them; other.example.com is not allowlisted.
		registryHost: "ghcr.io,registry-1.docker.io,auth.docker.io",
		registryUsername: "user",
		registryToken: "pass",
		retries: 0,
		sleep: async () => {},
	});
	await client.resolveLatestStable("ghcr.io/acme/demo", "1.0.0");
	await client.resolveLatestStable("redis", "1.0.0");
	await client.resolveLatestStable("other.example.com/foo/bar", "1.0.0");
	assert.equal(tokenAuthHeaders.length, 3);
	for (const request of tokenAuthHeaders) {
		assert.equal(
			request.auth,
			null,
			`generic credentials leaked to ${request.url}`,
		);
	}
});

const cliFixtureReport = (errors = 0) => ({
	mode: "update-all",
	templateId: null,
	statusOverride: null,
	generatedAt: "2026-12-24T12:00:00.000Z",
	dryRun: false,
	applied: { appliedBatches: 0, commits: 0, changedCount: 0 },
	statusChecks: { attempted: 0, succeeded: 0, failed: 0 },
	globalErrors:
		errors > 0
			? [{ code: "test-error", message: "boom" }]
			: [],
	totals: {
		scanned: 0,
		updated: 0,
		unchanged: 0,
		skipped: 0,
		errors,
		warnings: 0,
	},
	results: [],
});

test("CLI parsing supports boolean false values and rejects invalid numbers", async () => {
	assert.equal(parseArgs(["--dry-run=false"]).dryRun, false);
	assert.equal(parseArgs(["--dry-run=true"]).dryRun, true);
	assert.equal(parseArgs(["--dry-run"]).dryRun, true);
	assert.equal(parseArgs(["--commit-batches=false"]).commitBatches, false);
	assert.equal(parseArgs(["--allow-errors=no"]).allowErrors, false);
	assert.throws(
		() => parseArgs(["--dry-run=maybe"]),
		(error) => error.code === "invalid-argument",
	);

	let seenOptions = null;
	const stdout = {
		text: "",
		write(chunk) {
			this.text += chunk;
		},
	};
	const reportDir = await mkdtemp(
		path.join(os.tmpdir(), "hawiyat-template-cli-"),
	);
	try {
		const reportFile = path.join(reportDir, "report.md");
		const okCode = await cliMain(
			[
				"--mode",
				"update-all",
				"--dry-run=false",
				"--commit-batches=false",
				"--timeout-ms",
				"2500",
				"--retries",
				"0",
				"--concurrency",
				"2",
				"--report-file",
				reportFile,
			],
			{ REGISTRY_HOST: "registry.example.com" },
			{
				runTemplateUpdate: async (options) => {
					seenOptions = options;
					return cliFixtureReport(0);
				},
				stdout,
			},
		);
		assert.equal(okCode, 0);
		assert.equal(seenOptions.dryRun, false);
		assert.equal(seenOptions.commitBatches, false);
		assert.equal(seenOptions.timeoutMs, 2500);
		assert.equal(seenOptions.retries, 0);
		assert.equal(seenOptions.concurrency, 2);
		assert.equal(seenOptions.registryHost, "registry.example.com");
		assert.match(stdout.text, /## Template update report/);
		assert.equal(
			await readFile(reportFile, "utf8"),
			stdout.text,
		);

		const failStdout = { text: "", write(chunk) { this.text += chunk; } };
		const failCode = await cliMain(
			[],
			{},
			{
				runTemplateUpdate: async () => cliFixtureReport(1),
				stdout: failStdout,
			},
		);
		assert.equal(failCode, 1);
		const allowCode = await cliMain(
			["--allow-errors"],
			{},
			{
				runTemplateUpdate: async () => cliFixtureReport(1),
				stdout: failStdout,
			},
		);
		assert.equal(allowCode, 0);
		const allowEnvCode = await cliMain(
			[],
			{ ALLOW_ERRORS: "true" },
			{
				runTemplateUpdate: async () => cliFixtureReport(1),
				stdout: failStdout,
			},
		);
		assert.equal(allowEnvCode, 0);

		for (const args of [
			["--timeout-ms", "-1"],
			["--timeout-ms", "0"],
			["--concurrency", "0"],
			["--retries", "-1"],
			["--batch-size", "0"],
		]) {
			await assert.rejects(
				() =>
					cliMain(args, {}, {
						runTemplateUpdate: async () => cliFixtureReport(0),
						stdout: failStdout,
					}),
				(error) => error.code === "invalid-argument",
			);
		}
	} finally {
		await rm(reportDir, { recursive: true, force: true });
	}
});
