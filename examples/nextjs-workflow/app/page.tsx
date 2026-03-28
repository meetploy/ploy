"use client";

import { useEffect, useState } from "react";

interface WorkflowResult {
	success: boolean;
	executionId?: string;
	execution?: {
		id: string;
		status: string;
		input?: unknown;
		output?: unknown;
	};
	steps?: WorkflowStep[];
	error?: string;
}

interface WorkflowStep {
	id: string;
	stepName: string;
	stepIndex: number;
	status: string;
	input?: unknown;
	output?: unknown;
	errorMessage?: string | null;
	durationMs: number | null;
	attempt?: number | null;
	maxRetries?: number | null;
	createdAt: string;
}

interface WorkflowExecution {
	id: string;
	status: string;
	stepsCompleted: number;
	stepsCount: number;
	durationMs: number;
	createdAt: string;
}

interface WorkflowStatus {
	success: boolean;
	executions?: WorkflowExecution[];
	error?: string;
}

export default function HomePage() {
	const [results, setResults] = useState<WorkflowResult[]>([]);
	const [workflowStatus, setWorkflowStatus] = useState<WorkflowStatus | null>(
		null,
	);
	const [selectedExecution, setSelectedExecution] =
		useState<WorkflowResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [customAction, setCustomAction] = useState("square");
	const [customValue, setCustomValue] = useState("5");
	const [statusId, setStatusId] = useState("");

	// Auto-refresh workflow status every 1 second
	useEffect(() => {
		async function fetchStatus() {
			try {
				const res = await fetch("/api/workflow?list=true");
				const rawData: unknown = await res.json();
				const data = rawData as WorkflowStatus;
				setWorkflowStatus(data);
			} catch {
				// Ignore errors during polling
			}
		}

		void fetchStatus();
		const interval = setInterval(() => {
			void fetchStatus();
		}, 1000);
		return () => {
			clearInterval(interval);
		};
	}, []);

	useEffect(() => {
		if (!statusId) {
			setSelectedExecution(null);
			return;
		}

		let cancelled = false;

		async function fetchExecutionDetails() {
			try {
				const res = await fetch(`/api/workflow?executionId=${statusId}`);
				const rawData: unknown = await res.json();
				const data = rawData as WorkflowResult;
				if (!cancelled && data.success) {
					setSelectedExecution(data);
				}
			} catch {
				// Ignore polling errors while the workflow is still booting.
			}
		}

		void fetchExecutionDetails();
		const interval = setInterval(() => {
			void fetchExecutionDetails();
		}, 1000);

		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	}, [statusId]);

	async function triggerDefault() {
		setLoading(true);
		try {
			const res = await fetch("/api/workflow");
			const rawData: unknown = await res.json();
			const data = rawData as WorkflowResult;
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
			const rawData: unknown = await res.json();
			const data = rawData as WorkflowResult;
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
			const rawData: unknown = await res.json();
			const data = rawData as WorkflowResult;
			setResults((prev) => [data, ...prev].slice(0, 10));
		} catch (err) {
			setResults((prev) =>
				[{ success: false, error: String(err) }, ...prev].slice(0, 10),
			);
		}
		setLoading(false);
	}

	function formatDuration(ms: number): string {
		if (ms < 1000) {
			return `${String(ms)}ms`;
		}
		return `${(ms / 1000).toFixed(1)}s`;
	}

	function renderJsonBlock(value: unknown, title: string) {
		if (value === null || value === undefined) {
			return null;
		}

		return (
			<details>
				<summary>{title}</summary>
				<pre className="json-block">{JSON.stringify(value, null, 2)}</pre>
			</details>
		);
	}

	return (
		<main className="container">
			<style>{`
				.container {
					padding: 2rem;
					max-width: 900px;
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
				.execution-grid {
					display: grid;
					gap: 1rem;
					grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
				}
				.execution-metric {
					padding: 0.75rem;
					border-radius: 6px;
					background: light-dark(#f8f8f8, #222);
					border: 1px solid light-dark(#e3e3e3, #333);
				}
				.step-list {
					display: flex;
					flex-direction: column;
					gap: 0.75rem;
				}
				.step-card {
					padding: 0.75rem;
					border: 1px solid light-dark(#ddd, #444);
					border-radius: 8px;
					background: light-dark(#fafafa, #202020);
				}
				.step-meta {
					display: flex;
					flex-wrap: wrap;
					gap: 0.5rem 1rem;
					font-size: 0.8rem;
					color: light-dark(#555, #aaa);
					margin-bottom: 0.5rem;
				}
				.json-block {
					margin-top: 0.5rem;
					padding: 0.75rem;
					border-radius: 6px;
					background: light-dark(#f5f5f5, #111);
					overflow-x: auto;
				}
				code {
					background: light-dark(#f0f0f0, #333);
					padding: 0.125rem 0.25rem;
					border-radius: 3px;
				}
				.status-table {
					width: 100%;
					border-collapse: collapse;
					font-size: 0.875rem;
				}
				.status-table th, .status-table td {
					padding: 0.5rem;
					text-align: left;
					border-bottom: 1px solid light-dark(#ddd, #444);
				}
				.status-table th {
					font-weight: 600;
					background: light-dark(#f5f5f5, #222);
				}
				.status-badge {
					display: inline-block;
					padding: 0.125rem 0.5rem;
					border-radius: 4px;
					font-size: 0.75rem;
					font-weight: 500;
				}
				.status-pending { background: #fef3c7; color: #92400e; }
				.status-running { background: #dbeafe; color: #1e40af; }
				.status-completed { background: #d1fae5; color: #065f46; }
				.status-failed { background: #fee2e2; color: #991b1b; }
				.refresh-indicator {
					font-size: 0.75rem;
					color: light-dark(#888, #666);
				}
			`}</style>

			<h1>Next.js Workflow Example</h1>
			<p className="subtitle">
				Demonstrates workflow bindings via <code>getPloyContext()</code>
			</p>

			<section className="section">
				<h2>Trigger Default Workflow</h2>
				<button
					onClick={() => {
						void triggerDefault();
					}}
					disabled={loading}
					className="btn"
				>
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
						onChange={(e) => {
							setCustomAction(e.target.value);
						}}
						className="input"
						style={{ width: "200px" }}
					/>
				</div>
				<div className="field">
					<label>Value:</label>
					<input
						type="number"
						value={customValue}
						onChange={(e) => {
							setCustomValue(e.target.value);
						}}
						className="input"
						style={{ width: "100px" }}
					/>
				</div>
				<button
					onClick={() => {
						void triggerCustom();
					}}
					disabled={loading}
					className="btn"
				>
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
						onChange={(e) => {
							setStatusId(e.target.value);
						}}
						placeholder="Will auto-fill after trigger"
						className="input"
						style={{ width: "350px" }}
					/>
				</div>
				<button
					onClick={() => {
						void checkStatus();
					}}
					disabled={loading || !statusId}
					className={`btn ${!statusId ? "btn-disabled" : ""}`}
				>
					{loading ? "Checking..." : "Check Status"}
				</button>
			</section>

			{results.length > 0 && (
				<section>
					<h2>Trigger Results</h2>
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

			<section className="section">
				<h2>
					Workflow Executions{" "}
					<span className="refresh-indicator">(auto-refreshes every 1s)</span>
				</h2>
				{workflowStatus?.executions?.length ? (
					<table className="status-table">
						<thead>
							<tr>
								<th>ID</th>
								<th>Status</th>
								<th>Steps</th>
								<th>Duration</th>
								<th>Created</th>
							</tr>
						</thead>
						<tbody>
							{workflowStatus.executions.map((exec) => (
								<tr key={exec.id}>
									<td>
										<code>{exec.id.slice(0, 8)}...</code>
									</td>
									<td>
										<span
											className={`status-badge status-${exec.status.toLowerCase()}`}
										>
											{exec.status}
										</span>
									</td>
									<td>
										{exec.stepsCompleted}/{exec.stepsCount}
									</td>
									<td>{formatDuration(exec.durationMs)}</td>
									<td>{new Date(exec.createdAt).toLocaleTimeString()}</td>
								</tr>
							))}
						</tbody>
					</table>
				) : (
					<p style={{ color: "light-dark(#666, #999)" }}>
						No workflow executions yet. Trigger a workflow below.
					</p>
				)}
			</section>

			{selectedExecution?.execution && (
				<section className="section">
					<h2>Selected Execution</h2>
					<div className="execution-grid">
						<div className="execution-metric">
							<div>
								<strong>ID:</strong>{" "}
								<code>{selectedExecution.execution.id}</code>
							</div>
							<div>
								<strong>Status:</strong> {selectedExecution.execution.status}
							</div>
						</div>
						<div className="execution-metric">
							{renderJsonBlock(
								selectedExecution.execution.input,
								"Execution input",
							)}
							{renderJsonBlock(
								selectedExecution.execution.output,
								"Execution output",
							)}
						</div>
					</div>

					<h3>Step Timeline</h3>
					{selectedExecution.steps?.length ? (
						<div className="step-list">
							{selectedExecution.steps.map((step) => (
								<div key={`${step.id}-${step.stepIndex}`} className="step-card">
									<div>
										<strong>{step.stepName}</strong> ({step.status})
									</div>
									<div className="step-meta">
										<span>Step {step.stepIndex + 1}</span>
										<span>
											Duration:{" "}
											{step.durationMs === null
												? "pending"
												: formatDuration(step.durationMs)}
										</span>
										{step.attempt !== null &&
											step.attempt !== undefined &&
											step.maxRetries !== null &&
											step.maxRetries !== undefined && (
												<span>
													Attempt {step.attempt}/{step.maxRetries + 1}
												</span>
											)}
										<span>{new Date(step.createdAt).toLocaleTimeString()}</span>
									</div>
									{step.errorMessage && (
										<div className="result result-error">
											<strong>Error:</strong> {step.errorMessage}
										</div>
									)}
									{renderJsonBlock(step.input, "Step input")}
									{renderJsonBlock(step.output, "Step output")}
								</div>
							))}
						</div>
					) : (
						<p style={{ color: "light-dark(#666, #999)" }}>
							Step details appear here when the emulator API is available.
						</p>
					)}
				</section>
			)}
		</main>
	);
}
