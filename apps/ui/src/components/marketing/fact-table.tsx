interface FactTableProps {
	columns: string[];
	rows: string[][];
	/** Source or "last reviewed" note rendered under the table. */
	caption?: string;
}

/**
 * Plain HTML table for limits, prices, and comparisons. Numbers that search and
 * answer engines can quote belong in real table markup, not in styled divs.
 */
export function FactTable({ columns, rows, caption }: FactTableProps) {
	return (
		<figure>
			<div className="overflow-x-auto rounded-lg border border-border">
				<table className="w-full text-left text-sm">
					<thead className="bg-muted/50 text-xs uppercase tracking-widest text-muted-foreground">
						<tr>
							{columns.map((column) => (
								<th
									key={column}
									scope="col"
									className="px-4 py-3 font-semibold"
								>
									{column}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => (
							<tr key={row[0]} className="border-t border-border/60">
								{row.map((cell, index) =>
									index === 0 ? (
										<th
											key={columns[index]}
											scope="row"
											className="px-4 py-3 align-top font-medium text-foreground"
										>
											{cell}
										</th>
									) : (
										<td
											key={columns[index]}
											className="px-4 py-3 align-top text-muted-foreground"
										>
											{cell}
										</td>
									),
								)}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{caption && (
				<figcaption className="mt-3 text-xs text-muted-foreground">
					{caption}
				</figcaption>
			)}
		</figure>
	);
}
