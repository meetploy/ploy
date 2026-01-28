"use client";

import { useEffect, useState } from "react";

interface QueueMessage {
	id: string;
	status: string;
	payload: unknown;
	attempt: number;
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

export default function HomePage() {
	const [queueMessages, setQueueMessages] = useState<QueueMessage[]>([]);
	const [workflowExecutions, setWorkflowExecutions] = useState<
		WorkflowExecution[]
	>([]);
	const [loading, setLoading] = useState(false);

	// Auto-refresh every 1 second
	useEffect(() => {
		async function fetchStatus() {
			try {
				const [queueRes, workflowRes] = await Promise.all([
					fetch("/api/queue?list=true"),
					fetch("/api/workflow?list=true"),
				]);

				const queueData = (await queueRes.json()) as {
					messages?: QueueMessage[];
				};
				const workflowData = (await workflowRes.json()) as {
					executions?: WorkflowExecution[];
				};

				setQueueMessages(queueData.messages || []);
				setWorkflowExecutions(workflowData.executions || []);
			} catch {
				// Ignore errors during polling
			}
		}

		fetchStatus();
		const interval = setInterval(fetchStatus, 1000);
		return () => clearInterval(interval);
	}, []);

	async function sendQueueMessage() {
		setLoading(true);
		await fetch("/api/queue");
		setLoading(false);
	}

	async function triggerWorkflow() {
		setLoading(true);
		await fetch("/api/workflow");
		setLoading(false);
	}

	function formatDuration(ms: number): string {
		if (ms < 1000) {
			return `${ms}ms`;
		}
		return `${(ms / 1000).toFixed(1)}s`;
	}

	return (
		<main className="container">
			<style>{`
				.container {
					padding: 2rem;
					max-width: 1200px;
					margin: 0 auto;
					color: light-dark(#1a1a1a, #e5e5e5);
				}
				.subtitle {
					margin-bottom: 1.5rem;
					color: light-dark(#666, #999);
				}
				.grid {
					display: grid;
					grid-template-columns: 1fr 1fr;
					gap: 2rem;
				}
				@media (max-width: 768px) {
					.grid {
						grid-template-columns: 1fr;
					}
				}
				.section {
					padding: 1rem;
					border: 1px solid light-dark(#ddd, #444);
					border-radius: 8px;
					background: light-dark(#fff, #1a1a1a);
				}
				.section h2 {
					margin-top: 0;
					margin-bottom: 1rem;
				}
				.btn {
					padding: 0.5rem 1rem;
					font-size: 1rem;
					border: 1px solid light-dark(#ccc, #555);
					border-radius: 4px;
					background: light-dark(#f5f5f5, #333);
					color: light-dark(#1a1a1a, #e5e5e5);
					cursor: pointer;
					margin-bottom: 1rem;
				}
				.btn:hover:not(:disabled) {
					background: light-dark(#e5e5e5, #444);
				}
				.btn:disabled {
					cursor: wait;
					opacity: 0.7;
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
				.status-processing, .status-running { background: #dbeafe; color: #1e40af; }
				.status-acknowledged, .status-completed { background: #d1fae5; color: #065f46; }
				.status-failed { background: #fee2e2; color: #991b1b; }
				.refresh-indicator {
					font-size: 0.75rem;
					color: light-dark(#888, #666);
				}
				code {
					background: light-dark(#f0f0f0, #333);
					padding: 0.125rem 0.25rem;
					border-radius: 3px;
				}
				.empty {
					color: light-dark(#666, #999);
					font-style: italic;
				}
			`}</style>

			<h1>Next.js Emulator Example</h1>
			<p className="subtitle">
				Demonstrates queue and workflow bindings via{" "}
				<code>getPloyContext()</code>
				<span className="refresh-indicator"> (auto-refreshes every 1s)</span>
			</p>

			<div className="grid">
				<section className="section">
					<h2>Queue</h2>
					<button onClick={sendQueueMessage} disabled={loading} className="btn">
						{loading ? "Sending..." : "Send Queue Message"}
					</button>

					{queueMessages.length > 0 ? (
						<table className="status-table">
							<thead>
								<tr>
									<th>ID</th>
									<th>Status</th>
									<th>Payload</th>
								</tr>
							</thead>
							<tbody>
								{queueMessages.slice(0, 5).map((msg) => (
									<tr key={msg.id}>
										<td>
											<code>{msg.id.slice(0, 8)}...</code>
										</td>
										<td>
											<span
												className={`status-badge status-${msg.status.toLowerCase()}`}
											>
												{msg.status}
											</span>
										</td>
										<td>
											<code>{JSON.stringify(msg.payload).slice(0, 30)}</code>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					) : (
						<p className="empty">No messages yet</p>
					)}
				</section>

				<section className="section">
					<h2>Workflow</h2>
					<button onClick={triggerWorkflow} disabled={loading} className="btn">
						{loading ? "Triggering..." : "Trigger Workflow"}
					</button>

					{workflowExecutions.length > 0 ? (
						<table className="status-table">
							<thead>
								<tr>
									<th>ID</th>
									<th>Status</th>
									<th>Duration</th>
								</tr>
							</thead>
							<tbody>
								{workflowExecutions.slice(0, 5).map((exec) => (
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
										<td>{formatDuration(exec.durationMs)}</td>
									</tr>
								))}
							</tbody>
						</table>
					) : (
						<p className="empty">No executions yet</p>
					)}
				</section>
			</div>
		</main>
	);
}
