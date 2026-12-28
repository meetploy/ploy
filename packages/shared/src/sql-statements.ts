const WORD_CHARACTER = /[A-Za-z0-9_$]/;

/**
 * Splits a SQL script into individual statements, ignoring semicolons that
 * appear inside string literals, quoted identifiers, comments, or the
 * `BEGIN ... END` body of a `CREATE TRIGGER` statement.
 */
export function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let current = "";
	let inSingleQuote = false;
	let inDoubleQuote = false;
	let inBacktick = false;
	let inBracket = false;
	let inLineComment = false;
	let inBlockComment = false;
	// A trigger body terminates every statement it contains with its own
	// semicolon, so splitting has to pause until the `END` that closes the
	// body. `CASE` expressions close with `END` too, which is why this is a
	// depth counter rather than a flag.
	let blockDepth = 0;
	let isCreateTrigger = false;
	let firstKeyword: string | null = null;

	const pushStatement = () => {
		const statement = current.trim();
		if (statement.length > 0) {
			statements.push(statement);
		}
		current = "";
		blockDepth = 0;
		isCreateTrigger = false;
		firstKeyword = null;
	};

	for (let index = 0; index < sql.length; index += 1) {
		const char = sql[index] ?? "";
		const nextChar = sql[index + 1] ?? "";

		if (inLineComment) {
			current += char;
			if (char === "\n") {
				inLineComment = false;
			}
			continue;
		}

		if (inBlockComment) {
			current += char;
			if (char === "*" && nextChar === "/") {
				current += nextChar;
				index += 1;
				inBlockComment = false;
			}
			continue;
		}

		const inQuotes = inSingleQuote || inDoubleQuote || inBacktick || inBracket;

		if (!inQuotes) {
			if (char === "-" && nextChar === "-") {
				current += char + nextChar;
				index += 1;
				inLineComment = true;
				continue;
			}

			if (char === "/" && nextChar === "*") {
				current += char + nextChar;
				index += 1;
				inBlockComment = true;
				continue;
			}
		}

		if (char === "'" && !inDoubleQuote && !inBacktick && !inBracket) {
			current += char;
			if (nextChar === "'" && inSingleQuote) {
				current += nextChar;
				index += 1;
				continue;
			}
			inSingleQuote = !inSingleQuote;
			continue;
		}

		if (char === '"' && !inSingleQuote && !inBacktick && !inBracket) {
			current += char;
			if (nextChar === '"' && inDoubleQuote) {
				current += nextChar;
				index += 1;
				continue;
			}
			inDoubleQuote = !inDoubleQuote;
			continue;
		}

		if (char === "`" && !inSingleQuote && !inDoubleQuote && !inBracket) {
			current += char;
			if (nextChar === "`" && inBacktick) {
				current += nextChar;
				index += 1;
				continue;
			}
			inBacktick = !inBacktick;
			continue;
		}

		if (!inSingleQuote && !inDoubleQuote && !inBacktick) {
			// SQLite also accepts `[bracketed]` identifiers, which have no
			// escape form: the first `]` always closes them.
			if (char === "[" && !inBracket) {
				current += char;
				inBracket = true;
				continue;
			}

			if (char === "]" && inBracket) {
				current += char;
				inBracket = false;
				continue;
			}
		}

		// Keywords only carry meaning outside strings and quoted identifiers,
		// and are consumed whole so the scan never starts mid-word.
		if (!inQuotes && WORD_CHARACTER.test(char)) {
			let end = index;
			while (end < sql.length && WORD_CHARACTER.test(sql[end] ?? "")) {
				end += 1;
			}
			const word = sql.slice(index, end);
			const keyword = word.toUpperCase();

			firstKeyword ??= keyword;
			if (keyword === "TRIGGER" && firstKeyword === "CREATE") {
				isCreateTrigger = true;
			}

			if (blockDepth > 0) {
				if (keyword === "BEGIN" || keyword === "CASE") {
					blockDepth += 1;
				} else if (keyword === "END") {
					blockDepth -= 1;
				}
			} else if (keyword === "BEGIN" && isCreateTrigger) {
				blockDepth = 1;
			}

			current += word;
			index = end - 1;
			continue;
		}

		if (char === ";" && !inQuotes && blockDepth === 0) {
			pushStatement();
			continue;
		}

		current += char;
	}

	pushStatement();

	return statements;
}

/**
 * The bare keywords and identifiers of a SQL text, uppercased, skipping string
 * literals, quoted identifiers, blob literals and comments.
 */
function sqlWords(sql: string): string[] {
	const words: string[] = [];
	let index = 0;

	while (index < sql.length) {
		const char = sql[index] ?? "";
		const nextChar = sql[index + 1] ?? "";

		if (char === "-" && nextChar === "-") {
			const end = sql.indexOf("\n", index + 2);
			index = end === -1 ? sql.length : end + 1;
			continue;
		}

		if (char === "/" && nextChar === "*") {
			const end = sql.indexOf("*/", index + 2);
			index = end === -1 ? sql.length : end + 2;
			continue;
		}

		const closing =
			char === "'" || char === '"' || char === "`"
				? char
				: char === "["
					? "]"
					: null;
		if (closing) {
			index += 1;
			while (index < sql.length) {
				if (sql[index] === closing) {
					// A doubled quote is an escaped quote inside the literal.
					if (closing !== "]" && sql[index + 1] === closing) {
						index += 2;
						continue;
					}
					break;
				}
				index += 1;
			}
			index += 1;
			continue;
		}

		if (WORD_CHARACTER.test(char)) {
			let end = index;
			while (end < sql.length && WORD_CHARACTER.test(sql[end] ?? "")) {
				end += 1;
			}
			words.push(sql.slice(index, end).toUpperCase());
			index = end;
			continue;
		}

		index += 1;
	}

	return words;
}

// PRAGMAs that only report on the database, whatever argument they are given.
// Every other PRAGMA may change a setting or run an action (`optimize`,
// `wal_checkpoint`, `journal_mode(WAL)`), so it counts as a write.
const READ_ONLY_PRAGMAS = new Set([
	"COLLATION_LIST",
	"COMPILE_OPTIONS",
	"DATABASE_LIST",
	"FOREIGN_KEY_CHECK",
	"FOREIGN_KEY_LIST",
	"FUNCTION_LIST",
	"INDEX_INFO",
	"INDEX_LIST",
	"INDEX_XINFO",
	"INTEGRITY_CHECK",
	"MODULE_LIST",
	"PRAGMA_LIST",
	"QUICK_CHECK",
	"TABLE_INFO",
	"TABLE_LIST",
	"TABLE_XINFO",
]);

function isReadOnlyWords(words: string[]): boolean {
	const [first, second, third] = words;
	switch (first) {
		// EXPLAIN compiles the statement it wraps without running it.
		case "SELECT":
		case "VALUES":
		case "EXPLAIN":
			return true;
		case "WITH":
			// A common table expression can lead into a write.
			return !words.some(
				(word, index) =>
					word === "INSERT" ||
					word === "UPDATE" ||
					word === "DELETE" ||
					(word === "REPLACE" && words[index + 1] === "INTO"),
			);
		case "PRAGMA":
			// `PRAGMA schema.name` names the pragma in the third word.
			return (
				READ_ONLY_PRAGMAS.has(second ?? "") ||
				READ_ONLY_PRAGMAS.has(third ?? "")
			);
		default:
			return false;
	}
}

/**
 * Whether every statement in `sql` only reads. Anything that is not a plain
 * `SELECT`, `VALUES`, `EXPLAIN`, a `WITH` query without a write, or an
 * informational `PRAGMA` counts as a write, so an unknown form errs towards
 * asking for confirmation.
 */
export function isReadOnlySql(sql: string): boolean {
	const statements = splitSqlStatements(sql)
		.map((statement) => sqlWords(statement))
		.filter((words) => words.length > 0);
	return (
		statements.length > 0 && statements.every((words) => isReadOnlyWords(words))
	);
}

/**
 * The first statement form in `sql` that reaches outside its own database:
 * `ATTACH`/`DETACH` open other database files on the connection and
 * `VACUUM ... INTO` writes a copy to an arbitrary path. Tenant databases share
 * one process, so none of them may run.
 */
export function findForbiddenSqlStatement(sql: string): string | null {
	const words = sqlWords(sql);

	for (const keyword of ["ATTACH", "DETACH"]) {
		if (words.includes(keyword)) {
			return keyword;
		}
	}

	const vacuum = words.indexOf("VACUUM");
	if (vacuum !== -1 && words.indexOf("INTO", vacuum) !== -1) {
		return "VACUUM INTO";
	}

	return null;
}
