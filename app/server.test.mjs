import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createStaticServer } from "./server.mjs";

let baseUrl;
let root;
let server;

before(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "hawiyat-templates-server-"));
	await mkdir(path.join(root, "assets"), { recursive: true });
	await mkdir(path.join(root, "blueprints", "demo"), { recursive: true });
	await writeFile(path.join(root, "index.html"), "<h1>Demo</h1>");
	await writeFile(path.join(root, "meta.json"), "[]");
	await writeFile(path.join(root, "assets", "app.js"), "console.log('ok')");
	await writeFile(
		path.join(root, "blueprints", "demo", "docker-compose.yml"),
		"services: {}",
	);
	server = createStaticServer({ root });
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
	await new Promise((resolve) => server.close(resolve));
	await rm(root, { recursive: true, force: true });
});

test("healthz returns ok", async () => {
	const response = await fetch(`${baseUrl}/healthz`);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "ok\n");
});

test("serves static catalog and blueprint files", async () => {
	const meta = await fetch(`${baseUrl}/meta.json`);
	assert.equal(meta.status, 200);
	assert.equal(await meta.text(), "[]");
	assert.equal(meta.headers.get("cache-control"), "no-cache");

	const compose = await fetch(
		`${baseUrl}/blueprints/demo/docker-compose.yml`,
	);
	assert.equal(compose.status, 200);
	assert.equal(await compose.text(), "services: {}");

	const asset = await fetch(`${baseUrl}/assets/app.js`);
	assert.equal(asset.status, 200);
	assert.equal(
		asset.headers.get("cache-control"),
		"public, max-age=31536000, immutable",
	);
});

test("falls back only for SPA routes, not missing assets or traversal", async () => {
	const route = await fetch(`${baseUrl}/some/client/route`);
	assert.equal(route.status, 200);
	assert.equal(await route.text(), "<h1>Demo</h1>");

	const missingAsset = await fetch(`${baseUrl}/blueprints/missing/template.toml`);
	assert.equal(missingAsset.status, 404);

	const traversal = await fetch(`${baseUrl}/..%2f..%2fetc%2fpasswd`);
	assert.equal(traversal.status, 400);
});
