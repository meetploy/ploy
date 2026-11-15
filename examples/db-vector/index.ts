interface ChunkInput {
	agentId: string;
	content: string;
	embedding: number[];
	encoding?: "float32" | "json";
}

interface SearchInput {
	agentId: string;
	embedding: number[];
	threshold?: number;
	limit?: number;
}

const SEARCH_SQL = `
SELECT id, content, distance FROM (
	SELECT id, content, vector_distance_cos(embedding, vector32(?)) AS distance
	FROM chunks
	WHERE agent_id = ?
)
WHERE distance <= ?
ORDER BY distance
LIMIT ?`;

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		if (url.pathname === "/chunks" && request.method === "POST") {
			const chunks = (await request.json()) as ChunkInput[];
			const results = await env.DB.batch(
				chunks.map((chunk) =>
					env.DB.prepare(
						"INSERT INTO chunks (agent_id, content, embedding) VALUES (?, ?, vector32(?))",
					).bind(
						chunk.agentId,
						chunk.content,
						chunk.encoding === "json"
							? JSON.stringify(chunk.embedding)
							: new Float32Array(chunk.embedding),
					),
				),
			);
			return json({
				inserted: results.reduce((sum, result) => sum + result.meta.changes, 0),
			});
		}

		if (url.pathname === "/search" && request.method === "POST") {
			const input = (await request.json()) as SearchInput;
			const threshold = input.threshold ?? 0.3;
			const limit = Math.min(input.limit ?? 5, 50);
			const { results } = await env.DB.prepare(SEARCH_SQL)
				.bind(
					new Float32Array(input.embedding),
					input.agentId,
					1 - threshold,
					limit,
				)
				.all<{ id: number; content: string; distance: number }>();
			return json({
				matches: results.map((row) => ({
					id: row.id,
					content: row.content,
					similarity: 1 - row.distance,
				})),
			});
		}

		if (url.pathname.startsWith("/chunks/") && request.method === "GET") {
			const id = Number(url.pathname.slice("/chunks/".length));
			const chunk = await env.DB.prepare(
				"SELECT id, agent_id, content, vector_extract(embedding) AS embedding FROM chunks WHERE id = ?",
			)
				.bind(id)
				.first();
			return chunk ? json(chunk) : json({ error: "Not found" }, 404);
		}

		if (url.pathname.startsWith("/agents/") && request.method === "DELETE") {
			const agentId = decodeURIComponent(url.pathname.slice("/agents/".length));
			const result = await env.DB.prepare(
				"DELETE FROM chunks WHERE agent_id = ?",
			)
				.bind(agentId)
				.run();
			return json({ deleted: result.meta.changes });
		}

		return new Response(
			"DB Vector Worker - Available endpoints: POST /chunks, POST /search, GET /chunks/:id, DELETE /agents/:agentId",
			{ headers: { "Content-Type": "text/plain" } },
		);
	},
} satisfies Ploy;
