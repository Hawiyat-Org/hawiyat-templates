import assert from "node:assert/strict";
import { test } from "node:test";

import {
	deriveEffectiveStatus,
	formatPinnedImage,
	parseImageReference,
	validateAppImageInCompose,
	validateOptionalMetaFields,
} from "./meta-schema.mjs";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

const baseTemplate = () => ({
	id: "demo",
	name: "Demo",
	version: "1.2.3",
	description: "Demo template",
	logo: "logo.png",
	links: {
		github: "https://github.com/acme/demo",
		website: "https://example.com/",
		docs: "https://example.com/docs",
	},
	tags: ["demo"],
});

const validExtended = () => ({
	...baseTemplate(),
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

test("parseImageReference and formatPinnedImage handle registry, tag, digest", () => {
	assert.deepEqual(parseImageReference("ghcr.io/acme/demo:1.2.3"), {
		repository: "ghcr.io/acme/demo",
		tag: "1.2.3",
		digest: null,
	});
	assert.deepEqual(
		parseImageReference(
			`localhost:5000/acme/demo:1.2.3@${DIGEST_A}`,
		),
		{
			repository: "localhost:5000/acme/demo",
			tag: "1.2.3",
			digest: DIGEST_A,
		},
	);
	assert.deepEqual(parseImageReference("ubuntu"), {
		repository: "ubuntu",
		tag: null,
		digest: null,
	});
	assert.equal(parseImageReference("app:${TAG}"), null);
	assert.equal(parseImageReference("bad image"), null);
	assert.equal(
		formatPinnedImage("ghcr.io/acme/demo", "1.2.3", DIGEST_A),
		`ghcr.io/acme/demo:1.2.3@${DIGEST_A}`,
	);
});

test("legacy template entries remain valid", () => {
	assert.deepEqual(validateOptionalMetaFields(baseTemplate(), "demo"), []);
});

test("valid extended optional fields pass validation", () => {
	assert.deepEqual(validateOptionalMetaFields(validExtended(), "demo"), []);
	const overrideWins = {
		...validExtended(),
		statusOverride: "active",
		status: "active",
		githubArchived: true,
	};
	assert.deepEqual(validateOptionalMetaFields(overrideWins, "demo"), []);
});

test("invalid appImage fields are rejected with length limits", () => {
	const invalidCases = [
		{
			appImage: "nope",
			expected: "appImage must be an object",
		},
		{
			appImage: { service: "demo", repository: "ghcr.io/acme/demo", tag: "1.2.3" },
			expected: "appImage.digest must be a non-empty string",
		},
		{
			appImage: {
				service: "bad service",
				repository: "ghcr.io/acme/demo",
				tag: "1.2.3",
				digest: DIGEST_A,
			},
			expected: "appImage.service must be a safe service name",
		},
		{
			appImage: {
				service: "s".repeat(129),
				repository: "ghcr.io/acme/demo",
				tag: "1.2.3",
				digest: DIGEST_A,
			},
			expected: "appImage.service must be a safe service name",
		},
		{
			appImage: {
				service: "demo",
				repository: "../escape",
				tag: "1.2.3",
				digest: DIGEST_A,
			},
			expected: "appImage.repository must be a safe repository",
		},
		{
			appImage: {
				service: "demo",
				repository: "ghcr.io/acme/demo",
				tag: "t".repeat(129),
				digest: DIGEST_A,
			},
			expected: "appImage.tag must be a safe tag",
		},
		{
			appImage: {
				service: "demo",
				repository: "ghcr.io/acme/demo",
				tag: "1.2.3",
				digest: "sha256:ABCDEF",
			},
			expected: "appImage.digest must be sha256:<64 lowercase hex>",
		},
	];
	for (const { appImage, expected } of invalidCases) {
		const errors = validateOptionalMetaFields(
			{ ...baseTemplate(), appImage },
			"demo",
		);
		assert.ok(
			errors.some((error) => error.includes(expected)),
			`expected error containing ${expected}, got: ${errors.join("; ")}`,
		);
	}
});

test("versions must be unique, bounded, newest-first and include current", () => {
	const withVersions = (versions) =>
		validateOptionalMetaFields(
			{ ...validExtended(), versions },
			"demo",
		);

	assert.ok(
		withVersions([]).some((error) => error.includes("versions must be an array")),
	);
	assert.ok(
		withVersions(
			Array.from({ length: 21 }, (_, index) => ({
				tag: `1.0.${20 - index}`,
				digest: index === 0 ? DIGEST_A : `sha256:${String(index).padStart(64, "0")}`,
			})),
		).some((error) => error.includes("1..20")),
	);
	assert.ok(
		withVersions([
			{ tag: "1.2.3", digest: DIGEST_A },
			{ tag: "1.2.3", digest: DIGEST_B },
		]).some((error) => error.includes("duplicates an earlier version")),
	);
	assert.ok(
		withVersions([{ tag: "1.2.2", digest: DIGEST_B }]).some((error) =>
			error.includes("must include the current appImage"),
		),
	);
	assert.ok(
		withVersions([
			{ tag: "1.2.2", digest: DIGEST_B },
			{ tag: "1.2.3", digest: DIGEST_A },
		]).some((error) => error.includes("newest-first")),
	);
	const withoutAppImage = baseTemplate();
	const errors = validateOptionalMetaFields(
		{
			...withoutAppImage,
			versions: [{ tag: "1.2.3", digest: DIGEST_A }],
		},
		"demo",
	);
	assert.ok(errors.some((error) => error.includes("versions requires appImage")));

	const maxHistory = [
		{ tag: "1.2.3", digest: DIGEST_A },
		...Array.from({ length: 19 }, (_, index) => ({
			tag: `1.0.${19 - index}`,
			digest: `sha256:${String(index + 1).padStart(64, "0")}`,
		})),
	];
	assert.deepEqual(withVersions(maxHistory), []);
});

test("status fields validate enums, timestamps and consistency", () => {
	const invalid = [
		{ status: "retired", expected: "status must be one of" },
		{ statusOverride: "paused", expected: "statusOverride must be one of" },
		{ githubArchived: "yes", expected: "githubArchived must be a boolean" },
		{ statusCheckedAt: "yesterday", expected: "statusCheckedAt must be an ISO-8601 timestamp" },
		{
			status: "active",
			statusOverride: "deprecated",
			expected: "conflicts with statusOverride deprecated",
		},
		{
			status: "active",
			statusOverride: "auto",
			githubArchived: true,
			expected: "conflicts with githubArchived=true",
		},
		{
			statusOverride: "archived",
			expected: "status is required when statusOverride is archived",
		},
		{
			githubArchived: false,
			expected: "status is required when githubArchived is set",
		},
		{
			status: "deprecated",
			expected: "status requires statusOverride when githubArchived is not set",
		},
		{
			status: "active",
			expected: "status requires statusOverride when githubArchived is not set",
		},
	];
	for (const { expected, ...overrides } of invalid) {
		const entry = { ...baseTemplate(), ...overrides };
		delete entry.versions;
		delete entry.appImage;
		if (!("status" in overrides)) delete entry.status;
		const errors = validateOptionalMetaFields(entry, "demo");
		assert.ok(
			errors.some((error) => error.includes(expected)),
			`expected ${expected}, got: ${errors.join("; ")}`,
		);
	}
	const manualWithOverride = {
		...baseTemplate(),
		status: "deprecated",
		statusOverride: "deprecated",
	};
	assert.deepEqual(validateOptionalMetaFields(manualWithOverride, "demo"), []);

	assert.equal(deriveEffectiveStatus("auto", true), "archived");
	assert.equal(deriveEffectiveStatus("auto", false), "active");
	assert.equal(deriveEffectiveStatus("deprecated", false), "deprecated");
	assert.equal(deriveEffectiveStatus("active", true), "active");
});

test("appImage must match the blueprint compose service image", () => {
	const template = validExtended();
	const services = {
		demo: {
			image: formatPinnedImage("ghcr.io/acme/demo", "1.2.3", DIGEST_A),
		},
	};
	assert.deepEqual(
		validateAppImageInCompose(template.appImage, services, "demo"),
		[],
	);
	assert.ok(
		validateAppImageInCompose(
			template.appImage,
			{ demo: { image: "ghcr.io/acme/demo:1.2.3" } },
			"demo",
		).some((error) => error.includes("does not match")),
	);
	assert.ok(
		validateAppImageInCompose(template.appImage, {}, "demo").some((error) =>
			error.includes("services.demo is missing"),
		),
	);
});

test("manual status validates with explicit statusOverride", () => {
	assert.deepEqual(
		validateOptionalMetaFields(
			{
				...baseTemplate(),
				status: "active",
				statusOverride: "active",
			},
			"demo",
		),
		[],
	);
});
