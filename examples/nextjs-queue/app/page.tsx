"use client";

import { useState } from "react";

interface QueueResult {
	success: boolean;
	messageId?: string;
	error?: string;
}

export default function HomePage() {
	const [results, setResults] = useState<QueueResult[]>([]);
	const [loading, setLoading] = useState(false);
	const [customAction, setCustomAction] = useState("custom");
	const [customData, setCustomData] = useState('{"key": "value"}');

	async function sendTestMessage() {
		setLoading(true);
		try {
			const res = await fetch("/api/queue");
			const data = await res.json();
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
			<h1>Next.js Queue Example</h1>
			<p style={{ marginBottom: "1.5rem", color: "#666" }}>
				Demonstrates queue bindings via <code>getPloyContext()</code>
			</p>

			<section
				style={{
					marginBottom: "2rem",
					padding: "1rem",
					border: "1px solid #ddd",
					borderRadius: "8px",
				}}
			>
				<h2 style={{ marginTop: 0 }}>Send Test Message</h2>
				<button
					onClick={sendTestMessage}
					disabled={loading}
					style={{
						padding: "0.5rem 1rem",
						fontSize: "1rem",
						cursor: loading ? "wait" : "pointer",
					}}
				>
					{loading ? "Sending..." : "Send Test Message"}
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
				<h2 style={{ marginTop: 0 }}>Send Custom Message</h2>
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
						Data (JSON):
					</label>
					<textarea
						value={customData}
						onChange={(e) => setCustomData(e.target.value)}
						style={{ padding: "0.5rem", width: "300px", height: "60px" }}
					/>
				</div>
				<button
					onClick={sendCustomMessage}
					disabled={loading}
					style={{
						padding: "0.5rem 1rem",
						fontSize: "1rem",
						cursor: loading ? "wait" : "pointer",
					}}
				>
					{loading ? "Sending..." : "Send Custom Message"}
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
		</main>
	);
}
