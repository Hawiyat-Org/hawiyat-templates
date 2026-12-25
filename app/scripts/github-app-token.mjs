import { createPrivateKey, sign } from "node:crypto";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_API_URL = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15000;
// GitHub caps App JWTs at 10 minutes; back-date iat for clock drift and stay
// under the cap.
const JWT_BACKDATE_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 9 * 60;

export class GitHubAppAuthError extends Error {
	constructor(message) {
		super(message);
		this.name = "GitHubAppAuthError";
	}
}

const base64url = (value) =>
	Buffer.from(value, "utf8").toString("base64url");

export const parsePrivateKey = (raw) => {
	if (typeof raw !== "string" || raw.trim() === "") {
		throw new GitHubAppAuthError("GitHub App private key is missing");
	}
	let value = raw.trim();
	if (!value.includes("-----BEGIN")) {
		const decoded = Buffer.from(value, "base64").toString("utf8").trim();
		if (decoded.includes("-----BEGIN")) value = decoded;
	}
	// Env files may carry a single-line PEM with escaped newlines.
	value = value.replace(/\\n/g, "\n").trim();
	if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) {
		throw new GitHubAppAuthError(
			"GitHub App private key is not a valid PEM (provide raw PEM or base64-encoded PEM)",
		);
	}
	try {
		return createPrivateKey({ key: value, format: "pem" });
	} catch {
		throw new GitHubAppAuthError(
			"GitHub App private key could not be parsed",
		);
	}
};

export const createAppJwt = (appId, privateKey, nowMs = Date.now()) => {
	const now = Math.floor(nowMs / 1000);
	const iat = now - JWT_BACKDATE_SECONDS;
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = base64url(
		JSON.stringify({
			iat,
			exp: iat + JWT_LIFETIME_SECONDS,
			iss: String(appId),
		}),
	);
	const signingInput = `${header}.${payload}`;
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(signingInput, "utf8"),
		privateKey,
	).toString("base64url");
	return `${signingInput}.${signature}`;
};

const githubHeaders = (token) => ({
	Authorization: `Bearer ${token}`,
	Accept: "application/vnd.github+json",
	"X-GitHub-Api-Version": "2022-11-28",
	"User-Agent": "hawiyat-templates-updater",
});

const requestJson = async (fetchImpl, url, init, label) => {
	let response;
	try {
		response = await fetchImpl(url, {
			...init,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch {
		throw new GitHubAppAuthError(`${label} failed: network error`);
	}
	if (!response.ok) {
		throw new GitHubAppAuthError(`${label} failed (${response.status})`);
	}
	try {
		return await response.json();
	} catch {
		throw new GitHubAppAuthError(`${label} returned an invalid response`);
	}
};

export const resolveInstallationId = async ({
	jwt,
	repository,
	apiUrl = DEFAULT_API_URL,
	fetchImpl = fetch,
}) => {
	const body = await requestJson(
		fetchImpl,
		`${apiUrl}/repos/${repository}/installation`,
		{ headers: githubHeaders(jwt) },
		"GitHub App installation lookup",
	);
	const id = body?.id;
	if (!(typeof id === "number" && Number.isSafeInteger(id) && id > 0)) {
		throw new GitHubAppAuthError(
			"GitHub App installation lookup returned no installation id",
		);
	}
	return id;
};

export const mintInstallationToken = async ({
	appId,
	privateKey,
	repository,
	apiUrl = DEFAULT_API_URL,
	fetchImpl = fetch,
	nowMs = Date.now(),
}) => {
	const trimmedAppId = String(appId ?? "").trim();
	if (!/^[0-9]+$/.test(trimmedAppId)) {
		throw new GitHubAppAuthError(
			"TEMPLATES_APP_ID must be a numeric GitHub App id",
		);
	}
	if (
		typeof repository !== "string" ||
		!/^[^/\s]+\/[^/\s]+$/.test(repository)
	) {
		throw new GitHubAppAuthError(
			"GITHUB_REPOSITORY must be set to owner/repo",
		);
	}
	const key = parsePrivateKey(privateKey);
	const jwt = createAppJwt(trimmedAppId, key, nowMs);
	const installationId = await resolveInstallationId({
		jwt,
		repository,
		apiUrl,
		fetchImpl,
	});
	const body = await requestJson(
		fetchImpl,
		`${apiUrl}/app/installations/${installationId}/access_tokens`,
		{ method: "POST", headers: githubHeaders(jwt) },
		"GitHub App token request",
	);
	if (typeof body?.token !== "string" || body.token.length === 0) {
		throw new GitHubAppAuthError(
			"GitHub App token response is missing a token",
		);
	}
	return body.token;
};

export const resolveGithubAuth = async ({
	env = process.env,
	fetchImpl = fetch,
	nowMs,
} = {}) => {
	const appId = env.TEMPLATES_APP_ID?.trim();
	const privateKey = env.TEMPLATES_APP_PRIVATE_KEY?.trim();
	const botToken = env.TEMPLATES_BOT_TOKEN?.trim();
	if (appId && privateKey) {
		const token = await mintInstallationToken({
			appId,
			privateKey,
			repository: env.GITHUB_REPOSITORY,
			apiUrl: env.GITHUB_API_URL || DEFAULT_API_URL,
			fetchImpl,
			nowMs,
		});
		return { token, source: "app" };
	}
	if (appId || privateKey) {
		throw new GitHubAppAuthError(
			"TEMPLATES_APP_ID and TEMPLATES_APP_PRIVATE_KEY must be set together (or configure TEMPLATES_BOT_TOKEN as fallback)",
		);
	}
	if (botToken) return { token: botToken, source: "pat" };
	throw new GitHubAppAuthError(
		"Missing GitHub authentication: set repository secrets TEMPLATES_APP_ID and TEMPLATES_APP_PRIVATE_KEY (preferred) or TEMPLATES_BOT_TOKEN. See README.md.",
	);
};

export const cliMain = async ({
	env = process.env,
	stdout = process.stdout,
	stderr = process.stderr,
	fetchImpl = fetch,
} = {}) => {
	try {
		const { token, source } = await resolveGithubAuth({ env, fetchImpl });
		// Register the token with the Actions log masker before it can be
		// referenced by later steps. The command line itself is masked by the runner.
		if (env.GITHUB_ACTIONS === "true") {
			stdout.write(`::add-mask::${token}\n`);
		}
		if (env.GITHUB_OUTPUT) {
			appendFileSync(
				env.GITHUB_OUTPUT,
				`token=${token}\nsource=${source}\n`,
				"utf8",
			);
		}
		stdout.write(
			source === "app"
				? "Authenticated with a GitHub App installation token.\n"
				: "Authenticated with TEMPLATES_BOT_TOKEN.\n",
		);
		return 0;
	} catch (error) {
		const message =
			error instanceof GitHubAppAuthError
				? error.message
				: "GitHub authentication failed";
		stderr.write(`github-app-token: ${message}\n`);
		return 1;
	}
};

const isMainModule =
	typeof process.argv[1] === "string" &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
	cliMain().then((code) => {
		if (code !== 0) process.exitCode = code;
	});
}
