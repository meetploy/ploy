import fs from "fs";

import { app, config } from "@/index.js";

// Generate OpenAPI spec
const spec = app.getOpenAPIDocument(config);

// Write to file
fs.writeFileSync("openapi.json", JSON.stringify(spec, null, 2));

console.log("OpenAPI spec generated at openapi.json");