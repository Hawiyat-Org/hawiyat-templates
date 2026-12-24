import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createStaticServer } from "./server.mjs";

let baseUrl;
let port;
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
	await writeFile(
		path.join(root, "blueprints", "demo", "bad.html"),
		"<script>alert(1)</script>",
	);
	await symlink("/etc/hostname", path.join(root, "leak.txt"));
	server = createStaticServer({ root });
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	port = address.port;
	baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
	await new Promise((resolve) => server.close(resolve));
	await rm(root, { recursive: true, force: true });
});

test("healthz returns ok and security headers", async () => {
	const response = await fetch(`${baseUrl}/healthz`);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "ok\n");
	assert.equal(response.headers.get("x-frame-options"), "DENY");
});

test("serves static catalog and blueprint files", async () => {
	const meta = await fetch(`${baseUrl}/meta.json`);
	assert.equal(meta.status, 200);
	assert.equal(await meta.text(), "[]");
	assert.equal(meta.headers.get("cache-control"), "no-cache");
	assert.match(
		meta.headers.get("content-security-policy") ?? "",
		/default-src 'self'/,
	);

	const compose = await fetch(
		`${baseUrl}/blueprints/demo/docker-compose.yml`,
	);
	assert.equal(compose.status, 200);
	assert.equal(await compose.text(), "services: {}");
	assert.match(
		compose.headers.get("content-security-policy") ?? "",
		/sandbox/,
	);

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

	const symlinkLeak = await fetch(`${baseUrl}/leak.txt`);
	assert.equal(symlinkLeak.status, 404);

	const method = await fetch(`${baseUrl}/meta.json`, { method: "POST" });
	assert.equal(method.status, 405);
	assert.equal(method.headers.get("allow"), "GET, HEAD");

	const head = await fetch(`${baseUrl}/meta.json`, { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(await head.text(), "");
	assert.equal(head.headers.get("cache-control"), "no-cache");

	const active = await fetch(`${baseUrl}/blueprints/demo/bad.html`);
	assert.equal(active.status, 200);
	assert.equal(active.headers.get("content-type"), "text/plain; charset=utf-8");
	assert.match(active.headers.get("content-disposition") ?? "", /attachment/);
});

test("malformed request targets return 400 without crashing", async () => {
	const rawRequest = (target) =>
		new Promise((resolve, reject) => {
			const socket = connect(port, "127.0.0.1", () => {
				socket.write(
					`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
				);
			});
			let response = "";
			socket.on("data", (chunk) => {
				response += chunk.toString("utf8");
			});
			socket.on("end", () => resolve(response));
			socket.on("error", reject);
		});

	for (const target of ["//", "/\\", "http://["]) {
		const response = await rawRequest(target);
		assert.match(response, /^HTTP\/1\.1 400 /, target);
	}
	const healthy = await fetch(`${baseUrl}/healthz`);
	assert.equal(healthy.status, 200);
});

test("healthz returns 503 when the catalog is missing", async () => {
	const emptyRoot = await mkdtemp(path.join(os.tmpdir(), "hawiyat-empty-"));
	const emptyServer = createStaticServer({ root: emptyRoot });
	await new Promise((resolve) => emptyServer.listen(0, "127.0.0.1", resolve));
	const address = emptyServer.address();
	try {
		const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
		assert.equal(response.status, 503);
	} finally {
		await new Promise((resolve) => emptyServer.close(resolve));
		await rm(emptyRoot, { recursive: true, force: true });
	}
});
