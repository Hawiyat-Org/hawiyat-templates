import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	GitHubAppAuthError,
	cliMain,
	createAppJwt,
	mintInstallationToken,
	parsePrivateKey,
	resolveGitHubApiUrl,
	resolveGithubAuth,
} from "./github-app-token.mjs";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const PRIVATE_KEY_PEM = privateKey
	.export({ type: "pkcs8", format: "pem" })
	.toString();
const PRIVATE_KEY_BASE64 = Buffer.from(PRIVATE_KEY_PEM, "utf8").toString(
	"base64",
);

const jsonResponse = (body, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const decodeJwt = (jwt) => {
	const [headerPart, payloadPart, signaturePart] = jwt.split(".");
	const header = JSON.parse(
		Buffer.from(headerPart, "base64url").toString("utf8"),
	);
	const payload = JSON.parse(
		Buffer.from(payloadPart, "base64url").toString("utf8"),
	);
	const valid = verify(
		"RSA-SHA256",
		Buffer.from(`${headerPart}.${payloadPart}`, "utf8"),
		publicKey,
		Buffer.from(signaturePart, "base64url"),
	);
	return { header, payload, valid };
};

const createFetch = (responses) => {
	const calls = [];
	const fetchImpl = async (url, init = {}) => {
		calls.push({ url, init });
		const next = responses.shift();
		if (!next) throw new Error("unexpected fetch call");
		if (next instanceof Error) throw next;
		return typeof next === "function" ? next(url, init) : next;
	};
	return { fetchImpl, calls };
};

const INSTALLATION_URL =
	"https://api.github.com/repos/Hawiyat-Org/hawiyat-templates/installation";
const tokenUrl = (id) =>
	`https://api.github.com/app/installations/${id}/access_tokens`;

test("mints an installation token with a signed RS256 JWT and resolves the installation", async () => {
	const nowMs = Date.parse("2026-06-01T12:00:00Z");
	const { fetchImpl, calls } = createFetch([
		jsonResponse({ id: 42 }),
		jsonResponse({ token: "ghs_installation_token" }),
	]);

	const token = await mintInstallationToken({
		appId: "123456",
		privateKey: PRIVATE_KEY_BASE64,
		repository: "Hawiyat-Org/hawiyat-templates",
		fetchImpl,
		nowMs,
	});

	assert.equal(token, "ghs_installation_token");
	assert.equal(calls.length, 2);
	assert.equal(calls[0].url, INSTALLATION_URL);
	assert.equal(calls[0].init.method ?? "GET", "GET");
	assert.equal(calls[1].url, tokenUrl(42));
	assert.equal(calls[1].init.method, "POST");
	for (const call of calls) {
		const headers = call.init.headers;
		assert.equal(headers.Accept, "application/vnd.github+json");
		assert.equal(headers["X-GitHub-Api-Version"], "2022-11-28");
		assert.match(headers.Authorization, /^Bearer \S+\.\S+\.\S+$/);
	}

	const jwt = calls[0].init.headers.Authorization.replace(/^Bearer /, "");
	const { header, payload, valid } = decodeJwt(jwt);
	assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
	assert.equal(payload.iss, "123456");
	assert.equal(valid, true);
	const nowSeconds = Math.floor(nowMs / 1000);
	assert.ok(payload.iat <= nowSeconds);
	assert.ok(payload.exp > nowSeconds);
	assert.ok(payload.exp - payload.iat <= 600);
});

test("accepts raw PEM, base64 PEM, and escaped-newline PEM private keys", async () => {
	const variants = [
		PRIVATE_KEY_PEM,
		PRIVATE_KEY_BASE64,
		PRIVATE_KEY_PEM.trim().replace(/\n/g, "\\n"),
	];
	for (const [index, key] of variants.entries()) {
		const { fetchImpl } = createFetch([
			jsonResponse({ id: 7 }),
			jsonResponse({ token: `ghs_token_${index}` }),
		]);
		const token = await mintInstallationToken({
			appId: "123456",
			privateKey: key,
			repository: "Hawiyat-Org/hawiyat-templates",
			fetchImpl,
		});
		assert.equal(token, `ghs_token_${index}`);
	}
});

test("parsePrivateKey rejects malformed keys without echoing material", () => {
	assert.throws(
		() => parsePrivateKey("not-a-key-secret-material"),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(error.message, /not a valid PEM/);
			assert.ok(!error.message.includes("not-a-key-secret-material"));
			return true;
		},
	);
});

test("parsePrivateKey rejects non-RSA keys safely", () => {
	const ecPem = generateKeyPairSync("ec", { namedCurve: "P-256" })
		.privateKey.export({ type: "pkcs8", format: "pem" })
		.toString();
	assert.throws(
		() => parsePrivateKey(ecPem),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(error.message, /must be an RSA key/);
			assert.ok(!error.message.includes(ecPem));
			return true;
		},
	);
});

test("createAppJwt wraps signing failures in a safe error", () => {
	assert.throws(
		() => createAppJwt("123456", {}),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(error.message, /JWT signing failed/);
			return true;
		},
	);
});

test("GITHUB_API_URL only allows https://api.github.com", async () => {
	assert.equal(resolveGitHubApiUrl(undefined), "https://api.github.com");
	assert.equal(resolveGitHubApiUrl(""), "https://api.github.com");
	assert.equal(
		resolveGitHubApiUrl("https://api.github.com/"),
		"https://api.github.com",
	);

	const invalid = [
		"http://api.github.com",
		"https://evil.example",
		"https://api.github.com.evil.example",
		"https://api.github.com/v1",
		"https://api.github.com?x=1",
		"https://user:pass@api.github.com",
		"http://169.254.169.254",
		"not-a-url",
	];
	for (const apiUrl of invalid) {
		assert.throws(
			() => resolveGitHubApiUrl(apiUrl),
			(error) => {
				assert.ok(error instanceof GitHubAppAuthError);
				assert.match(error.message, /GITHUB_API_URL must be https:\/\/api\.github\.com/);
				return true;
			},
		);
		const { fetchImpl, calls } = createFetch([]);
		await assert.rejects(
			resolveGithubAuth({
				env: {
					TEMPLATES_APP_ID: "123456",
					TEMPLATES_APP_PRIVATE_KEY: PRIVATE_KEY_BASE64,
					GITHUB_REPOSITORY: "Hawiyat-Org/hawiyat-templates",
					GITHUB_API_URL: apiUrl,
				},
				fetchImpl,
			}),
			/GITHUB_API_URL must be https:\/\/api\.github\.com/,
		);
		assert.equal(calls.length, 0, `no request for ${apiUrl}`);
	}
	// The helper itself enforces the allowlist even when called directly.
	const { fetchImpl, calls } = createFetch([]);
	await assert.rejects(
		mintInstallationToken({
			appId: "123456",
			privateKey: PRIVATE_KEY_BASE64,
			repository: "Hawiyat-Org/hawiyat-templates",
			apiUrl: "http://api.github.com",
			fetchImpl,
		}),
		/GITHUB_API_URL must be https:\/\/api\.github\.com/,
	);
	assert.equal(calls.length, 0);
});

test("resolveGithubAuth prefers App credentials and falls back to TEMPLATES_BOT_TOKEN", async () => {
	const app = createFetch([
		jsonResponse({ id: 99 }),
		jsonResponse({ token: "ghs_app_token" }),
	]);
	const appResult = await resolveGithubAuth({
		env: {
			TEMPLATES_APP_ID: "123456",
			TEMPLATES_APP_PRIVATE_KEY: PRIVATE_KEY_BASE64,
			TEMPLATES_BOT_TOKEN: "pat_fallback",
			GITHUB_REPOSITORY: "Hawiyat-Org/hawiyat-templates",
			GITHUB_API_URL: "https://api.github.com",
		},
		fetchImpl: app.fetchImpl,
	});
	assert.deepEqual(appResult, { token: "ghs_app_token", source: "app" });
	assert.equal(app.calls.length, 2);

	const patFetch = createFetch([]);
	const patResult = await resolveGithubAuth({
		env: { TEMPLATES_BOT_TOKEN: "pat_fallback" },
		fetchImpl: patFetch.fetchImpl,
	});
	assert.deepEqual(patResult, { token: "pat_fallback", source: "pat" });
	assert.equal(patFetch.calls.length, 0);

	await assert.rejects(
		resolveGithubAuth({ env: {}, fetchImpl: patFetch.fetchImpl }),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(error.message, /TEMPLATES_APP_ID/);
			assert.match(error.message, /TEMPLATES_BOT_TOKEN/);
			return true;
		},
	);

	await assert.rejects(
		resolveGithubAuth({
			env: { TEMPLATES_APP_ID: "123456" },
			fetchImpl: patFetch.fetchImpl,
		}),
		/must be set together/,
	);
});

test("maps App failures to safe errors without secrets", async () => {
	const tokenFailure = createFetch([
		jsonResponse({ id: 42 }),
		jsonResponse({ message: "Bad credentials", token: "leak_me" }, 401),
	]);
	await assert.rejects(
		mintInstallationToken({
			appId: "123456",
			privateKey: PRIVATE_KEY_BASE64,
			repository: "Hawiyat-Org/hawiyat-templates",
			fetchImpl: tokenFailure.fetchImpl,
		}),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(error.message, /GitHub App token request failed \(401\)/);
			assert.ok(!error.message.includes("leak_me"));
			assert.ok(!error.message.includes(PRIVATE_KEY_BASE64));
			assert.ok(!error.message.includes("PRIVATE KEY"));
			return true;
		},
	);

	const lookupFailure = createFetch([jsonResponse({ message: "Not Found" }, 404)]);
	await assert.rejects(
		mintInstallationToken({
			appId: "123456",
			privateKey: PRIVATE_KEY_BASE64,
			repository: "Hawiyat-Org/hawiyat-templates",
			fetchImpl: lookupFailure.fetchImpl,
		}),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(
				error.message,
				/GitHub App installation lookup failed \(404\)/,
			);
			assert.ok(!error.message.includes(PRIVATE_KEY_BASE64));
			return true;
		},
	);

	const networkFailure = createFetch([
		new Error(`socket failed with ${PRIVATE_KEY_BASE64}`),
	]);
	await assert.rejects(
		mintInstallationToken({
			appId: "123456",
			privateKey: PRIVATE_KEY_BASE64,
			repository: "Hawiyat-Org/hawiyat-templates",
			fetchImpl: networkFailure.fetchImpl,
		}),
		(error) => {
			assert.ok(error instanceof GitHubAppAuthError);
			assert.match(error.message, /network error/);
			assert.ok(!error.message.includes(PRIVATE_KEY_BASE64));
			return true;
		},
	);
});

test("createAppJwt stays within GitHub's 10-minute lifetime cap", () => {
	const jwt = createAppJwt(
		"123456",
		parsePrivateKey(PRIVATE_KEY_PEM),
		Date.parse("2026-06-01T12:00:00Z"),
	);
	const { payload, valid } = decodeJwt(jwt);
	assert.equal(valid, true);
	assert.equal(payload.exp - payload.iat, 540);
});

test("cliMain writes the token to GITHUB_OUTPUT and masks it under Actions", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "github-app-token-cli-"));
	try {
		const outputPath = path.join(dir, "output");
		const out = [];
		const err = [];
		const stdout = { write: (chunk) => out.push(String(chunk)) };
		const stderr = { write: (chunk) => err.push(String(chunk)) };

		const code = await cliMain({
			env: {
				TEMPLATES_BOT_TOKEN: "pat_cli_secret",
				GITHUB_ACTIONS: "true",
				GITHUB_OUTPUT: outputPath,
			},
			stdout,
			stderr,
		});
		assert.equal(code, 0);
		assert.equal(
			await readFile(outputPath, "utf8"),
			"token=pat_cli_secret\nsource=pat\n",
		);
		const occurrences = out
			.join("")
			.split("\n")
			.filter((line) => line.includes("pat_cli_secret"));
		assert.deepEqual(occurrences, ["::add-mask::pat_cli_secret"]);
		assert.deepEqual(err, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("cliMain does not print the token outside Actions and fails clearly with no auth", async () => {
	const out = [];
	const err = [];
	const stdout = { write: (chunk) => out.push(String(chunk)) };
	const stderr = { write: (chunk) => err.push(String(chunk)) };

	const okCode = await cliMain({
		env: { TEMPLATES_BOT_TOKEN: "pat_quiet_secret" },
		stdout,
		stderr,
	});
	assert.equal(okCode, 0);
	assert.ok(!out.join("").includes("pat_quiet_secret"));

	const failCode = await cliMain({ env: {}, stdout, stderr });
	assert.equal(failCode, 1);
	assert.match(err.join(""), /Missing GitHub authentication/);
});
