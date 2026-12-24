import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import TOML from "@iarna/toml";
import YAML from "yaml";

import {
	validateAppImageInCompose,
	validateOptionalMetaFields,
} from "./meta-schema.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptDir, "../..");

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LOGO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DISALLOWED_EXTENSIONS = new Set([".html", ".htm", ".js", ".mjs", ".cjs"]);

export const validateCatalog = ({ repoRoot = defaultRepoRoot } = {}) => {
	const resolvedRepoRoot = path.resolve(repoRoot);
	const blueprintsRoot = path.join(resolvedRepoRoot, "blueprints");
	const metaFile = path.join(resolvedRepoRoot, "meta.json");
	const errors = [];
	const warnings = [];
	const fail = (message) => errors.push(message);

	const meta = JSON.parse(readFileSync(metaFile, "utf8"));
	if (!Array.isArray(meta)) {
		throw new Error("meta.json must be an array");
	}

	const checkBlueprintFiles = (dir, relativeDir) => {
		for (const entry of readdirSync(dir)) {
			const full = path.join(dir, entry);
			const relative = `${relativeDir}/${entry}`;
			const info = lstatSync(full);
			if (info.isSymbolicLink()) {
				fail(`blueprints/${relative}: symlinks are not allowed`);
				continue;
			}
			if (info.isDirectory()) {
				checkBlueprintFiles(full, relative);
				continue;
			}
			const extension = path.extname(entry).toLowerCase();
			if (DISALLOWED_EXTENSIONS.has(extension)) {
				fail(
					`blueprints/${relative}: active content file type ${extension} is not allowed`,
				);
			}
			if (extension === ".svg") {
				const content = readFileSync(full, "utf8");
				if (/<script\b|<foreignObject\b|\son[a-z]+\s*=|javascript:/i.test(content)) {
					fail(`blueprints/${relative}: SVG contains active content`);
				}
			}
		}
	};

	const ids = new Set();
	const templatesById = new Map();
	const blueprintEntries = readdirSync(blueprintsRoot);
	for (const entry of blueprintEntries) {
		const info = lstatSync(path.join(blueprintsRoot, entry));
		if (info.isSymbolicLink()) fail(`blueprints/${entry}: symlinks are not allowed`);
	}
	const blueprints = new Set(
		blueprintEntries.filter((entry) => {
			const info = lstatSync(path.join(blueprintsRoot, entry));
			return !info.isSymbolicLink() && info.isDirectory();
		}),
	);

	for (const [index, template] of meta.entries()) {
		const label = template?.id || `meta[${index}]`;
		if (!template || typeof template !== "object") {
			fail(`${label}: must be an object`);
			continue;
		}
		errors.push(...validateOptionalMetaFields(template, label));
		for (const field of [
			"id",
			"name",
			"version",
			"description",
			"logo",
			"links",
			"tags",
		]) {
			if (template[field] === undefined || template[field] === null) {
				fail(`${label}: missing ${field}`);
			}
		}
		if (
			typeof template.id !== "string" ||
			!ID_PATTERN.test(template.id) ||
			template.id.includes("..")
		) {
			fail(`${label}: id must be a safe non-empty identifier`);
			continue;
		}
		if (typeof template.name !== "string" || template.name.trim().length === 0) {
			fail(`${label}: name must be a non-empty string`);
		}
		if (typeof template.description !== "string") {
			fail(`${label}: description must be a string`);
		}
		if (
			typeof template.version !== "string" ||
			template.version.trim().length === 0
		) {
			fail(`${label}: version must be a non-empty string`);
		}
		if (ids.has(template.id)) fail(`${label}: duplicate id`);
		ids.add(template.id);
		if (!templatesById.has(template.id)) templatesById.set(template.id, template);
		if (!blueprints.has(template.id)) {
			fail(`${label}: no matching blueprints/${template.id} directory`);
			continue;
		}
		if (
			!Array.isArray(template.tags) ||
			template.tags.length === 0 ||
			template.tags.some(
				(tag) => typeof tag !== "string" || tag.trim().length === 0,
			)
		) {
			fail(`${label}: tags must be a non-empty array of strings`);
		}
		if (
			!template.logo ||
			typeof template.logo !== "string" ||
			!LOGO_PATTERN.test(template.logo) ||
			template.logo.includes("..")
		) {
			fail(`${label}: logo must be a safe single filename`);
		} else {
			const logoPath = path.join(blueprintsRoot, template.id, template.logo);
			const logoInfo = lstatSync(logoPath, { throwIfNoEntry: false });
			if (!logoInfo || logoInfo.isSymbolicLink() || !logoInfo.isFile()) {
				fail(`${label}: logo ${template.logo} is missing or not a regular file`);
			}
		}
		if (!template.links || typeof template.links !== "object") {
			fail(`${label}: links must be an object`);
		} else {
			for (const key of ["github", "website", "docs"]) {
				const value = template.links[key];
				if (typeof value !== "string") {
					fail(`${label}: links.${key} must be a string`);
					continue;
				}
				if (value.length === 0) {
					warnings.push(`${label}: links.${key} is empty`);
					continue;
				}
				try {
					const url = new URL(value);
					if (url.protocol !== "http:" && url.protocol !== "https:") {
						fail(`${label}: links.${key} must be http(s)`);
					}
				} catch {
					fail(`${label}: links.${key} is not a valid URL: ${value}`);
				}
			}
		}
	}

	for (const id of [...blueprints].sort()) {
		if (!ids.has(id)) fail(`blueprints/${id}: missing meta.json entry`);
		const dir = path.join(blueprintsRoot, id);
		checkBlueprintFiles(dir, id);
		for (const required of ["docker-compose.yml", "template.toml"]) {
			if (
				!statSync(path.join(dir, required), { throwIfNoEntry: false })?.isFile()
			) {
				fail(`blueprints/${id}: missing ${required}`);
			}
		}
		try {
			const compose = YAML.parse(
				readFileSync(path.join(dir, "docker-compose.yml"), "utf8"),
			);
			if (!compose || typeof compose !== "object" || Array.isArray(compose)) {
				fail(`blueprints/${id}: docker-compose.yml must be a mapping`);
			} else if (
				!compose.services ||
				typeof compose.services !== "object" ||
				Array.isArray(compose.services) ||
				Object.keys(compose.services).length === 0
			) {
				fail(`blueprints/${id}: docker-compose.yml has no services`);
			} else {
				const template = templatesById.get(id);
				if (template && template.appImage !== undefined) {
					errors.push(
						...validateAppImageInCompose(
							template.appImage,
							compose.services,
							id,
						),
					);
				}
			}
		} catch (error) {
			fail(
				`blueprints/${id}: invalid docker-compose.yml: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			const config = TOML.parse(
				readFileSync(path.join(dir, "template.toml"), "utf8"),
			);
			const domains = config?.config?.domains;
			if (domains !== undefined && !Array.isArray(domains)) {
				fail(`blueprints/${id}: template.toml config.domains must be an array`);
			}
		} catch (error) {
			fail(
				`blueprints/${id}: invalid template.toml: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	return {
		errors,
		warnings,
		metaCount: meta.length,
		blueprintCount: blueprints.size,
	};
};

const isMainModule =
	typeof process.argv[1] === "string" &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
	const result = validateCatalog();
	if (result.warnings.length > 0) {
		console.warn(`validate: ${result.warnings.length} warning(s)`);
		for (const warning of result.warnings) console.warn(`  - ${warning}`);
	}
	if (result.errors.length > 0) {
		console.error(`validate: ${result.errors.length} error(s)`);
		for (const error of result.errors) console.error(`  - ${error}`);
		process.exit(1);
	}
	console.log(
		`validate: ${result.metaCount} templates, ${result.blueprintCount} blueprint folders OK`,
	);
}
