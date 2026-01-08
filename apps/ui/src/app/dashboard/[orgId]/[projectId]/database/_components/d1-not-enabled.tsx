"use client";

import { Database } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export function DatabaseNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Database</h2>
				</div>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Database className="h-5 w-5" />
							No Database Bindings Configured
						</CardTitle>
						<CardDescription>
							This project does not have any database bindings configured.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							To use the database feature, add database bindings in your{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								ploy.yaml
							</code>{" "}
							file. For example:
						</p>
						<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
							{`db:
  DB: default
  USERS_DB: users`}
						</pre>
						<p className="mt-3 text-sm text-muted-foreground">
							This creates two database bindings:{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								env.DB
							</code>{" "}
							and{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								env.USERS_DB
							</code>
							. Databases are automatically created when first deployed.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
