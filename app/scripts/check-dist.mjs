import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

import {
	validateAppImageInCompose,
	validateOptionalMetaFields,
} from "./meta-schema.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultAppRoot = path.resolve(scriptDir, "..");
const defaultRepoRoot = path.resolve(defaultAppRoot, "..");

export const checkDist = ({
	appRoot = defaultAppRoot,
	repoRoot = defaultRepoRoot,
} = {}) => {
	const resolvedAppRoot = path.resolve(appRoot);
	const resolvedRepoRoot = path.resolve(repoRoot);
	const distRoot = path.join(resolvedAppRoot, "dist");
	const sourceBlueprints = path.join(resolvedRepoRoot, "blueprints");
	const errors = [];
	const fail = (message) => errors.push(message);

	if (!existsSync(path.join(distRoot, "index.html"))) {
		fail("dist/index.html is missing");
	}
	const assetsPath = path.join(distRoot, "assets");
	if (!existsSync(assetsPath) || !statSync(assetsPath).isDirectory()) {
		fail("dist/assets directory is missing");
	}
	const metaPath = path.join(distRoot, "meta.json");
	if (!existsSync(metaPath)) {
		fail("dist/meta.json is missing");
	}
	let meta = [];
	try {
		meta = JSON.parse(readFileSync(metaPath, "utf8"));
	} catch (error) {
		fail(`dist/meta.json is invalid JSON: ${error.message}`);
	}
	if (!Array.isArray(meta)) fail("dist/meta.json is not an array");

	let sourceMeta = [];
	try {
		sourceMeta = JSON.parse(
			readFileSync(path.join(resolvedRepoRoot, "meta.json"), "utf8"),
		);
	} catch (error) {
		fail(`meta.json is invalid JSON: ${error.message}`);
	}
	const sourceById = new Map(
		Array.isArray(sourceMeta)
			? sourceMeta.map((template) => [template?.id, template])
			: [],
	);

	const sourceIds = existsSync(sourceBlueprints)
		? readdirSync(sourceBlueprints).filter((entry) =>
				statSync(path.join(sourceBlueprints, entry)).isDirectory(),
			)
		: [];
	const distBlueprints = path.join(distRoot, "blueprints");
	for (const id of sourceIds) {
		const dir = path.join(distBlueprints, id);
		if (!existsSync(dir) || !statSync(dir).isDirectory()) {
			fail(`dist/blueprints/${id} directory is missing`);
			continue;
		}
		for (const file of ["docker-compose.yml", "template.toml"]) {
			if (!existsSync(path.join(dir, file))) {
				fail(`dist/blueprints/${id}/${file} is missing`);
			}
		}
	}

	const optionalFields = [
		"appImage",
		"versions",
		"status",
		"statusOverride",
		"githubArchived",
		"statusCheckedAt",
	];
	const distMetaById = new Map(
		Array.isArray(meta) ? meta.map((template) => [template?.id, template]) : [],
	);

	for (const template of meta) {
		if (
			!template?.id ||
			!template?.logo ||
			!existsSync(path.join(distBlueprints, template.id, template.logo))
		) {
			fail(`dist missing logo for template ${template?.id ?? "unknown"}`);
		}
		if (!template?.id) continue;
		const label = `dist meta ${template.id}`;
		errors.push(...validateOptionalMetaFields(template, label));
		const source = sourceById.get(template.id);
		if (source) {
			for (const field of optionalFields) {
				const sourceHas = source[field] !== undefined;
				const distHas = template[field] !== undefined;
				if (sourceHas !== distHas) {
					fail(`${label}: optional field ${field} was not preserved in dist`);
				} else if (
					sourceHas &&
					JSON.stringify(source[field]) !== JSON.stringify(template[field])
				) {
					fail(`${label}: optional field ${field} differs from meta.json`);
				}
			}
		}
		if (template.appImage !== undefined) {
			const composePath = path.join(
				distBlueprints,
				template.id,
				"docker-compose.yml",
			);
			if (existsSync(composePath)) {
				try {
					const compose = YAML.parse(readFileSync(composePath, "utf8"));
					errors.push(
						...validateAppImageInCompose(
							template.appImage,
							compose?.services,
							label,
						),
					);
				} catch (error) {
					fail(
						`dist/blueprints/${template.id}/docker-compose.yml is invalid: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
	}
	for (const source of Array.isArray(sourceMeta) ? sourceMeta : []) {
		if (source?.id && !distMetaById.has(source.id)) {
			fail(`dist/meta.json is missing template ${source.id}`);
		}
	}

	const distBlueprintsExists = existsSync(distBlueprints);
	const flatFiles = distBlueprintsExists
		? readdirSync(distBlueprints).filter((entry) =>
				statSync(path.join(distBlueprints, entry)).isFile(),
			)
		: [];
	if (flatFiles.length > 0) {
		fail(
			`unexpected flat files in dist/blueprints: ${flatFiles.slice(0, 5).join(", ")}`,
		);
	}

	return { errors, metaCount: meta.length, sourceCount: sourceIds.length };
};

const isMainModule =
	typeof process.argv[1] === "string" &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
	const result = checkDist();
	if (result.errors.length > 0) {
		console.error(`dist check failed (${result.errors.length}):`);
		for (const error of result.errors) console.error(`  - ${error}`);
		process.exit(1);
	}
	console.log(
		`dist check OK: ${result.metaCount} templates, ${result.sourceCount} blueprint dirs`,
	);
}
