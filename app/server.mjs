import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIME_TYPES = {
	".css": "text/css; charset=utf-8",
	".gif": "image/gif",
	".html": "text/html; charset=utf-8",
	".ico": "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".svg": "image/svg+xml",
	".toml": "text/plain; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".webp": "image/webp",
	".yaml": "text/plain; charset=utf-8",
	".yml": "text/plain; charset=utf-8",
};

const defaultRoot = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"dist",
);

const isFile = async (filePath) => {
	try {
		return (await stat(filePath)).isFile();
	} catch {
		return false;
	}
};

const resolveRequestPath = (root, requestPath) => {
	let decoded;
	try {
		decoded = decodeURIComponent(requestPath);
	} catch {
		return null;
	}
	if (decoded.includes("\0")) return null;
	const relative = decoded.replace(/^\/+/, "");
	const candidate = path.resolve(root, relative);
	if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
		return null;
	}
	return candidate;
};

const cacheControl = (requestPath) =>
	requestPath.startsWith("/assets/")
		? "public, max-age=31536000, immutable"
		: "no-cache";

export const createStaticServer = ({ root = defaultRoot } = {}) => {
	const staticRoot = path.resolve(root);
	return createServer(async (request, response) => {
		if (request.method !== "GET" && request.method !== "HEAD") {
			response.writeHead(405, { Allow: "GET, HEAD" });
			response.end("Method Not Allowed");
			return;
		}

		const url = new URL(request.url ?? "/", "http://localhost");
		if (url.pathname === "/healthz") {
			response.writeHead(200, {
				"Cache-Control": "no-store",
				"Content-Type": "text/plain; charset=utf-8",
			});
			response.end(request.method === "HEAD" ? undefined : "ok\n");
			return;
		}

		const requestPath = url.pathname === "/" ? "/index.html" : url.pathname;
		const resolved = resolveRequestPath(staticRoot, requestPath);
		if (!resolved) {
			response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
			response.end("Bad Request");
			return;
		}

		let target = resolved;
		if (!(await isFile(target))) {
			const isAssetRequest =
				url.pathname.startsWith("/assets/") ||
				url.pathname.startsWith("/blueprints/") ||
				path.extname(url.pathname) !== "";
			if (isAssetRequest) {
				response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				response.end("Not Found");
				return;
			}
			target = path.join(staticRoot, "index.html");
			if (!(await isFile(target))) {
				response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				response.end("Not Found");
				return;
			}
		}

		const extension = path.extname(target).toLowerCase();
		response.writeHead(200, {
			"Cache-Control": cacheControl(
				`/${path.relative(staticRoot, target).split(path.sep).join("/")}`,
			),
			"Content-Type": MIME_TYPES[extension] ?? "application/octet-stream",
			"X-Content-Type-Options": "nosniff",
		});
		if (request.method === "HEAD") {
			response.end();
			return;
		}
		createReadStream(target).pipe(response);
	});
};

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	const root = process.env.STATIC_DIR
		? path.resolve(process.env.STATIC_DIR)
		: defaultRoot;
	if (!existsSync(root)) {
		console.error(`Static directory not found: ${root}`);
		process.exit(1);
	}
	const port = Number(process.env.PORT || 8080);
	const host = process.env.HOST || "0.0.0.0";
	const server = createStaticServer({ root });
	server.listen(port, host, () => {
		console.log(`templates static server listening on ${host}:${port}`);
	});
}
