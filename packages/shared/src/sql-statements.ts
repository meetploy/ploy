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
