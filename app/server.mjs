import { createReadStream, existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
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

const SANDBOXED_BLUEPRINT_EXTENSIONS = new Set([
	".html",
	".htm",
	".js",
	".mjs",
	".cjs",
]);

const MAIN_CSP =
	"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const BLUEPRINT_CSP =
	"sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

const defaultRoot = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"dist",
);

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

const resolveInsideRoot = async (realRoot, candidate) => {
	try {
		const realCandidate = await realpath(candidate);
		if (
			realCandidate !== realRoot &&
			!realCandidate.startsWith(`${realRoot}${path.sep}`)
		) {
			return null;
		}
		const info = await stat(realCandidate);
		return info.isFile() ? realCandidate : null;
	} catch {
		return null;
	}
};

const cacheControl = (relativePath) =>
	relativePath.startsWith("/assets/")
		? "public, max-age=31536000, immutable"
		: "no-cache";

const sendText = (response, status, body, headers = {}) => {
	response.writeHead(status, {
		"Content-Security-Policy": MAIN_CSP,
		"Content-Type": "text/plain; charset=utf-8",
		"Referrer-Policy": "strict-origin-when-cross-origin",
		"Strict-Transport-Security": "max-age=31536000; includeSubDomains",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		...headers,
	});
	response.end(body);
};

export const createStaticServer = ({ root = defaultRoot } = {}) => {
	const staticRoot = path.resolve(root);
	const realRootPromise = realpath(staticRoot).catch(() => staticRoot);

	const handle = async (request, response) => {
		if (request.method !== "GET" && request.method !== "HEAD") {
			sendText(response, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
			return;
		}

		let url;
		try {
			url = new URL(request.url ?? "/", "http://localhost");
		} catch {
			sendText(response, 400, "Bad Request");
			return;
		}

		const realRoot = await realRootPromise;
		if (url.pathname === "/healthz") {
			const [indexFile, metaFile] = await Promise.all([
				resolveInsideRoot(realRoot, path.join(realRoot, "index.html")),
				resolveInsideRoot(realRoot, path.join(realRoot, "meta.json")),
			]);
			if (!indexFile || !metaFile) {
				sendText(response, 503, "not ready\n", {
					"Cache-Control": "no-store",
				});
				return;
			}
			sendText(response, 200, "ok\n", { "Cache-Control": "no-store" });
			return;
		}

		const requestPath = url.pathname === "/" ? "/index.html" : url.pathname;
		const resolved = resolveRequestPath(staticRoot, requestPath);
		if (!resolved) {
			sendText(response, 400, "Bad Request");
			return;
		}
		let target = await resolveInsideRoot(realRoot, resolved);
		if (!target) {
			const isAssetRequest =
				url.pathname.startsWith("/assets/") ||
				url.pathname.startsWith("/blueprints/") ||
				path.extname(url.pathname) !== "";
			if (isAssetRequest) {
				sendText(response, 404, "Not Found");
				return;
			}
			target = await resolveInsideRoot(
				realRoot,
				path.join(realRoot, "index.html"),
			);
			if (!target) {
				sendText(response, 404, "Not Found");
				return;
			}
		}

		const relativePath = `/${path
			.relative(realRoot, target)
			.split(path.sep)
			.join("/")}`;
		const extension = path.extname(target).toLowerCase();
		const isBlueprint = relativePath.startsWith("/blueprints/");
		const contentIsActive =
			isBlueprint && SANDBOXED_BLUEPRINT_EXTENSIONS.has(extension);
		const headers = {
			"Cache-Control": cacheControl(relativePath),
			"Content-Security-Policy": isBlueprint ? BLUEPRINT_CSP : MAIN_CSP,
			"Content-Type": contentIsActive
				? "text/plain; charset=utf-8"
				: (MIME_TYPES[extension] ?? "application/octet-stream"),
			"Referrer-Policy": "strict-origin-when-cross-origin",
			"Strict-Transport-Security": "max-age=31536000; includeSubDomains",
			"X-Content-Type-Options": "nosniff",
			"X-Frame-Options": "DENY",
			...(contentIsActive
				? { "Content-Disposition": 'attachment; filename="download.txt"' }
				: {}),
		};
		response.writeHead(200, headers);
		if (request.method === "HEAD") {
			response.end();
			return;
		}
		const stream = createReadStream(target);
		stream.on("error", () => response.destroy());
		stream.pipe(response);
	};

	return createServer((request, response) => {
		handle(request, response).catch(() => {
			if (!response.headersSent) {
				sendText(response, 400, "Bad Request");
			} else {
				response.destroy();
			}
		});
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
