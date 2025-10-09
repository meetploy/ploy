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
    (name = "files", disk = (path = "fs", allowDotfiles = true)),
  ],

  # Every configuration defines the one or more sockets on which the server will listen.
  # Here, we create a single socket that will listen on localhost port 8080, and will
  # dispatch to the "main" service that we defined above.
  sockets = [ ( name = "http", address = "*:8080", http = (), service = "main" ) ],

  logging = (
    structuredLogging = true
  )
);

const worker :Workerd.Worker = (
  modules = [
    (name = "index.js", esModule = embed "index.js")
  ],
  compatibilityDate = "2025-07-01",
  compatibilityFlags = [
    "nodejs_compat",
    "nodejs_als",
    "enable_nodejs_http_modules",
    "enable_nodejs_fs_module",
    "enable_nodejs_vm_module",
    "enable_nodejs_process_v2"
  ],
  bindings = [
    # Give this worker permission to request files on disk, via the "site-files" service we
    # defined earlier.
    (name = "files", service = "files"),

    (name = "loader", workerLoader = ()),

    # This worker supports some configuration options via a JSON binding. Here we set the option
    # so that we hide the `.html` extension from URLs. (See the code for all config options.)
    (name = "config", json = "{\"hideHtmlExtension\": true}")
  ],
);
