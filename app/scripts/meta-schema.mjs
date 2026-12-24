export const VERSION_HISTORY_LIMIT = 20;
export const STATUS_VALUES = Object.freeze(["active", "deprecated", "archived"]);
export const STATUS_OVERRIDES = Object.freeze([
	"auto",
	"active",
	"deprecated",
	"archived",
]);
export const MAX_SERVICE_LENGTH = 128;
export const MAX_REPOSITORY_LENGTH = 255;
export const MAX_TAG_LENGTH = 128;
export const MAX_DIGEST_LENGTH = 71;
export const MAX_STATUS_DATE_LENGTH = 40;

const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SERVICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STATUS_DATE_PATTERN =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export const isPlainObject = (value) =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export const isSafeTag = (value) =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= MAX_TAG_LENGTH &&
	TAG_PATTERN.test(value);

export const isSafeDigest = (value) =>
	typeof value === "string" &&
	value.length === MAX_DIGEST_LENGTH &&
	DIGEST_PATTERN.test(value);

export const isSafeServiceName = (value) =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= MAX_SERVICE_LENGTH &&
	!value.includes("..") &&
	SERVICE_PATTERN.test(value);

export const isSafeTemplateId = (value) =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= 128 &&
	!value.includes("..") &&
	TEMPLATE_ID_PATTERN.test(value);

export const isSafeRepository = (value) => {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_REPOSITORY_LENGTH ||
		value.includes("..") ||
		value.startsWith("/") ||
		value.endsWith("/") ||
		value.includes("//")
	) {
		return false;
	}
	const segments = value.split("/");
	return segments.every((segment, index) => {
		if (!segment) return false;
		if (index === 0 && /^[A-Za-z0-9.-]+:\d{1,5}$/.test(segment)) {
			return true;
		}
		return REPOSITORY_SEGMENT_PATTERN.test(segment);
	});
};

export const isIsoTimestamp = (value) =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= MAX_STATUS_DATE_LENGTH &&
	STATUS_DATE_PATTERN.test(value) &&
	Number.isFinite(Date.parse(value));

export const parseImageReference = (input) => {
	if (typeof input !== "string") return null;
	const raw = input.trim();
	if (!raw || /\s/.test(raw) || raw.includes("${")) return null;

	let rest = raw;
	let digest = null;
	const atIndex = rest.indexOf("@");
	if (atIndex !== -1) {
		if (rest.indexOf("@", atIndex + 1) !== -1) return null;
		digest = rest.slice(atIndex + 1);
		if (!digest) return null;
		rest = rest.slice(0, atIndex);
	}

	let tag = null;
	const lastSlash = rest.lastIndexOf("/");
	const lastColon = rest.lastIndexOf(":");
	if (lastColon > lastSlash) {
		tag = rest.slice(lastColon + 1);
		if (!tag) return null;
		rest = rest.slice(0, lastColon);
	}

	if (!rest) return null;
	return { repository: rest, tag, digest };
};

export const formatPinnedImage = (repository, tag, digest) =>
	`${repository}:${tag}@${digest}`;

export const deriveEffectiveStatus = (statusOverride, githubArchived) => {
	if (
		statusOverride === "active" ||
		statusOverride === "deprecated" ||
		statusOverride === "archived"
	) {
		return statusOverride;
	}
	return githubArchived === true ? "archived" : "active";
};

export const validateOptionalMetaFields = (template, label) => {
	const id = template?.id || "template";
	const prefix = label || id;
	const errors = [];
	const fail = (message) => errors.push(`${prefix}: ${message}`);

	if (!isPlainObject(template)) {
		fail("must be an object");
		return errors;
	}

	let appImageValid = false;
	if (template.appImage !== undefined) {
		const { appImage } = template;
		if (!isPlainObject(appImage)) {
			fail("appImage must be an object");
		} else {
			let fieldsValid = true;
			const requiredFields = ["service", "repository", "tag", "digest"];
			for (const field of requiredFields) {
				if (typeof appImage[field] !== "string" || appImage[field].length === 0) {
					fail(`appImage.${field} must be a non-empty string`);
					fieldsValid = false;
				}
			}
			if (
				typeof appImage.service === "string" &&
				!isSafeServiceName(appImage.service)
			) {
				fail(`appImage.service must be a safe service name (max ${MAX_SERVICE_LENGTH} chars)`);
				fieldsValid = false;
			}
			if (
				typeof appImage.repository === "string" &&
				!isSafeRepository(appImage.repository)
			) {
				fail(`appImage.repository must be a safe repository (max ${MAX_REPOSITORY_LENGTH} chars)`);
				fieldsValid = false;
			}
			if (typeof appImage.tag === "string" && !isSafeTag(appImage.tag)) {
				fail(`appImage.tag must be a safe tag (max ${MAX_TAG_LENGTH} chars)`);
				fieldsValid = false;
			}
			if (typeof appImage.digest === "string" && !isSafeDigest(appImage.digest)) {
				fail("appImage.digest must be sha256:<64 lowercase hex>");
				fieldsValid = false;
			}
			appImageValid = fieldsValid;
		}
	}

	if (template.versions !== undefined) {
		const { versions } = template;
		if (
			!Array.isArray(versions) ||
			versions.length === 0 ||
			versions.length > VERSION_HISTORY_LIMIT
		) {
			fail(`versions must be an array of 1..${VERSION_HISTORY_LIMIT} entries`);
		} else {
			const seenTags = new Set();
			let versionsValid = true;
			versions.forEach((entry, index) => {
				const entryLabel = `versions[${index}]`;
				if (!isPlainObject(entry)) {
					fail(`${entryLabel} must be an object`);
					versionsValid = false;
					return;
				}
				if (typeof entry.tag !== "string" || !isSafeTag(entry.tag)) {
					fail(`${entryLabel}.tag must be a safe tag (max ${MAX_TAG_LENGTH} chars)`);
					versionsValid = false;
				}
				if (typeof entry.digest !== "string" || !isSafeDigest(entry.digest)) {
					fail(`${entryLabel}.digest must be sha256:<64 lowercase hex>`);
					versionsValid = false;
				}
				if (typeof entry.tag === "string") {
					if (seenTags.has(entry.tag)) {
						fail(`${entryLabel}.tag duplicates an earlier version: ${entry.tag}`);
						versionsValid = false;
					}
					seenTags.add(entry.tag);
				}
			});

			if (template.appImage === undefined) {
				fail("versions requires appImage");
			} else if (appImageValid && versionsValid) {
				const current = template.appImage;
				const first = versions[0];
				const includesCurrent = versions.some(
					(entry) =>
						entry.tag === current.tag && entry.digest === current.digest,
				);
				if (!includesCurrent) {
					fail("versions must include the current appImage tag and digest");
				} else if (
					first.tag !== current.tag ||
					first.digest !== current.digest
				) {
					fail("versions must be newest-first with the current appImage first");
				}
			}
		}
	}

	if (
		template.status !== undefined &&
		!STATUS_VALUES.includes(template.status)
	) {
		fail(`status must be one of ${STATUS_VALUES.join(", ")}`);
	}
	if (
		template.statusOverride !== undefined &&
		!STATUS_OVERRIDES.includes(template.statusOverride)
	) {
		fail(`statusOverride must be one of ${STATUS_OVERRIDES.join(", ")}`);
	}
	if (
		template.githubArchived !== undefined &&
		typeof template.githubArchived !== "boolean"
	) {
		fail("githubArchived must be a boolean");
	}
	if (
		template.statusCheckedAt !== undefined &&
		!isIsoTimestamp(template.statusCheckedAt)
	) {
		fail("statusCheckedAt must be an ISO-8601 timestamp");
	}

	const statusValid =
		template.status === undefined || STATUS_VALUES.includes(template.status);
	const overrideValid =
		template.statusOverride === undefined ||
		STATUS_OVERRIDES.includes(template.statusOverride);

	if (template.status === undefined) {
		if (
			overrideValid &&
			template.statusOverride !== undefined &&
			template.statusOverride !== "auto"
		) {
			fail(
				`status is required when statusOverride is ${template.statusOverride}`,
			);
		} else if (typeof template.githubArchived === "boolean") {
			fail("status is required when githubArchived is set");
		}
	} else if (statusValid && overrideValid) {
		if (
			template.statusOverride !== undefined &&
			template.statusOverride !== "auto"
		) {
			if (template.status !== template.statusOverride) {
				fail(
					`status ${template.status} conflicts with statusOverride ${template.statusOverride}`,
				);
			}
		} else if (typeof template.githubArchived === "boolean") {
			const derived = deriveEffectiveStatus(
				template.statusOverride,
				template.githubArchived,
			);
			if (template.status !== derived) {
				fail(
					`status ${template.status} conflicts with githubArchived=${template.githubArchived} (expected ${derived})`,
				);
			}
		} else if (
			template.statusOverride === undefined ||
			template.statusOverride === "auto"
		) {
			fail(
				"status requires statusOverride when githubArchived is not set",
			);
		}
	}

	return errors;
};

export const validateAppImageInCompose = (
	appImage,
	composeServices,
	label = "template",
) => {
	const errors = [];
	const fail = (message) => errors.push(`${label}: ${message}`);
	if (!isPlainObject(appImage)) {
		fail("appImage must be an object");
		return errors;
	}
	if (!isPlainObject(composeServices)) {
		fail("cannot verify appImage without parsed docker-compose services");
		return errors;
	}
	const service = composeServices[appImage.service];
	if (!isPlainObject(service)) {
		fail(`services.${appImage.service} is missing from docker-compose.yml`);
		return errors;
	}
	if (typeof service.image !== "string") {
		fail(`services.${appImage.service}.image must be a string`);
		return errors;
	}
	const parsed = parseImageReference(service.image);
	if (!parsed) {
		fail(
			`services.${appImage.service}.image is not a safe image reference: ${service.image}`,
		);
		return errors;
	}
	if (
		parsed.repository !== appImage.repository ||
		parsed.tag !== appImage.tag ||
		parsed.digest !== appImage.digest
	) {
		fail(
			`appImage does not match services.${appImage.service}.image (${service.image})`,
		);
	}
	return errors;
};
