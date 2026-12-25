import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

import { checkDist } from "./check-dist.mjs";
import { validateCatalog } from "./validate.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

const extendedEntry = () => ({
	id: "demo",
	name: "Demo",
	version: "1.2.3",
	description: "Demo template",
	logo: "logo.png",
	links: {
		github: "https://github.com/acme/demo",
		website: "https://example.com",
		docs: "https://example.com/docs",
	},
	tags: ["demo"],
	appImage: {
		service: "demo",
		repository: "ghcr.io/acme/demo",
		tag: "1.2.3",
		digest: DIGEST_A,
	},
	versions: [
		{ tag: "1.2.3", digest: DIGEST_A },
		{ tag: "1.2.2", digest: DIGEST_B },
	],
	status: "archived",
	statusOverride: "auto",
	githubArchived: true,
	statusCheckedAt: "2026-12-24T00:00:00.000Z",
});

const composeText = (tag = "1.2.3", digest = DIGEST_A) =>
	`services:\n  demo:\n    image: ghcr.io/acme/demo:${tag}@${digest}\n`;

const createCatalogFixture = async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "hawiyat-catalog-test-"));
	await mkdir(path.join(root, "blueprints", "demo"), { recursive: true });
	await writeFile(
		path.join(root, "meta.json"),
		`${JSON.stringify([extendedEntry()], null, 2)}\n`,
	);
	await writeFile(path.join(root, "blueprints", "demo", "logo.png"), "png");
	await writeFile(
		path.join(root, "blueprints", "demo", "docker-compose.yml"),
		composeText(),
	);
	await writeFile(
		path.join(root, "blueprints", "demo", "template.toml"),
		"[config]\n",
	);
	return root;
};

test("validateCatalog accepts optional metadata and rejects appImage mismatches", async () => {
	const root = await createCatalogFixture();
	try {
		const result = validateCatalog({ repoRoot: root });
		assert.deepEqual(result.errors, []);
		assert.equal(result.metaCount, 1);
		assert.equal(result.blueprintCount, 1);

		await writeFile(
			path.join(root, "blueprints", "demo", "docker-compose.yml"),
			composeText("1.2.9", DIGEST_B),
		);
		const mismatch = validateCatalog({ repoRoot: root });
		assert.ok(
			mismatch.errors.some((error) =>
				error.includes("appImage does not match services.demo.image"),
			),
		);

		const manual = { ...extendedEntry(), status: "deprecated" };
		delete manual.statusOverride;
		delete manual.githubArchived;
		await writeFile(
			path.join(root, "blueprints", "demo", "docker-compose.yml"),
			composeText(),
		);
		await writeFile(
			path.join(root, "meta.json"),
			`${JSON.stringify([manual], null, 2)}\n`,
		);
		const manualResult = validateCatalog({ repoRoot: root });
		assert.ok(
			manualResult.errors.some((error) =>
				error.includes(
					"status requires statusOverride when githubArchived is not set",
				),
			),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("validateCatalog rejects overlong and traversal template IDs using shared validation", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "hawiyat-id-test-"));
	try {
		await mkdir(path.join(root, "blueprints"), { recursive: true });
		const longId = extendedEntry();
		longId.id = "a".repeat(129);
		const traversalId = extendedEntry();
		traversalId.id = "../escape";
		await writeFile(
			path.join(root, "meta.json"),
			`${JSON.stringify([longId, traversalId], null, 2)}\n`,
		);
		const result = validateCatalog({ repoRoot: root });
		const idErrors = result.errors.filter((error) =>
			error.includes("id must be a safe non-empty identifier"),
		);
		assert.equal(idErrors.length, 2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("checkDist validates optional fields, preservation and dist compose consistency", async () => {
	const repoRoot = await createCatalogFixture();
	const appRoot = await mkdtemp(path.join(os.tmpdir(), "hawiyat-app-test-"));
	const distRoot = path.join(appRoot, "dist");
	try {
		await mkdir(path.join(distRoot, "assets"), { recursive: true });
		await mkdir(path.join(distRoot, "blueprints", "demo"), {
			recursive: true,
		});
		await writeFile(path.join(distRoot, "index.html"), "<h1>Demo</h1>");
		await writeFile(
			path.join(distRoot, "meta.json"),
			await readFile(path.join(repoRoot, "meta.json"), "utf8"),
		);
		for (const file of ["logo.png", "docker-compose.yml", "template.toml"]) {
			await writeFile(
				path.join(distRoot, "blueprints", "demo", file),
				await readFile(path.join(repoRoot, "blueprints", "demo", file)),
			);
		}

		const ok = checkDist({ appRoot, repoRoot });
		assert.deepEqual(ok.errors, []);
		assert.equal(ok.metaCount, 1);
		assert.equal(ok.sourceCount, 1);

		const stripped = extendedEntry();
		delete stripped.appImage;
		delete stripped.versions;
		delete stripped.status;
		delete stripped.statusOverride;
		delete stripped.githubArchived;
		delete stripped.statusCheckedAt;
		await writeFile(
			path.join(distRoot, "meta.json"),
			`${JSON.stringify([stripped], null, 2)}\n`,
		);
		const missingFields = checkDist({ appRoot, repoRoot });
		assert.ok(
			missingFields.errors.some((error) =>
				error.includes("optional field appImage was not preserved"),
			),
		);

		await writeFile(
			path.join(distRoot, "meta.json"),
			await readFile(path.join(repoRoot, "meta.json"), "utf8"),
		);
		await writeFile(
			path.join(distRoot, "blueprints", "demo", "docker-compose.yml"),
			composeText("1.2.9", DIGEST_B),
		);
		const mismatch = checkDist({ appRoot, repoRoot });
		assert.ok(
			mismatch.errors.some((error) =>
				error.includes(
					"dist meta demo: appImage does not match services.demo.image",
				),
			),
		);
	} finally {
		await rm(repoRoot, { recursive: true, force: true });
		await rm(appRoot, { recursive: true, force: true });
	}
});

test("update workflow keeps checkout credentials unpersisted and guards scanner errors", async () => {
	const workflowPath = path.resolve(
		scriptDir,
		"../../.github/workflows/update-templates.yml",
	);
	const raw = await readFile(workflowPath, "utf8");
	const workflow = YAML.parse(raw);
	const steps = workflow.jobs.update.steps;
	const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
	assert.equal(checkout.with["persist-credentials"], false);
	assert.match(checkout.with.token, /github\.token/);
	assert.ok(!checkout.with.token.includes("secrets."));
	const authStep = steps.find((step) => step.id === "auth");
	assert.ok(authStep, "expected an auth step with id auth");
	assert.equal(authStep.run, "node app/scripts/github-app-token.mjs");
	assert.match(authStep.env.TEMPLATES_APP_ID, /secrets\.TEMPLATES_APP_ID/);
	assert.match(
		authStep.env.TEMPLATES_APP_PRIVATE_KEY,
		/secrets\.TEMPLATES_APP_PRIVATE_KEY/,
	);
	assert.match(authStep.env.TEMPLATES_BOT_TOKEN, /secrets\.TEMPLATES_BOT_TOKEN/);
	const scanStep = steps.find((step) => step.id === "scan");
	assert.ok(scanStep);
	assert.match(scanStep.env.GITHUB_TOKEN, /steps\.auth\.outputs\.token/);
	const guardStep = steps.find(
		(step) => step.name === "Guard against an existing open update PR",
	);
	assert.ok(guardStep);
	assert.match(guardStep.env.GH_TOKEN, /steps\.auth\.outputs\.token/);
	assert.ok(
		steps
			.filter((step) => step.env?.GITHUB_TOKEN || step.env?.GH_TOKEN)
			.every(
				(step) =>
					!String(
						step.env.GITHUB_TOKEN ?? step.env.GH_TOKEN,
					).includes("secrets.TEMPLATES_BOT_TOKEN"),
			),
	);
	assert.ok(!scanStep.run.includes("--allow-errors"));
	assert.ok("REGISTRY_HOST" in scanStep.env);
	assert.match(scanStep.env.REGISTRY_HOST, /secrets\.REGISTRY_HOST/);
	assert.ok(
		steps.some((step) => step.name === "Assert scanner report has no errors"),
	);
	const pushStep = steps.find((step) => step.name === "Push branch and open draft PR");
	assert.ok(pushStep);
	assert.ok(pushStep.run.includes("gh pr create"));
	assert.ok(pushStep.run.includes("--draft"));
	assert.ok(pushStep.run.includes("ASKPASS"));
	assert.ok(!raw.includes("gh pr merge"));
	assert.ok(!raw.includes("persist-credentials: true"));
});
