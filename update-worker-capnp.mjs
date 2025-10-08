import { writeFileSync } from 'fs';
import { join, relative } from 'path';
import { execSync } from 'child_process';

const WORKER_CAPNP_TEMPLATE = `# Imports the base schema for workerd configuration files.

# Refer to the comments in /src/workerd/server/workerd.capnp for more details.

using Workerd = import "/workerd/workerd.capnp";

const workerExample :Workerd.Config = (

  # Every workerd instance consists of a set of named services. A worker, for instance,
  # is a type of service. Other types of services can include external servers, the
  # ability to talk to a network, or accessing a disk directory. Here we create a single
  # worker service. The configuration details for the worker are defined below.
  services = [
    (name = "main", worker = .worker),

    # Underneath the site worker we have a second service which provides direct access to files on
    # disk. We only configure site-worker to be able to access this (via a binding, below), so it
    # won't be served publicly as-is. (Note that disk access is read-only by default, but there is
    # a \`writable\` option which enables PUT requests.)
    (name = "files", disk = ".open-next/assets"),
  ],

  # Every configuration defines the one or more sockets on which the server will listene.
  # Here, we create a single socket that will listen on localhost port 8080, and will
  # dispatch to the "main" service that we defined above.
  sockets = [ ( name = "http", address = "*:8080", http = (), service = "main" ) ]
);

const worker :Workerd.Worker = (
  modules = [
{{MODULES}}
  ],
  compatibilityDate = "2025-07-01",
  compatibilityFlags = [
    "nodejs_compat",
    "enable_nodejs_http_modules",
    "enable_nodejs_fs_module",
    "enable_nodejs_vm_module",
    "enable_nodejs_process_v2"
  ],
  bindings = [
    # Give this worker permission to request files on disk, via the "site-files" service we
    # defined earlier.
    (name = "files", service = "files"),

    # This worker supports some configuration options via a JSON binding. Here we set the option
    # so that we hide the \`.html\` extension from URLs. (See the code for all config options.)
    (name = "config", json = "{\\"hideHtmlExtension\\": true}")
  ],
);
`;

const rootDir = process.cwd();
const workerCapnpPath = join(rootDir, 'worker.capnp');

console.log('Scanning .open-next directory for server-side modules...');

// Only include server-side modules, not static client assets
const serverPaths = [
	'.open-next/.build',
	'.open-next/cloudflare',
	'.open-next/cloudflare-templates',
	'.open-next/middleware',
	'.open-next/server-functions',
	'.open-next/dynamodb-provider',
	'.open-next/cache',
];

const files = [];
for (const serverPath of serverPaths) {
	try {
		const findCmd = `find "${serverPath}" -type f \\( -name "*.js" -o -name "*.mjs" \\) ! -path "*/node_modules/*" 2>/dev/null | sort`;
		const filesOutput = execSync(findCmd, { encoding: 'utf-8' });
		const pathFiles = filesOutput.trim().split('\n').filter(Boolean);
		files.push(...pathFiles);
	} catch (error) {
		// Path might not exist, skip it
		console.log(`Skipping ${serverPath} (not found)`);
	}
}

console.log(`Found ${files.length} server-side modules`);
console.log('Excluding static client assets from modules (served via files binding)');

const modules = files.map(filePath => {
	const relativePath = relative(rootDir, filePath);
	const moduleName = relativePath.replace(/^\.open-next\//, '');
	return `    (name = "${moduleName}", esModule = embed "${relativePath}")`;
});

const allModules = [
	'    (name = "index.js", esModule = embed ".open-next/index.js")',
	'    (name = "worker.js", esModule = embed ".open-next/worker.js")',
	...modules
];

const moduleLines = allModules.map((m, i) =>
	i === allModules.length - 1 ? m : m + ','
);

const newContent = WORKER_CAPNP_TEMPLATE.replace('{{MODULES}}', moduleLines.join('\n'));

writeFileSync(workerCapnpPath, newContent, 'utf-8');

console.log(`\nUpdated worker.capnp with ${allModules.length} modules`);
console.log(`\nNew worker.capnp content:\n`);
console.log(newContent);
