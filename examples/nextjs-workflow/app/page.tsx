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
		<main className="container">
			<style>{`
				.container {
					padding: 2rem;
					max-width: 800px;
					margin: 0 auto;
					color: light-dark(#1a1a1a, #e5e5e5);
				}
				.subtitle {
					margin-bottom: 1.5rem;
					color: light-dark(#666, #999);
				}
				.section {
					margin-bottom: 2rem;
					padding: 1rem;
					border: 1px solid light-dark(#ddd, #444);
					border-radius: 8px;
					background: light-dark(#fff, #1a1a1a);
				}
				.section h2 {
					margin-top: 0;
				}
				.field {
					margin-bottom: 0.5rem;
				}
				.field label {
					display: block;
					margin-bottom: 0.25rem;
				}
				.input {
					padding: 0.5rem;
					border: 1px solid light-dark(#ccc, #555);
					border-radius: 4px;
					background: light-dark(#fff, #2a2a2a);
					color: light-dark(#1a1a1a, #e5e5e5);
				}
				.input::placeholder {
					color: light-dark(#999, #666);
				}
				.btn {
					padding: 0.5rem 1rem;
					font-size: 1rem;
					border: 1px solid light-dark(#ccc, #555);
					border-radius: 4px;
					background: light-dark(#f5f5f5, #333);
					color: light-dark(#1a1a1a, #e5e5e5);
					cursor: pointer;
				}
				.btn:hover:not(:disabled) {
					background: light-dark(#e5e5e5, #444);
				}
				.btn:disabled {
					cursor: wait;
					opacity: 0.7;
				}
				.btn-disabled {
					cursor: not-allowed;
					opacity: 0.5;
				}
				.results {
					display: flex;
					flex-direction: column;
					gap: 8px;
				}
				.result {
					padding: 0.75rem;
					border-radius: 4px;
					font-family: monospace;
					font-size: 0.875rem;
					color: #1a1a1a;
				}
				.result-success {
					background-color: #d4edda;
					border: 1px solid #28a745;
				}
				.result-error {
					background-color: #f8d7da;
					border: 1px solid #dc3545;
				}
				code {
					background: light-dark(#f0f0f0, #333);
					padding: 0.125rem 0.25rem;
					border-radius: 3px;
				}
			`}</style>

			<h1>Next.js Workflow Example</h1>
			<p className="subtitle">
				Demonstrates workflow bindings via <code>getPloyContext()</code>
			</p>

			<section className="section">
				<h2>Trigger Default Workflow</h2>
				<button onClick={triggerDefault} disabled={loading} className="btn">
					{loading ? "Triggering..." : "Trigger Workflow"}
				</button>
			</section>

			<section className="section">
				<h2>Trigger Custom Workflow</h2>
				<div className="field">
					<label>Action:</label>
					<input
						type="text"
						value={customAction}
						onChange={(e) => setCustomAction(e.target.value)}
						className="input"
						style={{ width: "200px" }}
					/>
				</div>
				<div className="field">
					<label>Value:</label>
					<input
						type="number"
						value={customValue}
						onChange={(e) => setCustomValue(e.target.value)}
						className="input"
						style={{ width: "100px" }}
					/>
				</div>
				<button onClick={triggerCustom} disabled={loading} className="btn">
					{loading ? "Triggering..." : "Trigger Custom Workflow"}
				</button>
			</section>

			<section className="section">
				<h2>Check Execution Status</h2>
				<div className="field">
					<label>Execution ID:</label>
					<input
						type="text"
						value={statusId}
						onChange={(e) => setStatusId(e.target.value)}
						placeholder="Will auto-fill after trigger"
						className="input"
						style={{ width: "350px" }}
					/>
				</div>
				<button
					onClick={checkStatus}
					disabled={loading || !statusId}
					className={`btn ${!statusId ? "btn-disabled" : ""}`}
				>
					{loading ? "Checking..." : "Check Status"}
				</button>
			</section>

			{results.length > 0 && (
				<section>
					<h2>Results</h2>
					<div className="results">
						{results.map((result, i) => (
							<div
								key={i}
								className={`result ${result.success ? "result-success" : "result-error"}`}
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
