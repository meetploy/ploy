import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
	brotliDecompress,
	gunzip,
	inflate,
	inflateRaw,
	zstdDecompress,
} from "node:zlib";

import { db, sql, tables } from "@meetploy/db";
import { fullHourIfSql, requestLogsOffSql } from "@meetploy/db/anonymous-rows";
import {
	createDelegatedAIToken,
	fullHour,
	isAIDelegationScope,
} from "@meetploy/shared";

import type { AITokenPayload } from "@meetploy/shared";

function failure(status: number, message: string): Response {
	return Response.json({ error: true, status, message }, { status });
}

/**
 * Inference body cap, matching LLM Gateway's own request body limit
 * (MAX_DECOMPRESSED_BODY_BYTES in apps/gateway/src/middleware/request-decompression.ts).
 * It applies to the encoded body and to its decoded size.
 */
export const AI_REQUEST_BODY_LIMIT = 100 * 1024 * 1024;
/** Delegated tokens go to less trusted callers and keep a smaller cap. */
export const AI_DELEGATED_BODY_LIMIT = 16 * 1024 * 1024;

type Decoder = (
	input: Buffer,
	options: { maxOutputLength: number },
) => Promise<Buffer>;

const DECODERS: Record<string, Decoder> = {
	gzip: promisify(gunzip),
	"x-gzip": promisify(gunzip),
	// `deflate` should be zlib-wrapped, but many clients send raw deflate.
	deflate: (input, options) =>
		promisify(inflate)(input, options).catch(() =>
			promisify(inflateRaw)(input, options),
		),
	br: promisify(brotliDecompress),
	zstd: promisify(zstdDecompress),
};

function formatLimit(limit: number): string {
	return limit % (1024 * 1024) === 0
		? `${String(limit / (1024 * 1024))} MiB`
		: `${String(limit)} bytes`;
}

/**
 * Reads a JSON object request body, decoding any `content-encoding`. The
 * caller forwards the re-serialized object, so it must drop the encoding
 * header from the upstream request.
 */
export async function readAIObject(
	request: Request,
	limit = AI_REQUEST_BODY_LIMIT,
): Promise<Record<string, unknown> | Response> {
	const tooLarge = () =>
		failure(413, `AI request body exceeds ${formatLimit(limit)}`);
	const encodings = (request.headers.get("content-encoding") ?? "")
		.split(",")
		.map((encoding) => encoding.trim().toLowerCase())
		.filter((encoding) => encoding && encoding !== "identity");
	const unsupported = encodings.find((encoding) => !DECODERS[encoding]);
	if (unsupported) {
		await request.body?.cancel().catch(() => undefined);
		return failure(
			415,
			`Unsupported AI request content-encoding: ${unsupported}`,
		);
	}
	const reader = request.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		if (reader) {
			while (true) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				size += value.byteLength;
				if (size > limit) {
					await reader.cancel();
					return tooLarge();
				}
				chunks.push(value);
			}
		}
	} catch {
		return failure(400, "AI request requires a JSON object");
	} finally {
		reader?.releaseLock();
	}
	let bytes: Buffer = Buffer.concat(chunks, size);
	// Encodings are listed in the order they were applied.
	for (const encoding of encodings.reverse()) {
		try {
			bytes = await DECODERS[encoding](bytes, { maxOutputLength: limit });
		} catch (error) {
			return error instanceof RangeError ||
				(error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE"
				? tooLarge()
				: failure(400, `AI request body is not valid ${encoding}`);
		}
	}
	try {
		const parsed: unknown = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return failure(400, "AI request requires a JSON object");
		}
		return parsed as Record<string, unknown>;
	} catch {
		return failure(400, "AI request requires a JSON object");
	}
}

/** What a grant of a project with request logs off says about its tenant. */
const UNNAMED = "";

/**
 * When a grant expires, for its row: with request logs off, the end of the
 * hour in which its token does. The token itself is signed and exact.
 */
function storedExpiry(expiresAt: number, anonymous: boolean): Date {
	return anonymous
		? new Date(fullHour(expiresAt).getTime() + 3_600_000)
		: new Date(expiresAt);
}

export async function handleAIDelegation(
	request: Request,
	parent: AITokenPayload,
	path: string,
	anonymous = false,
): Promise<Response> {
	if (request.method !== "POST") {
		return failure(404, "AI endpoint not available");
	}
	if (
		parent.typ === "ai-delegated" ||
		parent.delegation ||
		!/^Bearer\s+\S+$/i.test(request.headers.get("authorization") ?? "")
	) {
		return failure(
			403,
			"Only project AI Bearer credentials may manage delegations",
		);
	}
	const input = await readAIObject(request, 64 * 1024);
	if (input instanceof Response) {
		return input;
	}
	if (path === "/delegate/revoke") {
		if (
			typeof input.grantId !== "string" ||
			!input.grantId ||
			input.grantId.length > 256
		) {
			return failure(400, "grantId is required");
		}
		const settled = await revokeAIDelegation(
			parent.projectId,
			input.grantId,
			parent.deploymentId,
		);
		return settled
			? Response.json({ revoked: true, requestCount: settled.requestCount })
			: failure(404, "AI delegation not found");
	}
	const result = await issueAIDelegation(parent, input, anonymous);
	return result instanceof Response ? result : Response.json(result);
}

export async function consumeAIDelegation(
	payload: AITokenPayload,
): Promise<Response | undefined> {
	const scope = payload.delegation;
	if (!scope) {
		return;
	}
	const table = tables.aiDelegation;
	const grant = await db.query.aiDelegation.findFirst({
		where: {
			id: scope.grantId,
			projectId: payload.projectId,
			OR: [
				{ tenantId: scope.tenantId, taskId: scope.taskId },
				{ tenantId: UNNAMED, taskId: UNNAMED },
			],
			revokedAt: { isNull: true },
			expiresAt: { gt: new Date() },
		},
	});
	const anonymous = grant?.tenantId === UNNAMED;
	if (
		!grant ||
		grant.deploymentId !== (payload.deploymentId ?? null) ||
		grant.expiresAt.getTime() !== storedExpiry(payload.exp, anonymous).getTime()
	) {
		return failure(403, "AI delegation revoked or unavailable");
	}
	const windowMs = (scope.rate?.windowSeconds ?? 600) * 1000;
	const expiry = sql`${new Date(payload.exp).toISOString()}::timestamptz`;
	// With request logs off, the window starts at a time before the expiry
	// instead of a time of the day, and the expiry is in the token only.
	const clock = anonymous
		? sql`(timestamptz 'epoch' - (${expiry} - now()))`
		: sql`now()`;
	const reset = sql`(${table.rateWindowStart} IS NULL OR ${table.rateWindowStart} <= ${clock} - ${windowMs} * interval '1 millisecond')`;
	const accepted = await db
		.update(table)
		.set({
			requestCount: sql`${table.requestCount} + 1`,
			rateWindowStart: sql`CASE WHEN ${reset} THEN ${clock} ELSE ${table.rateWindowStart} END`,
			rateWindowCount: sql`CASE WHEN ${reset} THEN 1 ELSE ${table.rateWindowCount} + 1 END`,
		})
		.where(
			sql`${table.id} = ${scope.grantId} AND ${table.revokedAt} IS NULL AND ${table.expiresAt} > now() AND ${expiry} > now() AND ${scope.maxRequests === undefined ? sql`true` : sql`${table.requestCount} < ${scope.maxRequests}`} AND ${scope.rate === undefined ? sql`true` : sql`(${reset} OR ${table.rateWindowCount} < ${scope.rate.requests})`}`,
		)
		.returning({ id: table.id });
	if (!accepted.length) {
		return failure(
			429,
			"AI delegation revoked, expired or request limit exceeded",
		);
	}
	return undefined;
}

/**
 * Revokes a grant and returns how many requests it admitted. The count is final
 * only because the revoking statement itself returns it: its row lock orders it
 * against every admission, and `revoked_at` refuses the later ones, including
 * those that began before the expiry. A separate read would not be final.
 *
 * With `deploymentId`, a live grant can be revoked only by its own deployment,
 * an expired one by any deployment of the project.
 */
export async function revokeAIDelegation(
	projectId: string,
	grantId: string,
	deploymentId?: string,
): Promise<{ requestCount: number } | undefined> {
	const table = tables.aiDelegation;
	const [settled] = await db
		.update(table)
		.set({
			revokedAt: sql`COALESCE(${table.revokedAt}, ${fullHourIfSql(
				sql`(${table.tenantId} = ${UNNAMED} OR ${requestLogsOffSql(projectId)})`,
				sql`now()`,
			)})`,
		})
		.where(
			sql`${table.id} = ${grantId} AND ${table.projectId} = ${projectId} AND ${deploymentId ? sql`(${table.deploymentId} = ${deploymentId} OR ${table.expiresAt} <= now())` : sql`true`}`,
		)
		.returning({ requestCount: table.requestCount });
	return settled;
}

export async function issueAIDelegation(
	parent: AITokenPayload,
	input: Record<string, unknown>,
	anonymous = false,
): Promise<{ token: string; grantId: string; expiresAt: number } | Response> {
	const scope = {
		grantId: randomUUID(),
		tenantId: input.tenantId,
		taskId: input.taskId,
		models: input.models,
		maxRequests: input.maxRequests,
		rate: input.rate,
	};
	if (
		!isAIDelegationScope(scope) ||
		!Number.isInteger(input.ttlSeconds) ||
		Number(input.ttlSeconds) < 1 ||
		Number(input.ttlSeconds) > 600
	) {
		return failure(
			400,
			"Invalid delegation scope: tenantId, taskId, models and ttlSeconds (1..600) are required",
		);
	}
	const result = await createDelegatedAIToken(
		parent,
		scope,
		Number(input.ttlSeconds),
	);
	await db.insert(tables.aiDelegation).values({
		id: scope.grantId,
		projectId: parent.projectId,
		deploymentId: parent.deploymentId,
		tenantId: anonymous ? UNNAMED : scope.tenantId,
		taskId: anonymous ? UNNAMED : scope.taskId,
		expiresAt: storedExpiry(result.expiresAt, anonymous),
		...(anonymous ? { createdAt: fullHour(Date.now()) } : {}),
	});
	return { ...result, grantId: scope.grantId };
}
