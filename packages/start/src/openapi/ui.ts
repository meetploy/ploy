/**
 * Swagger UI server for OpenAPI documentation.
 */

/**
 * Generate HTML for Swagger UI.
 */
function generateSwaggerUIHTML(specUrl: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>API Documentation</title>
  <link rel="stylesheet" type="text/css" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
  <style>
    html { box-sizing: border-box; overflow-y: scroll; }
    *, *:before, *:after { box-sizing: inherit; }
    body { margin: 0; background: #fafafa; }
    .swagger-ui .topbar { display: none; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = function() {
      SwaggerUIBundle({
        url: "${specUrl}",
        dom_id: '#swagger-ui',
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIBundle.SwaggerUIStandalonePreset
        ],
        layout: "BaseLayout",
        deepLinking: true,
        showExtensions: true,
        showCommonExtensions: true
      });
    };
  </script>
</body>
</html>`;
}

/**
 * Serve the Swagger UI HTML page.
 *
 * @param basePath - The base path where OpenAPI spec is served
 * @returns Response with Swagger UI HTML
 */
export function serveSwaggerUI(basePath: string): Response {
	const specUrl = basePath.replace(/\/$/, "");
	const html = generateSwaggerUIHTML(specUrl);

	return new Response(html, {
		headers: { "Content-Type": "text/html" },
	});
}
