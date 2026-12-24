import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const repoRoot = path.resolve(appRoot, "..");
const distRoot = path.join(appRoot, "dist");
const sourceBlueprints = path.join(repoRoot, "blueprints");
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

const sourceIds = readdirSync(sourceBlueprints).filter((entry) =>
	statSync(path.join(sourceBlueprints, entry)).isDirectory(),
);
const distBlueprints = path.join(distRoot, "blueprints");
for (const id of sourceIds) {
	const dir = path.join(distBlueprints, id);
	if (
		!existsSync(dir) ||
		!statSync(dir).isDirectory()
	) {
		fail(`dist/blueprints/${id} directory is missing`);
		continue;
	}
	for (const file of ["docker-compose.yml", "template.toml"]) {
		if (!existsSync(path.join(dir, file))) {
			fail(`dist/blueprints/${id}/${file} is missing`);
		}
	}
}
for (const template of meta) {
	if (
		!template?.id ||
		!template?.logo ||
		!existsSync(path.join(distBlueprints, template.id, template.logo))
	) {
		fail(`dist missing logo for template ${template?.id ?? "unknown"}`);
	}
}
const flatFiles = readdirSync(distBlueprints).filter((entry) =>
	statSync(path.join(distBlueprints, entry)).isFile(),
);
if (flatFiles.length > 0) {
	fail(`unexpected flat files in dist/blueprints: ${flatFiles.slice(0, 5).join(", ")}`);
}
if (errors.length > 0) {
	console.error(`dist check failed (${errors.length}):`);
	for (const error of errors) console.error(`  - ${error}`);
	process.exit(1);
}
console.log(`dist check OK: ${meta.length} templates, ${sourceIds.length} blueprint dirs`);
