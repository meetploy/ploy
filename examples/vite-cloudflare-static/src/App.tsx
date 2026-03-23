import { useEffect, useState } from "react";

interface ApiResponse {
	message: string;
	pathname: string;
}

function App() {
	const [apiResponse, setApiResponse] = useState<ApiResponse | null>(null);

	useEffect(() => {
		let cancelled = false;

		async function load() {
			const response = await fetch("/api/hello");
			const data = (await response.json()) as ApiResponse;
			if (!cancelled) {
				setApiResponse(data);
			}
		}

		void load();

		return () => {
			cancelled = true;
		};
	}, []);

	return (
		<div>
			<h1>Vite Cloudflare Worker App</h1>
			<p data-testid="pathname">{window.location.pathname}</p>
			<p data-testid="api-message">
				{apiResponse?.message ?? "Loading worker response..."}
			</p>
		</div>
	);
}

export default App;
