import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { AuthProvider } from "@meetploy/auth-react";

import App from "./App.tsx";
import "./styles.css";

const rootElement = document.getElementById("root");

if (!rootElement) {
	throw new Error("Root element not found");
}

createRoot(rootElement).render(
	<StrictMode>
		<AuthProvider appearance={{ variables: { colorPrimary: "#4f46e5" } }}>
			<App />
		</AuthProvider>
	</StrictMode>,
);
