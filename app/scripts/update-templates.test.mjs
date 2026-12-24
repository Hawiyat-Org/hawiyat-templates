import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	buildVersionHistory,
	createGitHubClient,
	createRegistryClient,
	extractComposeServiceImages,
	formatPinnedImage,
	inferPrimaryAppImageCandidate,
	parseGitHubRepoUrl,
	parseVersionTag,
	renderReport,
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

	assert.throws(
		() => selectLatestStableTag(["v2.0.0", "2.0.0"], "1.0.0"),
		(error) => error.code === "ambiguous-tags",
	);
	assert.throws(
		() => selectLatestStableTag(["1.0.0"], "php8.2-apache"),
		(error) => error.code === "unparseable-current-tag",
	);
	assert.throws(
		() => selectLatestStableTag(["1.9.9"], "2.0.0"),
		(error) => error.code === "registry-behind-current",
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
