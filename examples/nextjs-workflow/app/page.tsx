"use client";

import { useState } from "react";

interface WorkflowResult {
	success: boolean;
	executionId?: string;
	execution?: {
		id: string;
		status: string;
		output?: unknown;
	};
	error?: string;
}

export default function HomePage() {
	const [results, setResults] = useState<WorkflowResult[]>([]);
	const [loading, setLoading] = useState(false);
	const [customAction, setCustomAction] = useState("square");
	const [customValue, setCustomValue] = useState("5");
	const [statusId, setStatusId] = useState("");

	async function triggerDefault() {
		setLoading(true);
		try {
			const res = await fetch("/api/workflow");
			const data = await res.json();
			setResults((prev) => [data, ...prev].slice(0, 10));
			if (data.executionId) {
				setStatusId(data.executionId);
			}
		} catch (err) {
			setResults((prev) =>
				[{ success: false, error: String(err) }, ...prev].slice(0, 10),
			);
		}
		setLoading(false);
	}

	async function triggerCustom() {
		setLoading(true);
		try {
			const res = await fetch("/api/workflow", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: customAction,
					value: Number(customValue) || 0,
				}),
			});
			const data = await res.json();
			setResults((prev) => [data, ...prev].slice(0, 10));
			if (data.executionId) {
				setStatusId(data.executionId);
			}
		} catch (err) {
			setResults((prev) =>
				[{ success: false, error: String(err) }, ...prev].slice(0, 10),
			);
		}
		setLoading(false);
	}

	async function checkStatus() {
		if (!statusId) {
			return;
		}
		setLoading(true);
		try {
			const res = await fetch(`/api/workflow?executionId=${statusId}`);
			const data = await res.json();
			setResults((prev) => [data, ...prev].slice(0, 10));
		} catch (err) {
			setResults((prev) =>
				[{ success: false, error: String(err) }, ...prev].slice(0, 10),
			);
		}
		setLoading(false);
	}

	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<h1>Next.js Workflow Example</h1>
			<p style={{ marginBottom: "1.5rem", color: "#666" }}>
				Demonstrates workflow bindings via <code>getPloyContext()</code>
			</p>

			<section
				style={{
					marginBottom: "2rem",
					padding: "1rem",
					border: "1px solid #ddd",
					borderRadius: "8px",
				}}
			>
				<h2 style={{ marginTop: 0 }}>Trigger Default Workflow</h2>
				<button
					onClick={triggerDefault}
					disabled={loading}
					style={{
						padding: "0.5rem 1rem",
						fontSize: "1rem",
						cursor: loading ? "wait" : "pointer",
					}}
				>
					{loading ? "Triggering..." : "Trigger Workflow"}
				</button>
			</section>

			<section
				style={{
					marginBottom: "2rem",
					padding: "1rem",
					border: "1px solid #ddd",
					borderRadius: "8px",
				}}
			>
				<h2 style={{ marginTop: 0 }}>Trigger Custom Workflow</h2>
				<div style={{ marginBottom: "0.5rem" }}>
					<label style={{ display: "block", marginBottom: "0.25rem" }}>
						Action:
					</label>
					<input
						type="text"
						value={customAction}
						onChange={(e) => setCustomAction(e.target.value)}
						style={{ padding: "0.5rem", width: "200px" }}
					/>
				</div>
				<div style={{ marginBottom: "0.5rem" }}>
					<label style={{ display: "block", marginBottom: "0.25rem" }}>
						Value:
					</label>
					<input
						type="number"
						value={customValue}
						onChange={(e) => setCustomValue(e.target.value)}
						style={{ padding: "0.5rem", width: "100px" }}
					/>
				</div>
				<button
					onClick={triggerCustom}
					disabled={loading}
					style={{
						padding: "0.5rem 1rem",
						fontSize: "1rem",
						cursor: loading ? "wait" : "pointer",
					}}
				>
					{loading ? "Triggering..." : "Trigger Custom Workflow"}
				</button>
			</section>

			<section
				style={{
					marginBottom: "2rem",
					padding: "1rem",
					border: "1px solid #ddd",
					borderRadius: "8px",
				}}
			>
				<h2 style={{ marginTop: 0 }}>Check Execution Status</h2>
				<div style={{ marginBottom: "0.5rem" }}>
					<label style={{ display: "block", marginBottom: "0.25rem" }}>
						Execution ID:
					</label>
					<input
						type="text"
						value={statusId}
						onChange={(e) => setStatusId(e.target.value)}
						placeholder="Will auto-fill after trigger"
						style={{ padding: "0.5rem", width: "350px" }}
					/>
				</div>
				<button
					onClick={checkStatus}
					disabled={loading || !statusId}
					style={{
						padding: "0.5rem 1rem",
						fontSize: "1rem",
						cursor: loading || !statusId ? "not-allowed" : "pointer",
						opacity: !statusId ? 0.5 : 1,
					}}
				>
					{loading ? "Checking..." : "Check Status"}
				</button>
			</section>

			{results.length > 0 && (
				<section>
					<h2>Results</h2>
					<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
						{results.map((result, i) => (
							<div
								key={i}
								style={{
									padding: "0.75rem",
									borderRadius: "4px",
									backgroundColor: result.success ? "#e6ffe6" : "#ffe6e6",
									border: `1px solid ${result.success ? "#4caf50" : "#f44336"}`,
									fontFamily: "monospace",
									fontSize: "0.875rem",
								}}
							>
								{result.success ? (
									<>
										{result.executionId && (
											<div>
												<strong>Execution ID:</strong> {result.executionId}
											</div>
										)}
										{result.execution && (
											<>
												<div>
													<strong>Status:</strong> {result.execution.status}
												</div>
												{result.execution.output !== undefined && (
													<div>
														<strong>Output:</strong>{" "}
														{JSON.stringify(result.execution.output)}
													</div>
												)}
											</>
										)}
									</>
								) : (
									<>
										<strong>Error:</strong> {result.error}
									</>
								)}
							</div>
						))}
					</div>
				</section>
			)}
		</main>
	);
}
