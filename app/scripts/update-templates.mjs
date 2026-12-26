import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import YAML from "yaml";

import {
	deriveEffectiveStatus,
	formatPinnedImage,
	isPlainObject,
	isSafeDigest,
	isSafeRepository,
	isSafeServiceName,
	isSafeTag,
	isSafeTemplateId,
	parseImageReference,
	STATUS_OVERRIDES,
	validateAppImageInCompose,
	validateOptionalMetaFields,
	VERSION_HISTORY_LIMIT,
} from "./meta-schema.mjs";

export { formatPinnedImage };

export const MODES = Object.freeze([
	"update-all",
	"backfill-app-image",
	"set-status",
]);
export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_TIMEOUT_MS = 15000;
export const DEFAULT_RETRIES = 2;
export const DEFAULT_BATCH_SIZE = 25;
export const DEFAULT_COMMIT_MESSAGE = "chore(templates): update template catalog";

const VERSION_TAG_PATTERN = /^[vV]?(\d+(?:\.\d+){0,3})(?:-(.+))?$/;
const DYNAMIC_TAG_PATTERN =
	/^(?:latest|stable|release|current|lts|main|master|edge|rolling|nightly|dev|develop|canary|next|preview|beta|alpha)(?:[-._].*)?$/i;
const PRERELEASE_FIRST_TOKEN =
	/^(?:alpha|beta|rc|pre|preview|dev|nightly|snapshot|canary|next|insider|edge|main|master|latest|stable|testing|unstable)$/;
const PRERELEASE_COMPACT_TOKEN =
	/^(?:alpha|beta|rc|pre|preview|dev|nightly|snapshot|canary|next|insider|edge)\d+$/;
const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export class TemplateUpdateError extends Error {
	constructor(code, message, details) {
		super(message);
		this.name = "TemplateUpdateError";
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

const normalizeError = (error) => {
	if (error instanceof TemplateUpdateError) {
		return { code: error.code, message: error.message };
	}
	return {
		code: "unexpected-error",
		message: error instanceof Error ? error.message : String(error),
	};
};

export const isPrereleaseSuffix = (suffix) => {
	if (typeof suffix !== "string" || suffix.length === 0) return false;
	const tokens = suffix.toLowerCase().split(/[._-]+/).filter(Boolean);
	const first = tokens[0] ?? "";
	return (
		PRERELEASE_FIRST_TOKEN.test(first) || PRERELEASE_COMPACT_TOKEN.test(first)
	);
};

export const isDynamicTag = (tag) =>
	typeof tag === "string" && DYNAMIC_TAG_PATTERN.test(tag);

const compareVersionTuples = (a, b) => {
	const length = Math.max(a.length, b.length, 4);
	for (let index = 0; index < length; index += 1) {
		const left = a[index] ?? 0;
		const right = b[index] ?? 0;
		if (left !== right) return left < right ? -1 : 1;
	}
	return 0;
};

export const parseVersionTag = (tag) => {
	if (!isSafeTag(tag)) return null;
	const match = VERSION_TAG_PATTERN.exec(tag);
	if (!match) return null;
	const suffix = match[2] ?? "";
	if (suffix && isPrereleaseSuffix(suffix)) return null;
	const coreParts = match[1].split(".").map((part) => Number(part));
	let buildParts = [];
	let variant = "";
	if (suffix) {
		const buildMatch = /^(\d+(?:\.\d+)*)(?:[-._](.+))?$/.exec(suffix);
		if (buildMatch) {
			buildParts = buildMatch[1].split(".").map((part) => Number(part));
			const rest = buildMatch[2];
			if (rest) {
				if (isPrereleaseSuffix(rest)) return null;
				variant = rest.toLowerCase();
			}
		} else {
			variant = suffix.toLowerCase();
		}
	}
	const version = [...coreParts];
	while (version.length < 4) version.push(0);
	if (buildParts.length > 0) version.push(...buildParts);
	return {
		tag,
		version,
		core: coreParts,
		declaredComponents: coreParts.length,
		variant,
	};
};

const matchesVersionFamily = (currentParsed, candidate) => {
	const declared = currentParsed.declaredComponents;
	const depth = declared === 2 ? 2 : 1;
	for (let index = 0; index < depth; index += 1) {
		if (
			(currentParsed.version[index] ?? 0) !== (candidate.version[index] ?? 0)
		) {
			return false;
		}
	}
	return true;
};

export const selectLatestStableTag = (tags, currentTag) => {
	if (!Array.isArray(tags)) {
		throw new TemplateUpdateError("invalid-tags", "Registry tags must be an array");
	}
	const uniqueTags = [
		...new Set(tags.filter((tag) => typeof tag === "string")),
	];
	const currentParsed =
		typeof currentTag === "string" && currentTag.length > 0
			? parseVersionTag(currentTag)
			: null;
	let desiredVariant = "";
	if (currentParsed) {
		desiredVariant = currentParsed.variant;
	} else if (
		currentTag &&
		currentTag.length > 0 &&
		!isDynamicTag(currentTag)
	) {
		throw new TemplateUpdateError(
			"unparseable-current-tag",
			`Current tag ${currentTag} is not a stable version or a known dynamic tag`,
		);
	}

	const candidates = uniqueTags
		.map(parseVersionTag)
		.filter(
			(candidate) =>
				candidate &&
				candidate.variant === desiredVariant &&
				(!currentParsed || matchesVersionFamily(currentParsed, candidate)),
		);
	if (candidates.length === 0) {
		throw new TemplateUpdateError(
			"no-stable-tags",
			`No stable version tags found${desiredVariant ? ` for variant -${desiredVariant}` : ""}${currentParsed ? ` in the current major/version family (${currentTag})` : ""}`,
		);
	}

	let maxVersion = candidates[0].version;
	for (const candidate of candidates) {
		if (compareVersionTuples(candidate.version, maxVersion) > 0) {
			maxVersion = candidate.version;
		}
	}
	const top = candidates.filter(
		(candidate) => compareVersionTuples(candidate.version, maxVersion) === 0,
	);

	if (currentParsed) {
		const comparison = compareVersionTuples(maxVersion, currentParsed.version);
		if (comparison < 0) {
			throw new TemplateUpdateError(
				"registry-behind-current",
				`Registry newest stable tag is older than current tag ${currentTag}`,
			);
		}
		if (comparison === 0) {
			const exact = top.find((candidate) => candidate.tag === currentTag);
			if (exact) {
				return {
					tag: exact.tag,
					version: exact.version,
					variant: exact.variant,
					isCurrent: true,
				};
			}
			if (top.length === 1) {
				throw new TemplateUpdateError(
					"ambiguous-current-tag",
					`Current tag ${currentTag} is absent from the registry; only ${top[0].tag} has the same version`,
				);
			}
			throw new TemplateUpdateError(
				"ambiguous-tags",
				`Multiple tags share version ${top[0].tag}: ${top.map((candidate) => candidate.tag).join(", ")}`,
				{ tags: top.map((candidate) => candidate.tag) },
			);
		}
	}

	if (top.length > 1) {
		throw new TemplateUpdateError(
			"ambiguous-tags",
			`Multiple stable tags share newest version ${top[0].tag}: ${top.map((candidate) => candidate.tag).join(", ")}`,
			{ tags: top.map((candidate) => candidate.tag) },
		);
	}
	const chosen = top[0];
	return {
		tag: chosen.tag,
		version: chosen.version,
		variant: chosen.variant,
		isCurrent: false,
	};
};

const preferAliasTag = (tags, currentTag) => {
	const currentParsed =
		typeof currentTag === "string" && currentTag.length > 0
			? parseVersionTag(currentTag)
			: null;
	const currentHasV =
		typeof currentTag === "string" && /^[vV]/.test(currentTag);
	const candidates = tags.map(parseVersionTag).filter(Boolean);
	if (candidates.length === 0) return null;
	const rank = (candidate) => [
		currentParsed &&
		(/^[vV]/.test(candidate.tag) ? 1 : 0) !== (currentHasV ? 1 : 0)
			? 1
			: 0,
		currentParsed &&
		candidate.declaredComponents !== currentParsed.declaredComponents
			? 1
			: 0,
		candidate.tag.length,
		candidate.tag,
	];
	candidates.sort((a, b) => {
		const left = rank(a);
		const right = rank(b);
		for (let index = 0; index < left.length; index += 1) {
			if (left[index] === right[index]) continue;
			return left[index] < right[index] ? -1 : 1;
		}
		return 0;
	});
	return candidates[0]?.tag ?? null;
};

export const buildVersionHistory = (
	existingVersions,
	previousCurrent,
	newCurrent,
	limit = VERSION_HISTORY_LIMIT,
) => {
	const maxEntries =
		Number.isInteger(limit) && limit > 0 ? limit : VERSION_HISTORY_LIMIT;
	const entries = [];
	const seenTags = new Set();
	const add = (entry) => {
		if (
			!isPlainObject(entry) ||
			typeof entry.tag !== "string" ||
			typeof entry.digest !== "string"
		) {
			return;
		}
		if (entries.length >= maxEntries || seenTags.has(entry.tag)) return;
		seenTags.add(entry.tag);
		entries.push({ tag: entry.tag, digest: entry.digest });
	};
	add(newCurrent);
	add(previousCurrent);
	if (Array.isArray(existingVersions)) {
		for (const entry of existingVersions) add(entry);
	}
	return entries.slice(0, maxEntries);
};

export const extractComposeServiceImages = (composeText) => {
	let parsed;
	try {
		parsed = YAML.parse(composeText);
	} catch (error) {
		throw new TemplateUpdateError(
			"invalid-compose",
			`docker-compose.yml is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isPlainObject(parsed) || !isPlainObject(parsed.services)) {
		throw new TemplateUpdateError(
			"invalid-compose",
			"docker-compose.yml must define a services mapping",
		);
	}
	const images = {};
	for (const [service, config] of Object.entries(parsed.services)) {
		images[service] =
			isPlainObject(config) && typeof config.image === "string"
				? config.image
				: null;
	}
	return images;
};

export const rewriteComposeServiceImage = (
	composeText,
	service,
	newImage,
) => {
	if (!isSafeServiceName(service)) {
		throw new TemplateUpdateError(
			"invalid-service-name",
			`Invalid compose service name: ${service}`,
		);
	}
	if (
		typeof newImage !== "string" ||
		newImage.length === 0 ||
		/\s/.test(newImage)
	) {
		throw new TemplateUpdateError(
			"invalid-image-reference",
			"New image reference must be a non-empty string without whitespace",
		);
	}
	const parsedNewImage = parseImageReference(newImage);
	if (
		!parsedNewImage ||
		!parsedNewImage.tag ||
		!parsedNewImage.digest ||
		!isSafeRepository(parsedNewImage.repository) ||
		!isSafeTag(parsedNewImage.tag) ||
		!isSafeDigest(parsedNewImage.digest)
	) {
		throw new TemplateUpdateError(
			"invalid-image-reference",
			"New image reference must be a pinned repository:tag@sha256:... reference",
		);
	}
	const doc = YAML.parseDocument(composeText);
	if (doc.errors?.length > 0) {
		throw new TemplateUpdateError(
			"invalid-compose",
			`docker-compose.yml is not valid YAML: ${doc.errors[0].message}`,
		);
	}
	if (!doc.hasIn(["services", service])) {
		throw new TemplateUpdateError(
			"compose-service-missing",
			`services.${service} is missing from docker-compose.yml`,
		);
	}
	if (!doc.hasIn(["services", service, "image"])) {
		throw new TemplateUpdateError(
			"compose-image-missing",
			`services.${service}.image is missing from docker-compose.yml`,
		);
	}
	const imageNode = doc.getIn(["services", service, "image"], true);
	if (!imageNode || typeof imageNode !== "object") {
		throw new TemplateUpdateError(
			"compose-image-invalid",
			`services.${service}.image must be a scalar value`,
		);
	}
	const range = imageNode.range;
	if (
		!Array.isArray(range) ||
		typeof range[0] !== "number" ||
		typeof range[1] !== "number"
	) {
		throw new TemplateUpdateError(
			"compose-image-unsupported-scalar",
			`services.${service}.image cannot be rewritten in place`,
		);
	}
	const isAlias =
		imageNode.constructor?.name === "Alias" ||
		(imageNode.type === undefined && typeof imageNode.value === "undefined");
	if (isAlias) {
		return `${composeText.slice(0, range[0])}${newImage}${composeText.slice(range[1])}`;
	}
	if (typeof imageNode.value !== "string") {
		throw new TemplateUpdateError(
			"compose-image-invalid",
			`services.${service}.image must be a string`,
		);
	}
	if (imageNode.anchor) {
		const escapedAnchor = imageNode.anchor.replace(
			/[.*+?^${}()|[\]\\]/g,
			"\\$&",
		);
		if (new RegExp(`\\*${escapedAnchor}\\b`).test(composeText)) {
			throw new TemplateUpdateError(
				"compose-image-anchor-shared",
				`services.${service}.image anchor &${imageNode.anchor} is referenced elsewhere; refusing to change other services`,
			);
		}
	}
	if (
		imageNode.type !== "PLAIN" &&
		imageNode.type !== "QUOTE_DOUBLE" &&
		imageNode.type !== "QUOTE_SINGLE"
	) {
		throw new TemplateUpdateError(
			"compose-image-unsupported-scalar",
			`services.${service}.image scalar type ${imageNode.type ?? "unknown"} cannot be rewritten safely`,
		);
	}
	const quoted =
		imageNode.type === "QUOTE_DOUBLE"
			? `"${newImage.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
			: imageNode.type === "QUOTE_SINGLE"
				? `'${newImage.replaceAll("'", "''")}'`
				: newImage;
	return `${composeText.slice(0, range[0])}${quoted}${composeText.slice(range[1])}`;
};

const normalizeMatchKey = (value) =>
	String(value ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");

export const inferPrimaryAppImageCandidate = (template, composeText) => {
	const images = extractComposeServiceImages(composeText);
	const entries = Object.entries(images);
	if (entries.length === 0) {
		return { status: "ambiguous", reason: "no-services", candidates: [] };
	}
	const targets = new Set(
		[normalizeMatchKey(template?.id), normalizeMatchKey(template?.name)].filter(
			Boolean,
		),
	);
	const usable = entries.filter(
		([, image]) =>
			typeof image === "string" &&
			image.trim().length > 0 &&
			!image.includes("${"),
	);
	let matches = entries.filter(([service]) =>
		targets.has(normalizeMatchKey(service)),
	);
	if (matches.length === 0) {
		matches = usable.filter(([, image]) => {
			const parsed = parseImageReference(image);
			if (!parsed) return false;
			const lastSegment = parsed.repository.split("/").pop();
			return targets.has(normalizeMatchKey(lastSegment));
		});
	}
	if (matches.length === 0 && entries.length === 1 && usable.length === 1) {
		matches = usable;
	}
	if (matches.length !== 1) {
		return {
			status: "ambiguous",
			reason:
				matches.length > 1
					? "multiple-candidate-services"
					: "no-matching-service",
			candidates: (matches.length > 1 ? matches : entries).map(
				([service]) => service,
			),
		};
	}
	const [service, image] = matches[0];
	if (typeof image !== "string" || image.includes("${")) {
		return {
			status: "ambiguous",
			reason: "dynamic-image",
			candidates: [service],
		};
	}
	const parsed = parseImageReference(image);
	if (!parsed || !isSafeRepository(parsed.repository)) {
		return {
			status: "ambiguous",
			reason: "unparseable-image",
			candidates: [service],
		};
	}
	return { status: "ok", service, image, parsed };
};

export const parseGitHubRepoUrl = (value) => {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	let owner = "";
	let repo = "";
	const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+)$/i.exec(trimmed);
	if (sshMatch) {
		owner = sshMatch[1];
		repo = sshMatch[2];
	} else {
		let url;
		try {
			url = new URL(trimmed);
		} catch {
			return null;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
			return null;
		}
		const segments = url.pathname.split("/").filter(Boolean);
		if (segments.length < 2) return null;
		owner = segments[0];
		repo = segments[1];
	}
	repo = repo.replace(/\.git$/i, "");
	const safePart = /^[A-Za-z0-9_.-]+$/;
	if (
		!safePart.test(owner) ||
		!safePart.test(repo) ||
		owner.includes("..") ||
		repo.includes("..") ||
		repo === "." ||
		repo === ".."
	) {
		return null;
	}
	return { owner, repo, fullName: `${owner}/${repo}` };
};

const defaultSleep = (ms) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

const parseRetryAfter = (value) => {
	if (typeof value !== "string" || !value.trim()) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(5000, Math.round(seconds * 1000));
	}
	const date = Date.parse(value);
	if (Number.isFinite(date)) {
		return Math.min(5000, Math.max(0, date - Date.now()));
	}
	return null;
};

export const fetchWithRetries = async (
	fetchImpl,
	url,
	options = {},
	{
		timeoutMs = DEFAULT_TIMEOUT_MS,
		retries = DEFAULT_RETRIES,
		sleep = defaultSleep,
		retryStatuses = [429, 500, 502, 503, 504],
		isRetryableResponse = null,
		errorCode = "network-request-failed",
	} = {},
) => {
	if (typeof fetchImpl !== "function") {
		throw new TemplateUpdateError(
			"fetch-unavailable",
			"A fetch implementation is required",
		);
	}
	const attempts = Number.isInteger(retries) && retries >= 0 ? retries : 0;
	let lastNetworkError = null;
	for (let attempt = 0; attempt <= attempts; attempt += 1) {
		let response;
		try {
			const signal =
				timeoutMs > 0 &&
				typeof AbortSignal !== "undefined" &&
				typeof AbortSignal.timeout === "function"
					? AbortSignal.timeout(timeoutMs)
					: undefined;
			response = await fetchImpl(url, { ...options, signal });
		} catch (error) {
			lastNetworkError = error;
			if (attempt < attempts) {
				await sleep(Math.min(2000, 250 * 2 ** attempt));
				continue;
			}
			const isTimeout =
				error?.name === "TimeoutError" || error?.name === "AbortError";
			throw new TemplateUpdateError(
				errorCode,
				isTimeout
					? "Request timed out"
					: `Request failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const retryable =
			retryStatuses.includes(response.status) ||
			(typeof isRetryableResponse === "function" &&
				isRetryableResponse(response));
		if (retryable && attempt < attempts) {
			try {
				await response.arrayBuffer?.();
			} catch {
				// ignore body drain errors
			}
			let retryAfter = parseRetryAfter(
				response.headers?.get?.("retry-after"),
			);
			if (retryAfter === null) {
				const resetHeader = response.headers?.get?.("x-ratelimit-reset");
				if (resetHeader) {
					const resetSeconds = Number(resetHeader);
					if (Number.isFinite(resetSeconds)) {
						retryAfter = Math.min(
							5000,
							Math.max(0, resetSeconds * 1000 - Date.now()),
						);
					}
				}
			}
			await sleep(retryAfter ?? Math.min(2000, 250 * 2 ** attempt));
			continue;
		}
		return response;
	}
	throw new TemplateUpdateError(
		errorCode,
		`Request failed: ${lastNetworkError instanceof Error ? lastNetworkError.message : String(lastNetworkError)}`,
	);
};

export const createGitHubClient = ({
	fetchImpl = globalThis.fetch,
	token = null,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	retries = DEFAULT_RETRIES,
	sleep = defaultSleep,
	apiBase = "https://api.github.com",
} = {}) => {
	const checkArchived = async (repoUrlOrObject) => {
		const repo =
			typeof repoUrlOrObject === "string"
				? parseGitHubRepoUrl(repoUrlOrObject)
				: repoUrlOrObject;
		if (
			!repo ||
			typeof repo.owner !== "string" ||
			typeof repo.repo !== "string"
		) {
			throw new TemplateUpdateError(
				"invalid-github-url",
				"GitHub repository URL is not a valid github.com repository",
			);
		}
		const headers = {
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "hawiyat-template-updater",
		};
		if (token) headers.Authorization = `Bearer ${token}`;
		const url = `${apiBase}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
		const isRateLimit = (response) =>
			response.status === 429 ||
			(response.status === 403 &&
				(response.headers?.get?.("x-ratelimit-remaining") === "0" ||
					response.headers?.get?.("retry-after") !== null));
		const response = await fetchWithRetries(
			fetchImpl,
			url,
			{ headers },
			{
				timeoutMs,
				retries,
				sleep,
				errorCode: "github-network-failed",
				isRetryableResponse: isRateLimit,
			},
		);
		if (!response.ok) {
			const rateLimited = isRateLimit(response);
			throw new TemplateUpdateError(
				rateLimited ? "github-rate-limited" : "github-request-failed",
				rateLimited
					? `GitHub API rate limit exhausted for ${repo.owner}/${repo.repo} (HTTP ${response.status})`
					: `GitHub API returned HTTP ${response.status} for ${repo.owner}/${repo.repo}`,
			);
		}
		let data;
		try {
			data = await response.json();
		} catch {
			throw new TemplateUpdateError(
				"github-invalid-response",
				`GitHub API returned invalid JSON for ${repo.owner}/${repo.repo}`,
			);
		}
		if (!isPlainObject(data) || typeof data.archived !== "boolean") {
			throw new TemplateUpdateError(
				"github-invalid-response",
				`GitHub API response did not include archived state for ${repo.owner}/${repo.repo}`,
			);
		}
		return {
			archived: data.archived,
			fullName: `${repo.owner}/${repo.repo}`,
		};
	};
	return { checkArchived };
};

export const parseRegistryReference = (repository) => {
	if (!isSafeRepository(repository)) {
		throw new TemplateUpdateError(
			"invalid-repository",
			`Invalid image repository: ${repository}`,
		);
	}
	let value = repository;
	if (value.startsWith("docker.io/")) {
		value = value.slice("docker.io/".length);
	} else if (value.startsWith("index.docker.io/")) {
		value = value.slice("index.docker.io/".length);
	}
	const first = value.split("/")[0];
	let registry = "registry-1.docker.io";
	let repoPath = value.includes("/") ? value : `library/${value}`;
	if (
		value.includes("/") &&
		(first.includes(".") || first.includes(":") || first === "localhost")
	) {
		registry = first;
		repoPath = value.slice(first.length + 1);
		if (
			registry === "registry-1.docker.io" ||
			registry === "index.docker.io" ||
			registry === "docker.io"
		) {
			registry = "registry-1.docker.io";
		}
	}
	if (!repoPath) {
		throw new TemplateUpdateError(
			"invalid-repository",
			`Invalid image repository: ${repository}`,
		);
	}
	return {
		registry,
		repository: repoPath,
		apiBase: `https://${registry}`,
	};
};

const parseBearerChallenge = (header) => {
	const params = {};
	const regex = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;
	let match = regex.exec(header ?? "");
	while (match) {
		params[match[1].toLowerCase()] = match[2] ?? match[3];
		match = regex.exec(header ?? "");
	}
	return params;
};

const parseNextLink = (header, apiBase) => {
	if (!header) return null;
	for (const part of header.split(",")) {
		const match = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part.trim());
		if (!match) continue;
		const next = new URL(match[1], apiBase);
		const base = new URL(apiBase);
		if (next.origin !== base.origin) {
			throw new TemplateUpdateError(
				"registry-pagination-origin",
				"Registry pagination link points to a different origin",
			);
		}
		return next.toString();
	}
	return null;
};

export const createRegistryClient = ({
	fetchImpl = globalThis.fetch,
	sleep = defaultSleep,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	retries = DEFAULT_RETRIES,
	maxTagPages = 20,
	dockerHubUsername = null,
	dockerHubToken = null,
	registryUsername = null,
	registryToken = null,
	registryHost = null,
} = {}) => {
	const authCache = new Map();
	const tagsCache = new Map();
	const digestCache = new Map();
	const hasDockerHubCredentials =
		typeof dockerHubUsername === "string" &&
		dockerHubUsername.length > 0 &&
		typeof dockerHubToken === "string" &&
		dockerHubToken.length > 0;
	const hasRegistryCredentials =
		typeof registryUsername === "string" &&
		registryUsername.length > 0 &&
		typeof registryToken === "string" &&
		registryToken.length > 0;
	const registryHosts = new Set(
		(typeof registryHost === "string" ? registryHost : "")
			.split(",")
			.map((host) => host.trim().toLowerCase())
			.filter(Boolean),
	);
	if (hasRegistryCredentials && registryHosts.size === 0) {
		throw new TemplateUpdateError(
			"registry-host-required",
			"REGISTRY_USERNAME/REGISTRY_TOKEN require an explicit REGISTRY_HOST allowlist",
		);
	}
	const registryHostname = (registry) => {
		const value = String(registry ?? "").toLowerCase();
		if (value.startsWith("[")) {
			const bracket = value.indexOf("]");
			return bracket === -1 ? value : value.slice(0, bracket + 1);
		}
		const colon = value.indexOf(":");
		return colon === -1 ? value : value.slice(0, colon);
	};
	const isDockerHub = (registry) => {
		const hostname = registryHostname(registry);
		return (
			hostname === "registry-1.docker.io" ||
			hostname === "docker.io" ||
			hostname === "index.docker.io"
		);
	};
	const deniedGenericHostnames = new Set([
		"ghcr.io",
		"registry-1.docker.io",
		"docker.io",
		"index.docker.io",
		"auth.docker.io",
	]);
	const genericCredentialsFor = (ref) => {
		if (!hasRegistryCredentials) return false;
		const registry = String(ref.registry ?? "").toLowerCase();
		const hostname = registryHostname(registry);
		if (
			deniedGenericHostnames.has(hostname) ||
			isDockerHub(registry)
		) {
			return false;
		}
		return registryHosts.has(registry);
	};
	const basicHeader = (username, token) =>
		`Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;
	const basicForRegistry = (ref) => {
		if (
			ref.registry === "registry-1.docker.io" &&
			hasDockerHubCredentials
		) {
			return basicHeader(dockerHubUsername, dockerHubToken);
		}
		if (genericCredentialsFor(ref)) {
			return basicHeader(registryUsername, registryToken);
		}
		return null;
	};
	const basicForTokenEndpoint = (ref, tokenUrl) => {
		if (tokenUrl.protocol !== "https:") return null;
		if (
			ref.registry === "registry-1.docker.io" &&
			hasDockerHubCredentials &&
			tokenUrl.host === "auth.docker.io"
		) {
			return basicHeader(dockerHubUsername, dockerHubToken);
		}
		if (
			genericCredentialsFor(ref) &&
			tokenUrl.host === new URL(ref.apiBase).host
		) {
			return basicHeader(registryUsername, registryToken);
		}
		return null;
	};

	const request = (url, options, errorCode) =>
		fetchWithRetries(fetchImpl, url, options, {
			timeoutMs,
			retries,
			sleep,
			errorCode,
		});

	const fetchToken = async (ref, challenge) => {
		if (!challenge || !/^Bearer\s+/i.test(challenge)) {
			throw new TemplateUpdateError(
				"registry-unauthorized",
				`Registry ${ref.registry} requires authentication`,
			);
		}
		const params = parseBearerChallenge(challenge);
		if (!params.realm) {
			throw new TemplateUpdateError(
				"registry-unauthorized",
				`Registry ${ref.registry} auth challenge did not include a realm`,
			);
		}
		const tokenUrl = new URL(params.realm);
		if (tokenUrl.protocol !== "https:") {
			throw new TemplateUpdateError(
				"registry-token-realm-insecure",
				"Registry token realm must use https",
			);
		}
		if (params.service && !tokenUrl.searchParams.has("service")) {
			tokenUrl.searchParams.set("service", params.service);
		}
		const scope = params.scope || `repository:${ref.repository}:pull`;
		if (scope && !tokenUrl.searchParams.has("scope")) {
			tokenUrl.searchParams.set("scope", scope);
		}
		const tokenHeaders = {
			Accept: "application/json",
			"User-Agent": "hawiyat-template-updater",
		};
		const tokenAuth = basicForTokenEndpoint(ref, tokenUrl);
		if (tokenAuth) tokenHeaders.Authorization = tokenAuth;
		const response = await request(
			tokenUrl.toString(),
			{ headers: tokenHeaders },
			"registry-auth-network-failed",
		);
		if (!response.ok) {
			if (response.status === 429) {
				throw new TemplateUpdateError(
					"registry-rate-limited",
					`Registry rate limit exhausted during token request for ${ref.registry}/${ref.repository} (HTTP 429)`,
				);
			}
			throw new TemplateUpdateError(
				"registry-auth-failed",
				`Registry token request failed with HTTP ${response.status}`,
			);
		}
		let data;
		try {
			data = await response.json();
		} catch {
			throw new TemplateUpdateError(
				"registry-auth-failed",
				"Registry token response was not valid JSON",
			);
		}
		const token = data?.token || data?.access_token;
		if (typeof token !== "string" || token.length === 0) {
			throw new TemplateUpdateError(
				"registry-auth-failed",
				"Registry token response did not include a token",
			);
		}
		return token;
	};

	const authedFetch = async (ref, url, options, errorCode) => {
		const cacheKey = `${ref.registry}|${ref.repository}`;
		const cachedAuth = authCache.get(cacheKey) ?? null;
		const withAuth = (value) => ({
			...options,
			headers: {
				"User-Agent": "hawiyat-template-updater",
				...(options?.headers ?? {}),
				...(value ? { Authorization: value } : {}),
			},
		});
		let response = await request(url, withAuth(cachedAuth), errorCode);
		if (response.status === 401) {
			const challenge =
				response.headers?.get?.("www-authenticate") ?? "";
			let freshAuth = null;
			if (/^Bearer\s+/i.test(challenge)) {
				const token = await fetchToken(ref, challenge);
				freshAuth = `Bearer ${token}`;
			} else if (/^Basic\s+/i.test(challenge)) {
				freshAuth = basicForRegistry(ref);
			} else {
				freshAuth = basicForRegistry(ref);
			}
			if (!freshAuth) {
				throw new TemplateUpdateError(
					"registry-unauthorized",
					`Registry ${ref.registry}/${ref.repository} requires credentials (HTTP 401)`,
				);
			}
			authCache.set(cacheKey, freshAuth);
			response = await request(url, withAuth(freshAuth), errorCode);
		}
		if (!response.ok) {
			if (response.status === 429) {
				throw new TemplateUpdateError(
					"registry-rate-limited",
					`Registry rate limit exhausted for ${ref.registry}/${ref.repository} (HTTP 429)`,
				);
			}
			throw new TemplateUpdateError(
				errorCode,
				`Registry request returned HTTP ${response.status}`,
			);
		}
		return response;
	};

	const fetchTags = async (ref) => {
		const tags = [];
		const seenUrls = new Set();
		let url = `${ref.apiBase}/v2/${ref.repository}/tags/list?n=1000`;
		let pages = 0;
		while (url && pages < maxTagPages) {
			if (seenUrls.has(url)) break;
			seenUrls.add(url);
			const response = await authedFetch(
				ref,
				url,
				{ headers: { Accept: "application/json" } },
				"registry-tags-failed",
			);
			let data;
			try {
				data = await response.json();
			} catch {
				throw new TemplateUpdateError(
					"registry-invalid-response",
					"Registry tags response was not valid JSON",
				);
			}
			if (data === null || !isPlainObject(data) || !("tags" in data)) {
				throw new TemplateUpdateError(
					"registry-invalid-response",
					"Registry tags response did not include tags",
				);
			}
			if (Array.isArray(data.tags)) {
				for (const tag of data.tags) {
					if (typeof tag === "string") tags.push(tag);
				}
			} else if (data.tags !== null) {
				throw new TemplateUpdateError(
					"registry-invalid-response",
					"Registry tags list was not an array",
				);
			}
			url = parseNextLink(response.headers?.get?.("link"), ref.apiBase);
			pages += 1;
		}
		return tags;
	};

	const listTags = (ref) => {
		const cacheKey = `${ref.apiBase}|${ref.repository}`;
		const cached = tagsCache.get(cacheKey);
		if (cached) return cached;
		const promise = fetchTags(ref).catch((error) => {
			tagsCache.delete(cacheKey);
			throw error;
		});
		tagsCache.set(cacheKey, promise);
		return promise;
	};

	const fetchDockerHubApiDigest = async (ref, tag) => {
		const url = `https://hub.docker.com/v2/repositories/${ref.repository}/tags/${encodeURIComponent(tag)}`;
		const response = await request(
			url,
			{ headers: { Accept: "application/json" } },
			"registry-manifest-failed",
		);
		if (!response.ok) {
			if (response.status === 429) {
				throw new TemplateUpdateError(
					"registry-rate-limited",
					`Registry rate limit exhausted for Docker Hub API ${ref.repository}:${tag} (HTTP 429)`,
				);
			}
			throw new TemplateUpdateError(
				"registry-manifest-failed",
				`Docker Hub API request returned HTTP ${response.status} for ${ref.repository}:${tag}`,
			);
		}
		let data;
		try {
			data = await response.json();
		} catch {
			throw new TemplateUpdateError(
				"registry-invalid-response",
				`Docker Hub API returned invalid JSON for ${ref.repository}:${tag}`,
			);
		}
		const digest =
			typeof data?.digest === "string" ? data.digest.trim().toLowerCase() : "";
		if (isSafeDigest(digest)) return digest;
		// Legacy single-platform tags expose their manifest digest through images.
		const images = Array.isArray(data?.images) ? data.images : [];
		if (images.length === 1) {
			const singleDigest =
				typeof images[0]?.digest === "string"
					? images[0].digest.trim().toLowerCase()
					: "";
			if (isSafeDigest(singleDigest)) return singleDigest;
		}
		// Multi-platform tags can omit the manifest-list digest in the Hub API;
		// Google's public Docker Hub mirror returns the same digest header.
		if (images.length > 1) {
			const mirrorUrl = `https://mirror.gcr.io/v2/${ref.repository}/manifests/${encodeURIComponent(tag)}`;
			const mirrorRes = await request(
				mirrorUrl,
				{ method: "HEAD", headers: { Accept: MANIFEST_ACCEPT } },
				"registry-manifest-failed",
			);
			if (mirrorRes.ok) {
				const mirrorDigest = mirrorRes.headers
					?.get?.("docker-content-digest")
					?.trim()
					?.toLowerCase();
				if (isSafeDigest(mirrorDigest)) return mirrorDigest;
			}
		}
		throw new TemplateUpdateError(
			"invalid-registry-digest",
			`Docker Hub API returned an invalid digest for ${ref.repository}:${tag}`,
		);
	};

	const fetchDigest = async (ref, tag) => {
		if (!isSafeTag(tag)) {
			throw new TemplateUpdateError("invalid-tag", `Invalid image tag: ${tag}`);
		}
		const url = `${ref.apiBase}/v2/${ref.repository}/manifests/${encodeURIComponent(tag)}`;
		let response;
		try {
			response = await authedFetch(
				ref,
				url,
				{ headers: { Accept: MANIFEST_ACCEPT } },
				"registry-manifest-failed",
			);
		} catch (error) {
			// Anonymous Docker Hub manifest pulls are rate limited separately from
			// the tag API; the public Hub API exposes the same tag digest.
			if (
				error instanceof TemplateUpdateError &&
				error.code === "registry-rate-limited" &&
				isDockerHub(ref.registry)
			) {
				return fetchDockerHubApiDigest(ref, tag);
			}
			throw error;
		}
		let digest = response.headers
			?.get?.("docker-content-digest")
			?.trim()
			?.toLowerCase();
		if (!digest) {
			const bytes = new Uint8Array(await response.arrayBuffer());
			digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
		}
		if (!isSafeDigest(digest)) {
			throw new TemplateUpdateError(
				"invalid-registry-digest",
				`Registry returned an invalid digest for ${ref.repository}:${tag}`,
			);
		}
		return digest;
	};

	const resolveDigest = (ref, tag) => {
		const cacheKey = `${ref.apiBase}|${ref.repository}@${tag}`;
		const cached = digestCache.get(cacheKey);
		if (cached) return cached;
		const promise = fetchDigest(ref, tag).catch((error) => {
			digestCache.delete(cacheKey);
			throw error;
		});
		digestCache.set(cacheKey, promise);
		return promise;
	};

	const resolveLatestStable = async (repository, currentTag) => {
		const ref = parseRegistryReference(repository);
		const tags = await listTags(ref);
		let selected;
		try {
			selected = selectLatestStableTag(tags, currentTag);
		} catch (error) {
			if (
				!(error instanceof TemplateUpdateError) ||
				error.code !== "ambiguous-tags"
			) {
				throw error;
			}
			const tied = Array.isArray(error.details?.tags)
				? error.details.tags.filter(isSafeTag)
				: [];
			if (tied.length < 2) throw error;
			const digests = await Promise.all(
				tied.map((tag) => resolveDigest(ref, tag)),
			);
			if (new Set(digests).size !== 1) throw error;
			const preferredTag = preferAliasTag(tied, currentTag);
			const preferred = preferredTag
				? parseVersionTag(preferredTag)
				: null;
			if (!preferred) throw error;
			const currentParsed =
				typeof currentTag === "string" && currentTag.length > 0
					? parseVersionTag(currentTag)
					: null;
			if (
				currentParsed &&
				compareVersionTuples(preferred.version, currentParsed.version) <= 0
			) {
				throw error;
			}
			selected = {
				tag: preferred.tag,
				version: preferred.version,
				variant: preferred.variant,
				isCurrent: false,
			};
		}
		const digest = await resolveDigest(ref, selected.tag);
		return {
			tag: selected.tag,
			digest,
			variant: selected.variant,
			isCurrent: selected.isCurrent,
		};
	};

	return { listTags, resolveDigest, resolveLatestStable };
};

export const mapWithConcurrency = async (items, concurrency, mapper) => {
	const results = new Array(items.length);
	let nextIndex = 0;
	const requested =
		Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 1;
	const workers = Array.from(
		{ length: Math.min(items.length, requested) },
		async () => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= items.length) return;
				results[index] = await mapper(items[index], index);
			}
		},
	);
	await Promise.all(workers);
	return results;
};

const createEmptyResult = (template) => ({
	id: template?.id ?? "unknown",
	action: "unchanged",
	changed: false,
	changes: [],
	warnings: [],
	errors: [],
	skippedReason: null,
	candidates: null,
	oldRef: null,
	newRef: null,
	status: null,
	githubStatus: null,
	githubErrorCode: null,
	updatedTemplate: null,
	composeUpdate: null,
});

const finalizeResult = (result, original) => {
	if (
		result.updatedTemplate &&
		isDeepStrictEqual(result.updatedTemplate, original)
	) {
		result.updatedTemplate = null;
	}
	result.changed =
		Boolean(result.updatedTemplate) ||
		Boolean(result.composeUpdate) ||
		result.changes.length > 0;
	if (!result.changed && result.changes.length > 0) result.changes = [];
	if (result.skippedReason) {
		result.action = "skipped";
	} else if (result.changed) {
		result.action = "updated";
	} else if (result.errors.length > 0) {
		result.action = "error";
	} else {
		result.action = "unchanged";
	}
};

const composeConfigForValidation = (images) =>
	Object.fromEntries(
		Object.entries(images).map(([service, image]) => [service, { image }]),
	);

export const resolveBlueprintFile = (blueprintsRoot, id, filename) => {
	if (!isSafeTemplateId(id)) {
		throw new TemplateUpdateError(
			"invalid-template-id",
			`Invalid template id: ${String(id)}`,
		);
	}
	if (
		typeof filename !== "string" ||
		filename.length === 0 ||
		filename.includes("/") ||
		filename.includes("\\") ||
		filename.includes("..")
	) {
		throw new TemplateUpdateError(
			"invalid-blueprint-filename",
			`Invalid blueprint filename: ${String(filename)}`,
		);
	}
	const root = path.resolve(blueprintsRoot);
	const dir = path.resolve(root, id);
	const relativeDir = path.relative(root, dir);
	if (
		!relativeDir ||
		relativeDir !== id ||
		path.isAbsolute(relativeDir) ||
		relativeDir.startsWith("..")
	) {
		throw new TemplateUpdateError(
			"blueprint-path-escape",
			`Template id ${id} resolves outside the blueprints directory`,
		);
	}
	const target = path.resolve(dir, filename);
	const relativeTarget = path.relative(root, target);
	if (
		path.isAbsolute(relativeTarget) ||
		relativeTarget.startsWith("..") ||
		!relativeTarget.startsWith(`${id}${path.sep}`)
	) {
		throw new TemplateUpdateError(
			"blueprint-path-escape",
			`Blueprint path for ${id}/${filename} resolves outside the blueprints directory`,
		);
	}
	return target;
};

const readCompose = (blueprintsRoot, id) => {
	const composePath = resolveBlueprintFile(
		blueprintsRoot,
		id,
		"docker-compose.yml",
	);
	try {
		return readFileSync(composePath, "utf8");
	} catch (error) {
		throw new TemplateUpdateError(
			"compose-read-failed",
			`Could not read blueprints/${id}/docker-compose.yml: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
};

const computeImageUpdate = async (template, ctx) => {
	const appImage = template.appImage;
	if (
		!isPlainObject(appImage) ||
		!isSafeServiceName(appImage.service) ||
		!isSafeRepository(appImage.repository) ||
		!isSafeTag(appImage.tag) ||
		!isSafeDigest(appImage.digest)
	) {
		throw new TemplateUpdateError(
			"invalid-app-image",
			`Template ${template.id} has invalid appImage metadata`,
		);
	}
	const composeText = readCompose(ctx.blueprintsRoot, template.id);
	const services = extractComposeServiceImages(composeText);
	if (!Object.hasOwn(services, appImage.service)) {
		throw new TemplateUpdateError(
			"compose-service-missing",
			`services.${appImage.service} is missing from blueprints/${template.id}/docker-compose.yml`,
		);
	}
	const currentImage = services[appImage.service];
	const parsed = parseImageReference(currentImage);
	if (
		!parsed ||
		parsed.repository !== appImage.repository ||
		parsed.tag !== appImage.tag ||
		parsed.digest !== appImage.digest
	) {
		throw new TemplateUpdateError(
			"appimage-compose-mismatch",
			`appImage for ${template.id} does not match services.${appImage.service}.image (${currentImage})`,
		);
	}
	const resolved = await ctx.registryClient.resolveLatestStable(
		appImage.repository,
		appImage.tag,
	);
	const newRef = formatPinnedImage(
		appImage.repository,
		resolved.tag,
		resolved.digest,
	);
	const next = structuredClone(template);
	next.appImage = {
		...appImage,
		tag: resolved.tag,
		digest: resolved.digest,
	};
	const newVersions = buildVersionHistory(
		template.versions,
		{ tag: appImage.tag, digest: appImage.digest },
		{ tag: resolved.tag, digest: resolved.digest },
	);
	next.versions = newVersions;
	next.version = resolved.tag;

	const changes = [];
	if (
		appImage.tag !== resolved.tag ||
		appImage.digest !== resolved.digest
	) {
		changes.push(
			`appImage ${appImage.tag}@${appImage.digest} -> ${resolved.tag}@${resolved.digest}`,
		);
	}
	if (!isDeepStrictEqual(template.versions, newVersions)) {
		changes.push(
			template.versions === undefined
				? "versions initialized"
				: "versions updated",
		);
	}
	if (template.version !== resolved.tag) {
		changes.push(`version ${template.version} -> ${resolved.tag}`);
	}
	let composeUpdate = null;
	if (currentImage !== newRef) {
		const content = rewriteComposeServiceImage(
			composeText,
			appImage.service,
			newRef,
		);
		composeUpdate = { id: template.id, content };
		changes.push(`services.${appImage.service}.image -> ${newRef}`);
	}
	const generatedErrors = validateOptionalMetaFields(next, template.id);
	const updatedServices = composeUpdate
		? extractComposeServiceImages(composeUpdate.content)
		: services;
	generatedErrors.push(
		...validateAppImageInCompose(
			next.appImage,
			composeConfigForValidation(updatedServices),
			template.id,
		),
	);
	if (generatedErrors.length > 0) {
		throw new TemplateUpdateError(
			"generated-meta-invalid",
			generatedErrors.join("; "),
		);
	}
	if (isDeepStrictEqual(next, template) && !composeUpdate) {
		return { template: next, composeUpdate: null, changes: [] };
	}
	return {
		template: next,
		composeUpdate,
		changes,
		oldRef: `${appImage.tag}@${appImage.digest}`,
		newRef: `${resolved.tag}@${resolved.digest}`,
	};
};

const computeBackfillUpdate = async (
	template,
	ctx,
	candidate,
	composeText,
) => {
	const { service, image, parsed } = candidate;
	const resolved = await ctx.registryClient.resolveLatestStable(
		parsed.repository,
		parsed.tag,
	);
	const newRef = formatPinnedImage(
		parsed.repository,
		resolved.tag,
		resolved.digest,
	);
	const previousPinned =
		parsed.tag &&
		isSafeTag(parsed.tag) &&
		parsed.digest &&
		isSafeDigest(parsed.digest)
			? { tag: parsed.tag, digest: parsed.digest }
			: null;
	const newVersions = buildVersionHistory(template.versions, previousPinned, {
		tag: resolved.tag,
		digest: resolved.digest,
	});
	const next = structuredClone(template);
	next.appImage = {
		service,
		repository: parsed.repository,
		tag: resolved.tag,
		digest: resolved.digest,
	};
	next.version = resolved.tag;
	next.versions = newVersions;
	const changes = [`appImage backfilled for services.${service}`];
	if (template.version !== resolved.tag) {
		changes.push(`version ${template.version} -> ${resolved.tag}`);
	}
	if (!isDeepStrictEqual(template.versions, newVersions)) {
		changes.push(
			template.versions === undefined ? "versions initialized" : "versions updated",
		);
	}
	let composeUpdate = null;
	if (image !== newRef) {
		const content = rewriteComposeServiceImage(composeText, service, newRef);
		composeUpdate = { id: template.id, content };
		changes.push(`services.${service}.image -> ${newRef}`);
	}
	const generatedErrors = validateOptionalMetaFields(next, template.id);
	const updatedServices = composeUpdate
		? extractComposeServiceImages(composeUpdate.content)
		: extractComposeServiceImages(composeText);
	generatedErrors.push(
		...validateAppImageInCompose(
			next.appImage,
			composeConfigForValidation(updatedServices),
			template.id,
		),
	);
	if (generatedErrors.length > 0) {
		throw new TemplateUpdateError(
			"generated-meta-invalid",
			generatedErrors.join("; "),
		);
	}
	return { template: next, composeUpdate, changes };
};

const BACKFILL_UNRESOLVABLE_CODES = new Set([
	"unparseable-current-tag",
	"no-stable-tags",
	"ambiguous-tags",
	"registry-auth-failed",
	"registry-tags-failed",
	"registry-unauthorized",
	"invalid-registry-digest",
]);

const computeStatusUpdate = async (template, ctx) => {
	const next = structuredClone(template);
	if (ctx.mode === "set-status") {
		if (!STATUS_OVERRIDES.includes(ctx.statusOverride)) {
			throw new TemplateUpdateError(
				"invalid-status-override",
				`statusOverride must be one of ${STATUS_OVERRIDES.join(", ")}`,
			);
		}
		next.statusOverride = ctx.statusOverride;
	}
	// Preserve a manually-set status that has no GitHub-derived state yet by
	// making the manual choice explicit as statusOverride.
	if (
		ctx.mode !== "set-status" &&
		template.status !== undefined &&
		typeof template.githubArchived !== "boolean" &&
		(template.statusOverride === undefined ||
			template.statusOverride === "auto")
	) {
		next.statusOverride = template.status;
	}
	const warnings = [];
	const override = next.statusOverride ?? "auto";
	const repo = parseGitHubRepoUrl(template.links?.github);
	let githubChecked = false;
	let githubErrorCode = null;
	let archivedResult = null;
	if (repo) {
		try {
			const result = await ctx.githubClient.checkArchived(template.links.github);
			archivedResult = result.archived === true;
			githubChecked = true;
		} catch (error) {
			const normalized = normalizeError(error);
			githubErrorCode = normalized.code;
			warnings.push({
				code: normalized.code,
				message: `GitHub status check failed for ${repo.fullName}: ${normalized.message}`,
			});
		}
	} else if (ctx.mode === "set-status") {
		warnings.push({
			code: "github-link-missing",
			message:
				"Template has no valid GitHub repository link; skipped GitHub archived check",
		});
	}

	const nextArchived =
		typeof archivedResult === "boolean"
			? archivedResult
			: typeof template.githubArchived === "boolean"
				? template.githubArchived
				: undefined;
	let nextStatus = template.status;
	if (override !== "auto") {
		nextStatus = override;
	} else if (typeof nextArchived === "boolean") {
		nextStatus = deriveEffectiveStatus("auto", nextArchived);
	}

	const archivedChanged =
		nextArchived !== undefined && template.githubArchived !== nextArchived;
	const statusChanged =
		nextStatus !== undefined && template.status !== nextStatus;
	if (archivedChanged) next.githubArchived = nextArchived;
	if (nextStatus !== undefined && statusChanged) next.status = nextStatus;
	if (githubChecked && (archivedChanged || statusChanged)) {
		next.statusCheckedAt = ctx.nowIso;
	}

	const generatedErrors = validateOptionalMetaFields(next, template.id);
	if (generatedErrors.length > 0) {
		throw new TemplateUpdateError(
			"generated-status-invalid",
			generatedErrors.join("; "),
		);
	}
	const changes = [];
	if (template.statusOverride !== next.statusOverride) {
		changes.push(
			`statusOverride ${template.statusOverride ?? "unset"} -> ${next.statusOverride}`,
		);
	}
	if (template.githubArchived !== next.githubArchived) {
		changes.push(`githubArchived -> ${String(next.githubArchived)}`);
	}
	if (template.statusCheckedAt !== next.statusCheckedAt) {
		changes.push("statusCheckedAt updated");
	}
	if (template.status !== next.status) {
		changes.push(
			`status ${template.status ?? "unset"} -> ${next.status ?? "unset"}`,
		);
	}
	return {
		template: next,
		warnings,
		changes,
		githubChecked,
		githubStatus: githubChecked
			? "ok"
			: repo
				? "failed"
				: "skipped",
		githubErrorCode,
		status: next.status ?? null,
	};
};

const applyStatusToResult = async (result, baseTemplate, ctx) => {
	try {
		const statusResult = await computeStatusUpdate(baseTemplate, ctx);
		result.warnings.push(...statusResult.warnings);
		result.githubStatus = statusResult.githubStatus;
		result.githubErrorCode = statusResult.githubErrorCode ?? null;
		if (statusResult.changes.length > 0) {
			result.changes.push(...statusResult.changes);
			result.status = statusResult.status;
			return statusResult.template;
		}
		result.status = statusResult.status ?? baseTemplate.status ?? null;
		return baseTemplate;
	} catch (error) {
		result.errors.push(normalizeError(error));
		return baseTemplate;
	}
};

const processTemplate = async (template, ctx) => {
	const result = createEmptyResult(template);
	if (!isPlainObject(template)) {
		result.errors.push({
			code: "invalid-meta-entry",
			message: "Template entry must be an object",
		});
		result.action = "error";
		return result;
	}

	if (ctx.mode === "set-status") {
		let next = structuredClone(template);
		try {
			const statusResult = await computeStatusUpdate(template, ctx);
			result.warnings.push(...statusResult.warnings);
			result.githubStatus = statusResult.githubStatus;
			result.githubErrorCode = statusResult.githubErrorCode ?? null;
			if (statusResult.changes.length > 0) {
				next = statusResult.template;
				result.changes.push(...statusResult.changes);
				result.updatedTemplate = next;
				result.status = statusResult.status;
			} else {
				result.status = statusResult.status ?? template.status ?? null;
			}
		} catch (error) {
			result.errors.push(normalizeError(error));
		}
		finalizeResult(result, template);
		return result;
	}

	if (ctx.mode === "backfill-app-image") {
		if (template.appImage !== undefined) {
			result.skippedReason = "already-has-app-image";
			finalizeResult(result, template);
			return result;
		}
		let composeText;
		let candidate;
		try {
			composeText = readCompose(ctx.blueprintsRoot, template.id);
			candidate = inferPrimaryAppImageCandidate(template, composeText);
		} catch (error) {
			result.errors.push(normalizeError(error));
			finalizeResult(result, template);
			return result;
		}
		if (candidate.status !== "ok") {
			result.skippedReason = `ambiguous:${candidate.reason}`;
			result.candidates = candidate.candidates;
			finalizeResult(result, template);
			return result;
		}
		let current = template;
		try {
			const backfill = await computeBackfillUpdate(
				template,
				ctx,
				candidate,
				composeText,
			);
			current = backfill.template;
			result.composeUpdate = backfill.composeUpdate;
			result.changes.push(...backfill.changes);
			result.oldRef = candidate.image;
			const appImage = backfill.template.appImage;
			result.newRef = formatPinnedImage(
				appImage.repository,
				appImage.tag,
				appImage.digest,
			);
		} catch (error) {
			const normalized = normalizeError(error);
			if (BACKFILL_UNRESOLVABLE_CODES.has(normalized.code)) {
				result.skippedReason = `unresolvable:${normalized.code}`;
				result.warnings.push({
					code: normalized.code,
					message: normalized.message,
				});
			} else {
				result.errors.push(normalized);
			}
			finalizeResult(result, template);
			return result;
		}
		current = await applyStatusToResult(result, current, ctx);
		if (!isDeepStrictEqual(current, template)) {
			result.updatedTemplate = current;
		}
		if (result.updatedTemplate) {
			result.status = current.status ?? result.status ?? null;
		}
		finalizeResult(result, template);
		return result;
	}

	// update-all
	let current = structuredClone(template);
	if (template.appImage !== undefined) {
		try {
			const imageResult = await computeImageUpdate(template, ctx);
			current = imageResult.template;
			result.composeUpdate = imageResult.composeUpdate;
			result.changes.push(...imageResult.changes);
			result.oldRef = imageResult.oldRef ?? null;
			result.newRef = imageResult.newRef ?? null;
		} catch (error) {
			result.errors.push(normalizeError(error));
			current = structuredClone(template);
		}
	}
	current = await applyStatusToResult(result, current, ctx);
	if (!isDeepStrictEqual(current, template)) {
		result.updatedTemplate = current;
	}
	result.status = current.status ?? result.status ?? null;
	finalizeResult(result, template);
	return result;
};

const defaultExecGit = (args, options = {}) =>
	execFileSync("git", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		...options,
	});

const ensureSafeBranch = (execGit, repoRoot) => {
	const branch = String(
		execGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot }) ?? "",
	).trim();
	if (!branch || branch === "main" || branch === "master" || branch === "HEAD") {
		throw new TemplateUpdateError(
			"refuse-main-commit",
			`Refusing to create template update commits on branch ${branch || "unknown"}`,
		);
	}
	return branch;
};

const applyResults = (
	meta,
	results,
	{
		metaPath,
		blueprintsRoot,
		repoRoot,
		batchSize,
		commitBatches,
		commitMessage,
		execGit,
		dryRun,
	},
) => {
	const changedResults = results.filter(
		(result) => result.updatedTemplate || result.composeUpdate,
	);
	if (dryRun || changedResults.length === 0) {
		return { appliedBatches: 0, commits: 0, changedCount: changedResults.length };
	}
	if (commitBatches) ensureSafeBranch(execGit, repoRoot);
	const metaIndexById = new Map(
		meta.map((template, index) => [template?.id, index]),
	);
	const totalChunks = Math.max(1, Math.ceil(results.length / batchSize));
	let appliedBatches = 0;
	let commits = 0;
	const metaRelative = path.relative(repoRoot, metaPath).replaceAll("\\", "/");
	const blueprintsRelative = path
		.relative(repoRoot, blueprintsRoot)
		.replaceAll("\\", "/");
	for (let offset = 0; offset < results.length; offset += batchSize) {
		const chunkIndex = Math.floor(offset / batchSize);
		const chunk = results.slice(offset, offset + batchSize);
		const chunkChanges = chunk.filter(
			(result) => result.updatedTemplate || result.composeUpdate,
		);
		if (chunkChanges.length === 0) continue;
		for (const result of chunkChanges) {
			if (result.updatedTemplate) {
				const index = metaIndexById.get(result.id);
				if (index === undefined) {
					throw new TemplateUpdateError(
						"template-index-missing",
						`Template ${result.id} disappeared from meta.json`,
					);
				}
				meta[index] = result.updatedTemplate;
			}
			if (result.composeUpdate) {
				const composePath = resolveBlueprintFile(
					blueprintsRoot,
					result.id,
					"docker-compose.yml",
				);
				writeFileSync(composePath, result.composeUpdate.content, "utf8");
			}
		}
		writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
		appliedBatches += 1;
		if (commitBatches) {
			execGit(
				["add", "--", metaRelative || "meta.json", blueprintsRelative || "blueprints"],
				{ cwd: repoRoot },
			);
			const status = String(
				execGit(["status", "--porcelain"], { cwd: repoRoot }) ?? "",
			).trim();
			if (status.length > 0) {
				const message =
					totalChunks > 1
						? `${commitMessage} (batch ${chunkIndex + 1}/${totalChunks})`
						: commitMessage;
				execGit(["commit", "-m", message], { cwd: repoRoot });
				commits += 1;
			}
		}
	}
	return { appliedBatches, commits, changedCount: changedResults.length };
};

export const runTemplateUpdate = async (options = {}) => {
	const {
		mode = "update-all",
		templateId = null,
		statusOverride = null,
		repoRoot = null,
		metaPath = null,
		blueprintsRoot = null,
		fetchImpl = globalThis.fetch,
		githubToken = null,
		now = new Date(),
		concurrency = DEFAULT_CONCURRENCY,
		timeoutMs = DEFAULT_TIMEOUT_MS,
		retries = DEFAULT_RETRIES,
		dryRun = false,
		batchSize = DEFAULT_BATCH_SIZE,
		commitBatches = false,
		commitMessage = DEFAULT_COMMIT_MESSAGE,
		execGit = defaultExecGit,
		registryClient = null,
		githubClient = null,
		dockerHubUsername = null,
		dockerHubToken = null,
		registryUsername = null,
		registryToken = null,
		registryHost = null,
	} = options;

	if (!MODES.includes(mode)) {
		throw new TemplateUpdateError(
			"invalid-mode",
			`mode must be one of ${MODES.join(", ")}`,
		);
	}
	if (!Number.isInteger(concurrency) || concurrency <= 0) {
		throw new TemplateUpdateError(
			"invalid-concurrency",
			"concurrency must be a positive integer",
		);
	}
	if (!Number.isInteger(batchSize) || batchSize <= 0) {
		throw new TemplateUpdateError(
			"invalid-batch-size",
			"batchSize must be a positive integer",
		);
	}
	if (!Number.isInteger(retries) || retries < 0) {
		throw new TemplateUpdateError(
			"invalid-retries",
			"retries must be a non-negative integer",
		);
	}
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
		throw new TemplateUpdateError(
			"invalid-timeout",
			"timeoutMs must be a positive integer",
		);
	}
	const nowDate = now instanceof Date ? now : new Date(now);
	if (!Number.isFinite(nowDate.getTime())) {
		throw new TemplateUpdateError("invalid-now", "now must be a valid date");
	}
	const nowIso = nowDate.toISOString();
	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const resolvedRepoRoot =
		repoRoot ?? (metaPath ? path.dirname(metaPath) : path.resolve(scriptDir, "../.."));
	const resolvedMetaPath = metaPath ?? path.join(resolvedRepoRoot, "meta.json");
	const resolvedBlueprintsRoot =
		blueprintsRoot ?? path.join(resolvedRepoRoot, "blueprints");

	let metaText;
	try {
		metaText = readFileSync(resolvedMetaPath, "utf8");
	} catch (error) {
		throw new TemplateUpdateError(
			"meta-read-failed",
			`Could not read ${resolvedMetaPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let meta;
	try {
		meta = JSON.parse(metaText);
	} catch (error) {
		throw new TemplateUpdateError(
			"meta-invalid",
			`meta.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!Array.isArray(meta)) {
		throw new TemplateUpdateError("meta-invalid", "meta.json must be an array");
	}
	const seenTemplateIds = new Set();
	for (const [index, template] of meta.entries()) {
		if (!isPlainObject(template)) {
			throw new TemplateUpdateError(
				"invalid-template-id",
				`meta[${index}] must be an object with a safe id`,
			);
		}
		if (!isSafeTemplateId(template.id)) {
			throw new TemplateUpdateError(
				"invalid-template-id",
				`meta[${index}] has an invalid template id: ${String(template.id)}`,
			);
		}
		if (seenTemplateIds.has(template.id)) {
			throw new TemplateUpdateError(
				"duplicate-template-id",
				`Duplicate template id in meta.json: ${template.id}`,
			);
		}
		seenTemplateIds.add(template.id);
	}

	if (mode === "set-status") {
		if (typeof templateId !== "string" || templateId.length === 0) {
			throw new TemplateUpdateError(
				"missing-template-id",
				"set-status requires templateId",
			);
		}
		if (!STATUS_OVERRIDES.includes(statusOverride)) {
			throw new TemplateUpdateError(
				"invalid-status-override",
				`statusOverride must be one of ${STATUS_OVERRIDES.join(", ")}`,
			);
		}
	}

	let scopedTemplates = meta;
	if (typeof templateId === "string" && templateId.length > 0) {
		scopedTemplates = meta.filter((template) => template?.id === templateId);
		if (scopedTemplates.length === 0) {
			throw new TemplateUpdateError(
				"template-not-found",
				`Template ${templateId} was not found in meta.json`,
			);
		}
		if (scopedTemplates.length > 1) {
			throw new TemplateUpdateError(
				"duplicate-template-id",
				`Template id ${templateId} appears more than once in meta.json`,
			);
		}
	}

	const resolvedRegistryClient =
		registryClient ||
		createRegistryClient({
			fetchImpl,
			timeoutMs,
			retries,
			dockerHubUsername,
			dockerHubToken,
			registryUsername,
			registryToken,
			registryHost,
		});
	const resolvedGithubClient =
		githubClient || createGitHubClient({ fetchImpl, token: githubToken, timeoutMs, retries });
	const ctx = {
		mode,
		templateId,
		statusOverride,
		blueprintsRoot: resolvedBlueprintsRoot,
		nowIso,
		registryClient: resolvedRegistryClient,
		githubClient: resolvedGithubClient,
	};

	const results = await mapWithConcurrency(
		scopedTemplates,
		concurrency,
		async (template) => {
			try {
				return await processTemplate(template, ctx);
			} catch (error) {
				const result = createEmptyResult(template);
				result.errors.push(normalizeError(error));
				finalizeResult(result, template);
				return result;
			}
		},
	);

	const applied = applyResults(meta, results, {
		metaPath: resolvedMetaPath,
		blueprintsRoot: resolvedBlueprintsRoot,
		repoRoot: resolvedRepoRoot,
		batchSize,
		commitBatches,
		commitMessage,
		execGit,
		dryRun,
	});

	const githubCheckedResults = results.filter(
		(result) =>
			result.githubStatus === "ok" || result.githubStatus === "failed",
	);
	const githubFailed = githubCheckedResults.filter(
		(result) => result.githubStatus === "failed",
	).length;
	const statusChecks = {
		attempted: githubCheckedResults.length,
		succeeded: githubCheckedResults.length - githubFailed,
		failed: githubFailed,
	};
	const globalErrors = [];
	const githubRateLimited = results.some(
		(result) => result.githubErrorCode === "github-rate-limited",
	);
	const broadGitHubFailure =
		githubRateLimited ||
		(statusChecks.attempted >= 2 &&
			statusChecks.failed / statusChecks.attempted >= 0.5);
	if (broadGitHubFailure) {
		globalErrors.push({
			code: githubRateLimited
				? "github-status-check-rate-limited"
				: "github-status-checks-failed",
			message: `GitHub status checks failed broadly (${statusChecks.failed}/${statusChecks.attempted} failed)${githubRateLimited ? "; rate limit exhausted" : ""}`,
		});
	}
	const templateErrors = results.reduce(
		(total, result) => total + result.errors.length,
		0,
	);
	const totals = {
		scanned: results.length,
		updated: results.filter((result) => result.action === "updated").length,
		unchanged: results.filter((result) => result.action === "unchanged").length,
		skipped: results.filter((result) => result.action === "skipped").length,
		errors: templateErrors + globalErrors.length,
		warnings: results.reduce(
			(total, result) => total + result.warnings.length,
			0,
		),
	};
	return {
		mode,
		templateId: templateId || null,
		statusOverride: statusOverride || null,
		generatedAt: nowIso,
		dryRun,
		applied,
		statusChecks,
		globalErrors,
		totals,
		results,
	};
};

export const renderReport = (report) => {
	const lines = [];
	lines.push("## Template update report");
	lines.push("");
	lines.push(`- Mode: \`${report.mode}\``);
	if (report.templateId) lines.push(`- Template: \`${report.templateId}\``);
	if (report.mode === "set-status" && report.statusOverride) {
		lines.push(`- Status override: \`${report.statusOverride}\``);
	}
	lines.push(`- Generated: ${report.generatedAt}`);
	if (report.dryRun) lines.push("- Dry run: yes (no files written)");
	lines.push(`- Scanned: ${report.totals.scanned}`);
	lines.push(`- Updated: ${report.totals.updated}`);
	lines.push(`- Unchanged: ${report.totals.unchanged}`);
	lines.push(`- Skipped: ${report.totals.skipped}`);
	lines.push(`- Errors: ${report.totals.errors}`);
	lines.push(`- Warnings: ${report.totals.warnings}`);
	if (report.statusChecks) {
		lines.push(
			`- GitHub status checks: ${report.statusChecks.succeeded}/${report.statusChecks.attempted} ok`,
		);
	}
	if (report.applied) {
		lines.push(
			`- Applied batches: ${report.applied.appliedBatches}, commits: ${report.applied.commits}`,
		);
	}
	lines.push("");

	const updated = report.results.filter(
		(result) => result.action === "updated",
	);
	lines.push(`### Updated (${updated.length})`);
	if (updated.length === 0) {
		lines.push("None.");
	} else {
		for (const result of updated) {
			const detail = result.changes.join("; ");
			lines.push(`- \`${result.id}\`: ${detail || "updated"}`);
		}
	}
	lines.push("");

	const skipped = report.results.filter(
		(result) => result.action === "skipped",
	);
	lines.push(`### Skipped (${skipped.length})`);
	if (skipped.length === 0) {
		lines.push("None.");
	} else {
		for (const result of skipped) {
			const candidates =
				Array.isArray(result.candidates) && result.candidates.length > 0
					? ` (candidates: ${result.candidates.join(", ")})`
					: "";
			lines.push(
				`- \`${result.id}\`: ${result.skippedReason ?? "skipped"}${candidates}`,
			);
		}
	}
	lines.push("");

	const errorEntries = [
		...report.results.flatMap((result) =>
			result.errors.map((error) => ({ id: result.id, ...error })),
		),
		...(report.globalErrors ?? []).map((error) => ({
			id: "global",
			...error,
		})),
	];
	lines.push(`### Errors (${errorEntries.length})`);
	if (errorEntries.length === 0) {
		lines.push("None.");
	} else {
		for (const error of errorEntries) {
			lines.push(`- \`${error.id}\`: [${error.code}] ${error.message}`);
		}
	}
	lines.push("");

	const warningEntries = report.results.flatMap((result) =>
		result.warnings.map((warning) => ({ id: result.id, ...warning })),
	);
	lines.push(`### Warnings (${warningEntries.length})`);
	if (warningEntries.length === 0) {
		lines.push("None.");
	} else {
		for (const warning of warningEntries) {
			lines.push(`- \`${warning.id}\`: [${warning.code}] ${warning.message}`);
		}
	}
	return `${lines.join("\n")}\n`;
};

const USAGE = `Usage: node app/scripts/update-templates.mjs [options]

Modes:
  --mode update-all             Update appImage templates and GitHub status (default)
  --mode backfill-app-image     Add appImage metadata to unambiguous legacy templates
  --mode set-status             Set manual statusOverride for one template

Options:
  --template-id <id>            Limit update/backfill to one template, or select for set-status
  --status-override <value>     auto|active|deprecated|archived (required for set-status)
  --meta <path>                 Path to meta.json (default: repo root meta.json)
  --blueprints <path>           Path to blueprints directory (default: repo root blueprints)
  --repo-root <path>            Repository root for git operations
  --concurrency <n>             Maximum concurrent template scans (default ${DEFAULT_CONCURRENCY})
  --timeout-ms <ms>             Per-request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --retries <n>                 Retries for 429/5xx/network errors (default ${DEFAULT_RETRIES})
  --batch-size <n>              Templates per applied/commit batch (default ${DEFAULT_BATCH_SIZE})
  --commit-batches[=true|false] Commit each applied batch with git (refuses main/master)
  --commit-message <message>    Commit message prefix
  --dry-run[=true|false]        Scan and report without writing files
  --allow-errors                Exit 0 even when the report contains errors (default: fail)
  --report-file <path>          Write the markdown report to a file
  --help                        Show this help

Optional registry credential environment variables:
  DOCKERHUB_USERNAME + DOCKERHUB_TOKEN   Docker Hub Basic auth only over HTTPS to auth.docker.io
                                          (and Docker Hub registry Basic challenge fallback on registry-1.docker.io)
  REGISTRY_HOST                          Required explicit host allowlist for generic credentials
                                          (comma-separated exact registry hosts; Docker Hub/GHCR are denied)
  REGISTRY_USERNAME + REGISTRY_TOKEN     Generic registry credentials; sent only over HTTPS token/Basic
                                          calls when upstream registry equals REGISTRY_HOST

Optional environment aliases: MODE, TEMPLATE_ID, STATUS_OVERRIDE, GITHUB_TOKEN/GH_TOKEN,
META_PATH, BLUEPRINTS_ROOT, REPO_ROOT, CONCURRENCY, TIMEOUT_MS, RETRIES, BATCH_SIZE,
COMMIT_BATCHES, COMMIT_MESSAGE, DRY_RUN, ALLOW_ERRORS.
`;

export const parseArgs = (argv) => {
	const parsed = {};
	const valueFlags = {
		"--mode": "mode",
		"--template-id": "templateId",
		"--status-override": "statusOverride",
		"--meta": "meta",
		"--blueprints": "blueprints",
		"--repo-root": "repoRoot",
		"--concurrency": "concurrency",
		"--timeout-ms": "timeoutMs",
		"--retries": "retries",
		"--batch-size": "batchSize",
		"--commit-message": "commitMessage",
		"--report-file": "reportFile",
	};
	const booleanFlags = {
		"--commit-batches": "commitBatches",
		"--dry-run": "dryRun",
		"--allow-errors": "allowErrors",
		"--help": "help",
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const equalsIndex = arg.indexOf("=");
		const flag = equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
		const inlineValue =
			equalsIndex === -1 ? undefined : arg.slice(equalsIndex + 1);
		if (Object.hasOwn(booleanFlags, flag)) {
			const key = booleanFlags[flag];
			if (inlineValue === undefined) {
				parsed[key] = true;
			} else {
				const normalized = inlineValue.trim().toLowerCase();
				if (["true", "1", "yes"].includes(normalized)) {
					parsed[key] = true;
				} else if (["false", "0", "no"].includes(normalized)) {
					parsed[key] = false;
				} else {
					throw new TemplateUpdateError(
						"invalid-argument",
						`${flag} expects true or false`,
					);
				}
			}
			continue;
		}
		if (Object.hasOwn(valueFlags, flag)) {
			const value = inlineValue ?? argv[index + 1];
			if (
				value === undefined ||
				(inlineValue === undefined && value.startsWith("--"))
			) {
				throw new TemplateUpdateError(
					"invalid-argument",
					`${flag} requires a value`,
				);
			}
			if (inlineValue === undefined) index += 1;
			parsed[valueFlags[flag]] = value;
			continue;
		}
		throw new TemplateUpdateError("invalid-argument", `Unknown argument: ${arg}`);
	}
	return parsed;
};

const parseIntegerArg = (name, value, fallback, { min }) => {
	if (value === undefined) return fallback;
	const number = Number(value);
	if (
		typeof value === "string" &&
		value.trim() === ""
	) {
		throw new TemplateUpdateError("invalid-argument", `${name} must be an integer`);
	}
	if (!Number.isInteger(number) || number < min) {
		throw new TemplateUpdateError(
			"invalid-argument",
			`${name} must be an integer >= ${min}`,
		);
	}
	return number;
};

export const cliMain = async (
	argv = process.argv.slice(2),
	env = process.env,
	deps = {},
) => {
	const runUpdate = deps.runTemplateUpdate ?? runTemplateUpdate;
	const stdout = deps.stdout ?? process.stdout;
	const args = parseArgs(argv);
	if (args.help) {
		stdout.write(USAGE);
		return 0;
	}
	const mode = args.mode ?? env.MODE ?? "update-all";
	const report = await runUpdate({
		mode,
		templateId: args.templateId ?? env.TEMPLATE_ID ?? null,
		statusOverride: args.statusOverride ?? env.STATUS_OVERRIDE ?? null,
		metaPath: args.meta ?? env.META_PATH ?? null,
		blueprintsRoot: args.blueprints ?? env.BLUEPRINTS_ROOT ?? null,
		repoRoot: args.repoRoot ?? env.REPO_ROOT ?? null,
		githubToken: env.GITHUB_TOKEN || env.GH_TOKEN || null,
		dockerHubUsername: env.DOCKERHUB_USERNAME || null,
		dockerHubToken: env.DOCKERHUB_TOKEN || null,
		registryUsername: env.REGISTRY_USERNAME || null,
		registryToken: env.REGISTRY_TOKEN || null,
		registryHost: env.REGISTRY_HOST || null,
		concurrency: parseIntegerArg(
			"--concurrency",
			args.concurrency ?? env.CONCURRENCY,
			DEFAULT_CONCURRENCY,
			{ min: 1 },
		),
		timeoutMs: parseIntegerArg(
			"--timeout-ms",
			args.timeoutMs ?? env.TIMEOUT_MS,
			DEFAULT_TIMEOUT_MS,
			{ min: 1 },
		),
		retries: parseIntegerArg(
			"--retries",
			args.retries ?? env.RETRIES,
			DEFAULT_RETRIES,
			{ min: 0 },
		),
		batchSize: parseIntegerArg(
			"--batch-size",
			args.batchSize ?? env.BATCH_SIZE,
			DEFAULT_BATCH_SIZE,
			{ min: 1 },
		),
		commitBatches:
			args.commitBatches !== undefined
				? args.commitBatches
				: env.COMMIT_BATCHES === "true",
		commitMessage:
			args.commitMessage ?? env.COMMIT_MESSAGE ?? DEFAULT_COMMIT_MESSAGE,
		dryRun:
			args.dryRun !== undefined ? args.dryRun : env.DRY_RUN === "true",
	});
	const markdown = renderReport(report);
	if (args.reportFile) {
		mkdirSync(path.dirname(path.resolve(args.reportFile)), { recursive: true });
		writeFileSync(args.reportFile, markdown, "utf8");
	}
	stdout.write(markdown);
	const allowErrors =
		args.allowErrors !== undefined
			? args.allowErrors
			: env.ALLOW_ERRORS === "true";
	if (report.totals.errors > 0 && !allowErrors) return 1;
	return 0;
};

const isMainModule =
	typeof process.argv[1] === "string" &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
	cliMain().then(
		(code) => {
			if (code !== 0) process.exitCode = code;
		},
		(error) => {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`update-templates: ${message}`);
			process.exitCode = 1;
		},
	);
}
