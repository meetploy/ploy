import { FsError, parseFsRangeHeader, type S3Client } from "@meetploy/shared";

function singleByteRange(
	request: Request,
	etag: string | null,
): string | undefined {
	const range = request.headers.get("Range")?.toLowerCase();
	const ifRange = request.headers.get("If-Range");
	// Only the matching strong validator is usable. We don't emit Last-Modified.
	if (!range || (ifRange !== null && ifRange !== etag)) {
		return undefined;
	}
	try {
		parseFsRangeHeader(range);
		return range;
	} catch (error) {
		// Ignore malformed, unsupported and multipart ranges, serving the full file.
		if (error instanceof FsError) {
			return undefined;
		}
		throw error;
	}
}

async function unsatisfiableRange(
	storage: S3Client,
	key: string,
	response: Response,
): Promise<Response> {
	await response.body?.cancel();
	const headers = new Headers({
		"Accept-Ranges": "bytes",
		"Cache-Control": "no-store",
	});
	const contentRange = response.headers.get("Content-Range");
	if (contentRange && /^bytes \*\/\d+$/.test(contentRange)) {
		headers.set("Content-Range", contentRange);
	} else {
		// Some S3-compatible stores return only an XML error. Never relay that body.
		const head = await storage.request("HEAD", key);
		const size = head.headers.get("Content-Length");
		if (head.ok && size !== null) {
			headers.set("Content-Range", `bytes */${size}`);
		}
	}
	return new Response(null, { status: 416, headers });
}

/** Only for identity-encoded objects in a versioned static deployment. */
export async function serveRawAsset(
	storage: S3Client,
	key: string,
	request: Request,
	headers: Headers,
	notModified: boolean,
): Promise<Response | null> {
	// An unindexed validator hit still needs to establish the file exists.
	const head = request.method === "HEAD" || notModified;
	const range = head
		? undefined
		: singleByteRange(request, headers.get("ETag"));
	const response = await storage.request(head ? "HEAD" : "GET", key, {
		headers: range ? { Range: range } : undefined,
	});
	if (range && response.status === 416) {
		return await unsatisfiableRange(storage, key, response);
	}
	if (response.status === 404) {
		await response.body?.cancel();
		return null;
	}
	const partial = response.status === 206;
	const encoding = response.headers.get("Content-Encoding");
	const contentRange = response.headers.get("Content-Range");
	if (
		(response.status !== 200 && !partial) ||
		(encoding && encoding.toLowerCase() !== "identity") ||
		(partial &&
			(!range || !contentRange || !/^bytes \d+-\d+\/\d+$/.test(contentRange)))
	) {
		await response.body?.cancel();
		return new Response(null, {
			status: 502,
			headers: { "Cache-Control": "private, no-store" },
		});
	}
	headers.set("Accept-Ranges", "bytes");
	if (notModified) {
		return new Response(null, { status: 304, headers });
	}
	if (partial && contentRange) {
		headers.set("Content-Range", contentRange);
	}
	const length = response.headers.get("Content-Length");
	if (length !== null) {
		headers.set("Content-Length", length);
	}
	return new Response(head ? null : response.body, {
		status: response.status,
		headers,
	});
}
