# Imports the base schema for workerd configuration files.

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
    # a `writable` option which enables PUT requests.)
    (name = "files", disk = ".open-next/assets"),
  ],

  # Every configuration defines the one or more sockets on which the server will listene.
  # Here, we create a single socket that will listen on localhost port 8080, and will
  # dispatch to the "main" service that we defined above.
  sockets = [ ( name = "http", address = "*:8080", http = (), service = "main" ) ]
);

const worker :Workerd.Worker = (
  modules = [
    (name = "index.js", esModule = embed ".open-next/index.js"),
    (name = ".build/durable-objects/bucket-cache-purge.js", esModule = embed ".open-next/.build/durable-objects/bucket-cache-purge.js"),
    (name = ".build/durable-objects/queue.js", esModule = embed ".open-next/.build/durable-objects/queue.js"),
    (name = ".build/durable-objects/sharded-tag-cache.js", esModule = embed ".open-next/.build/durable-objects/sharded-tag-cache.js"),
    (name = ".build/open-next.config.edge.mjs", esModule = embed ".open-next/.build/open-next.config.edge.mjs"),
    (name = ".build/open-next.config.mjs", esModule = embed ".open-next/.build/open-next.config.mjs"),
    (name = "assets/_next/static/chunks/4bd1b696-cf72ae8a39fa05aa.js", esModule = embed ".open-next/assets/_next/static/chunks/4bd1b696-cf72ae8a39fa05aa.js"),
    (name = "assets/_next/static/chunks/63-e830d34011207317.js", esModule = embed ".open-next/assets/_next/static/chunks/63-e830d34011207317.js"),
    (name = "assets/_next/static/chunks/964-7a34cadcb7695cec.js", esModule = embed ".open-next/assets/_next/static/chunks/964-7a34cadcb7695cec.js"),
    (name = "assets/_next/static/chunks/app/_not-found/page-058d0b1b2fc0fe1d.js", esModule = embed ".open-next/assets/_next/static/chunks/app/_not-found/page-058d0b1b2fc0fe1d.js"),
    (name = "assets/_next/static/chunks/app/layout-5d78fb957f143046.js", esModule = embed ".open-next/assets/_next/static/chunks/app/layout-5d78fb957f143046.js"),
    (name = "assets/_next/static/chunks/app/page-3ab943eba96d5c7f.js", esModule = embed ".open-next/assets/_next/static/chunks/app/page-3ab943eba96d5c7f.js"),
    (name = "assets/_next/static/chunks/framework-7c95b8e5103c9e90.js", esModule = embed ".open-next/assets/_next/static/chunks/framework-7c95b8e5103c9e90.js"),
    (name = "assets/_next/static/chunks/main-app-bc4d9ececa9ff009.js", esModule = embed ".open-next/assets/_next/static/chunks/main-app-bc4d9ececa9ff009.js"),
    (name = "assets/_next/static/chunks/main-ba974c396c7b6a55.js", esModule = embed ".open-next/assets/_next/static/chunks/main-ba974c396c7b6a55.js"),
    (name = "assets/_next/static/chunks/pages/_app-0a0020ddd67f79cf.js", esModule = embed ".open-next/assets/_next/static/chunks/pages/_app-0a0020ddd67f79cf.js"),
    (name = "assets/_next/static/chunks/pages/_error-03529f2c21436739.js", esModule = embed ".open-next/assets/_next/static/chunks/pages/_error-03529f2c21436739.js"),
    (name = "assets/_next/static/chunks/polyfills-42372ed130431b0a.js", esModule = embed ".open-next/assets/_next/static/chunks/polyfills-42372ed130431b0a.js"),
    (name = "assets/_next/static/chunks/webpack-272b44dd0cfe77c4.js", esModule = embed ".open-next/assets/_next/static/chunks/webpack-272b44dd0cfe77c4.js"),
    (name = "assets/_next/static/WLscoXRnbeZWckxm5GWwg/_buildManifest.js", esModule = embed ".open-next/assets/_next/static/WLscoXRnbeZWckxm5GWwg/_buildManifest.js"),
    (name = "assets/_next/static/WLscoXRnbeZWckxm5GWwg/_ssgManifest.js", esModule = embed ".open-next/assets/_next/static/WLscoXRnbeZWckxm5GWwg/_ssgManifest.js"),
    (name = "cloudflare-templates/images.js", esModule = embed ".open-next/cloudflare-templates/images.js"),
    (name = "cloudflare-templates/init.js", esModule = embed ".open-next/cloudflare-templates/init.js"),
    (name = "cloudflare-templates/shims/empty.js", esModule = embed ".open-next/cloudflare-templates/shims/empty.js"),
    (name = "cloudflare-templates/shims/env.js", esModule = embed ".open-next/cloudflare-templates/shims/env.js"),
    (name = "cloudflare-templates/shims/fetch.js", esModule = embed ".open-next/cloudflare-templates/shims/fetch.js"),
    (name = "cloudflare-templates/shims/throw.js", esModule = embed ".open-next/cloudflare-templates/shims/throw.js"),
    (name = "cloudflare-templates/skew-protection.js", esModule = embed ".open-next/cloudflare-templates/skew-protection.js"),
    (name = "cloudflare-templates/worker.js", esModule = embed ".open-next/cloudflare-templates/worker.js"),
    (name = "cloudflare/images.js", esModule = embed ".open-next/cloudflare/images.js"),
    (name = "cloudflare/init.js", esModule = embed ".open-next/cloudflare/init.js"),
    (name = "cloudflare/next-env.mjs", esModule = embed ".open-next/cloudflare/next-env.mjs"),
    (name = "cloudflare/skew-protection.js", esModule = embed ".open-next/cloudflare/skew-protection.js"),
    (name = "dynamodb-provider/open-next.config.mjs", esModule = embed ".open-next/dynamodb-provider/open-next.config.mjs"),
    (name = "middleware/handler.mjs", esModule = embed ".open-next/middleware/handler.mjs"),
    (name = "middleware/open-next.config.mjs", esModule = embed ".open-next/middleware/open-next.config.mjs"),
    (name = "server-functions/default/.next/server/app/_not-found/page_client-reference-manifest.js", esModule = embed ".open-next/server-functions/default/.next/server/app/_not-found/page_client-reference-manifest.js"),
    (name = "server-functions/default/.next/server/app/_not-found/page.js", esModule = embed ".open-next/server-functions/default/.next/server/app/_not-found/page.js"),
    (name = "server-functions/default/.next/server/app/favicon.ico/route.js", esModule = embed ".open-next/server-functions/default/.next/server/app/favicon.ico/route.js"),
    (name = "server-functions/default/.next/server/app/page_client-reference-manifest.js", esModule = embed ".open-next/server-functions/default/.next/server/app/page_client-reference-manifest.js"),
    (name = "server-functions/default/.next/server/app/page.js", esModule = embed ".open-next/server-functions/default/.next/server/app/page.js"),
    (name = "server-functions/default/.next/server/chunks/40.js", esModule = embed ".open-next/server-functions/default/.next/server/chunks/40.js"),
    (name = "server-functions/default/.next/server/chunks/548.js", esModule = embed ".open-next/server-functions/default/.next/server/chunks/548.js"),
    (name = "server-functions/default/.next/server/chunks/985.js", esModule = embed ".open-next/server-functions/default/.next/server/chunks/985.js"),
    (name = "server-functions/default/.next/server/middleware-build-manifest.js", esModule = embed ".open-next/server-functions/default/.next/server/middleware-build-manifest.js"),
    (name = "server-functions/default/.next/server/middleware-react-loadable-manifest.js", esModule = embed ".open-next/server-functions/default/.next/server/middleware-react-loadable-manifest.js"),
    (name = "server-functions/default/.next/server/next-font-manifest.js", esModule = embed ".open-next/server-functions/default/.next/server/next-font-manifest.js"),
    (name = "server-functions/default/.next/server/pages/_app.js", esModule = embed ".open-next/server-functions/default/.next/server/pages/_app.js"),
    (name = "server-functions/default/.next/server/pages/_document.js", esModule = embed ".open-next/server-functions/default/.next/server/pages/_document.js"),
    (name = "server-functions/default/.next/server/pages/_error.js", esModule = embed ".open-next/server-functions/default/.next/server/pages/_error.js"),
    (name = "server-functions/default/.next/server/server-reference-manifest.js", esModule = embed ".open-next/server-functions/default/.next/server/server-reference-manifest.js"),
    (name = "server-functions/default/.next/server/webpack-runtime.js", esModule = embed ".open-next/server-functions/default/.next/server/webpack-runtime.js"),
    (name = "server-functions/default/handler.mjs", esModule = embed ".open-next/server-functions/default/handler.mjs"),
    (name = "server-functions/default/index.mjs", esModule = embed ".open-next/server-functions/default/index.mjs"),
    (name = "server-functions/default/open-next.config.mjs", esModule = embed ".open-next/server-functions/default/open-next.config.mjs"),
    (name = "worker.js", esModule = embed ".open-next/worker.js")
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
    # so that we hide the `.html` extension from URLs. (See the code for all config options.)
    (name = "config", json = "{\"hideHtmlExtension\": true}")
  ],
);
