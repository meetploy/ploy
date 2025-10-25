using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "log", worker = .logWorker),
    (name = "files", disk = (path = "/tmp/fs", allowDotfiles = true)),
    (name = "internet",
      network = (
        allow = ["public"],
        tlsOptions = (trustBrowserCas = false)
      )
    ),
    (name = "internal",
      external = (
        http = ()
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
    (name = "serve.js", esModule = embed "dist/serve.bundle.js")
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
    (name = "config", json = "{\"hideHtmlExtension\": true}"),
    (name = "internal", service = "internal"),
    (name = "tail", service = "log")
  ],
  tails = ["log"]
);

const logWorker :Workerd.Worker = (
  modules = [
    (name = "tail.js", esModule = embed "dist/tail.bundle.js")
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
    (name = "internal", service = "internal")
  ]
);
