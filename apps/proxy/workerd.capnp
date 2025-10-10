using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "files", disk = (path = "/tmp/doku/fs", allowDotfiles = true)),
    (name = "internet",
      network = (
        allow = ["public", "private"], # TODO restrict this to the API service port
        tlsOptions = (trustBrowserCas = false)
      )
    )
  ],
  sockets = [ ( name = "http", address = "*:8080", http = (), service = "main" ) ],
  logging = (
    structuredLogging = false
  )
);

const worker :Workerd.Worker = (
  modules = [
    (name = "index.js", esModule = embed "dist/index.js"),
    (name = "load.js", esModule = embed "dist/load.js")
  ],
  compatibilityDate = "2025-09-15",
  compatibilityFlags = [
    "experimental",
    "nodejs_compat",
    "nodejs_als",
    "enable_nodejs_http_modules",
    "enable_nodejs_fs_module",
    "enable_nodejs_vm_module",
    "enable_nodejs_tty_module",
    "enable_nodejs_process_v2"
  ],
  bindings = [
    (name = "files", service = "files"),
    (name = "loader", workerLoader = ()),
    (name = "config", json = "{\"hideHtmlExtension\": true}")
  ],
);
