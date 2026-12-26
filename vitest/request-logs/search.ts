import { redisClient } from "../../packages/cache/src/index.js";
import { db, sql } from "../../packages/db/src/index.js";

/** Something that is stored or was written, and where. */
export interface Entry {
	place: string;
	text: string;
}

/** Every row of every table of the database, whatever tables there are. */
export async function allRows(): Promise<Entry[]> {
	const { rows: tables } = await db.execute<{ name: string }>(sql`
		select format('%I.%I', schemaname, tablename) as name
		from pg_tables
		where schemaname not in ('pg_catalog', 'information_schema')
		order by 1
	`);
	const entries: Entry[] = [];
	for (const { name } of tables) {
		const { rows } = await db.execute<{ text: string }>(
			sql`select to_jsonb(entry)::text as text from ${sql.raw(name)} entry`,
		);
		entries.push(...rows.map(({ text }) => ({ place: name, text })));
	}
	return entries;
}

async function readKey(
	client: typeof redisClient,
	key: Buffer,
): Promise<string[]> {
	const texts = (values: Buffer[]) =>
		values.map((value) => value.toString("latin1"));
	const pairs = (values: Buffer[]) =>
		texts(values).flatMap((value, index, all) =>
			index % 2 === 0 ? [`${value} ${all[index + 1]}`] : [],
		);
	const type = await client.type(key);
	switch (type) {
		case "none":
			return [];
		case "string":
			return texts([(await client.getBuffer(key)) ?? Buffer.alloc(0)]);
		case "list":
			return texts(await client.lrangeBuffer(key, 0, -1));
		case "set":
			return texts(await client.smembersBuffer(key));
		case "hash":
			return pairs((await client.callBuffer("HGETALL", key)) as Buffer[]);
		case "zset":
			return pairs(await client.zrangeBuffer(key, 0, -1, "WITHSCORES"));
		case "stream": {
			const entries = await client.xrange(key, "-", "+");
			const info = (await client.xinfo("STREAM", key)) as unknown[];
			const last = String(info[info.indexOf("last-generated-id") + 1]);
			return [
				`last id ${last}`,
				...entries.map(([id, fields]) => `${id} ${fields.join(" ")}`),
			];
		}
		default:
			throw new Error(`Cannot search a Redis value of type ${type}`);
	}
}

/**
 * Everything in every database of the Redis. The key is part of each text, and
 * so is the time it expires, because that tells when it was set.
 */
export async function allKeys(): Promise<Entry[]> {
	const entries: Entry[] = [];
	const [, databases] = await redisClient.config("GET", "databases");
	for (let index = 0; index < Number(databases); index++) {
		const client = redisClient.duplicate({ db: index });
		try {
			let cursor = "0";
			do {
				const [next, keys] = await client.scanBuffer(cursor, "COUNT", 500);
				cursor = next.toString();
				for (const key of keys) {
					const name = key.toString("latin1");
					const expires = await client.pexpiretime(key);
					const texts = await readKey(client, key);
					if (expires > 0) {
						// The milliseconds alone tell nothing about the hour.
						texts.push(`expires ${Math.floor(expires / 1000)}`);
					}
					entries.push(
						...texts.map((text) => ({
							place: `redis ${name}`,
							text: `${name} ${text}`,
						})),
					);
				}
			} while (cursor !== "0");
		} finally {
			client.disconnect();
		}
	}
	return entries;
}

/** Every row of every table the database service holds for projects. */
export async function allProjectRows(
	dbUrl: string,
	databaseIds: string[],
): Promise<Entry[]> {
	const query = async (databaseId: string, statement: string) => {
		const response = await fetch(dbUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				databaseId,
				method: "prepare",
				query: statement,
				params: [],
			}),
		});
		if (!response.ok) {
			throw new Error(`Database service: ${await response.text()}`);
		}
		const { results } = await response.json();
		return results;
	};
	const entries: Entry[] = [];
	for (const databaseId of databaseIds) {
		for (const { name } of await query(
			databaseId,
			"select name from sqlite_master where type = 'table'",
		)) {
			const table = String(name);
			for (const row of await query(databaseId, `select * from "${table}"`)) {
				entries.push({
					place: `${databaseId} ${table}`,
					text: JSON.stringify(row),
				});
			}
		}
	}
	return entries;
}
