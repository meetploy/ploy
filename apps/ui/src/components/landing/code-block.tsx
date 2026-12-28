const TOKEN = /(\/\/.*|"[^"\n]*"|`[^`]*`)/;

function tokenClass(token: string) {
	if (token.startsWith("//")) {
		return "text-muted-foreground";
	}
	if (token.startsWith('"') || token.startsWith("`")) {
		return "text-emerald-700 dark:text-emerald-400";
	}
	return undefined;
}

export function CodeBlock({
	code,
	className,
}: {
	code: string;
	className: string;
}) {
	return (
		<pre
			tabIndex={0}
			className={`overflow-x-auto font-mono text-[0.8125rem] leading-6 [tab-size:2] ${className}`}
		>
			<code>
				{code.split(TOKEN).map((token, index) => (
					<span key={index} className={tokenClass(token)}>
						{token}
					</span>
				))}
			</code>
		</pre>
	);
}
