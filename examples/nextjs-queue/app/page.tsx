"use client";

import { useEffect, useState } from "react";

interface QueueResult {
	success: boolean;
	messageId?: string;
	error?: string;
}

interface QueueMessage {
	id: string;
	status: string;
	payload: unknown;
	attempt: number;
	createdAt: string;
}

interface QueueStatus {
	success: boolean;
	messages?: QueueMessage[];
	error?: string;
}

export default function HomePage() {
	const [results, setResults] = useState<QueueResult[]>([]);
	const [queueStatus, setQueueStatus] = useState<QueueStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [customAction, setCustomAction] = useState("custom");
	const [customData, setCustomData] = useState('{"key": "value"}');

	// Auto-refresh queue status every 1 second
	useEffect(() => {
		async function fetchStatus() {
			try {
				const res = await fetch("/api/queue?list=true");
				const rawData: unknown = await res.json();
				const data = rawData as QueueStatus;
				setQueueStatus(data);
			} catch {
				// Ignore errors during polling
			}
		}

		fetchStatus();
		const interval = setInterval(fetchStatus, 1000);
		return () => {
			clearInterval(interval);
		};
	}, []);

	async function sendTestMessage() {
		setLoading(true);
		try {
			const res = await fetch("/api/queue");
			const rawData: unknown = await res.json();
			const data = rawData as QueueResult;
			setResults((prev) => [data, ...prev].slice(0, 10));
		} catch (err) {
			setResults((prev) =>
				[{ success: false, error: String(err) }, ...prev].slice(0, 10),
			);
		}
		setLoading(false);
	}

	async function sendCustomMessage() {
		setLoading(true);
		try {
			let parsedData;
			try {
				parsedData = JSON.parse(customData);
			} catch {
				parsedData = { raw: customData };
			}
			const res = await fetch("/api/queue", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: customAction, data: parsedData }),
			});
			const rawData: unknown = await res.json();
			const data = rawData as QueueResult;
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
				.status-processing { background: #dbeafe; color: #1e40af; }
				.status-acknowledged { background: #d1fae5; color: #065f46; }
				.status-failed { background: #fee2e2; color: #991b1b; }
				.refresh-indicator {
					font-size: 0.75rem;
					color: light-dark(#888, #666);
				}
			`}</style>

			<h1>Next.js Queue Example</h1>
			<p className="subtitle">
				Demonstrates queue bindings via <code>getPloyContext()</code>
			</p>

			<section className="section">
				<h2>Send Test Message</h2>
				<button onClick={sendTestMessage} disabled={loading} className="btn">
					{loading ? "Sending..." : "Send Test Message"}
				</button>
			</section>

			<section className="section">
				<h2>Send Custom Message</h2>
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
					<label>Data (JSON):</label>
					<textarea
						value={customData}
						onChange={(e) => {
							setCustomData(e.target.value);
						}}
						className="input"
						style={{ width: "300px", height: "60px" }}
					/>
				</div>
				<button onClick={sendCustomMessage} disabled={loading} className="btn">
					{loading ? "Sending..." : "Send Custom Message"}
				</button>
			</section>

			{results.length > 0 && (
				<section>
					<h2>Send Results</h2>
					<div className="results">
						{results.map((result, i) => (
							<div
								key={i}
								className={`result ${result.success ? "result-success" : "result-error"}`}
							>
								{result.success ? (
									<>
										<strong>Message ID:</strong> {result.messageId}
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

			<section className="section mt-4">
				<h2>
					Queue Status{" "}
					<span className="refresh-indicator">(auto-refreshes every 1s)</span>
				</h2>
				{queueStatus?.messages?.length ? (
					<table className="status-table">
						<thead>
							<tr>
								<th>ID</th>
								<th>Status</th>
								<th>Payload</th>
								<th>Attempt</th>
								<th>Created</th>
							</tr>
						</thead>
						<tbody>
							{queueStatus.messages.map((msg) => (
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
										<code>{JSON.stringify(msg.payload).slice(0, 40)}</code>
									</td>
									<td>{msg.attempt}</td>
									<td>{new Date(msg.createdAt).toLocaleTimeString()}</td>
								</tr>
							))}
						</tbody>
					</table>
				) : (
					<p style={{ color: "light-dark(#666, #999)" }}>
						No messages in queue yet. Send a message below.
					</p>
				)}
			</section>
		</main>
	);
}
