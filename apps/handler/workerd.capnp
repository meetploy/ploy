using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "diagnostics",
      external = (
        http = ()
      )
    ),
    (name = "publicIngress", worker = .publicIngressWorker),
    (name = "internalIngress", worker = .internalIngressWorker),
    (name = "log", worker = .logWorker),
    (name = "ai", worker = .aiWorker),
    (name = "outbound", worker = .outboundWorker),
    (name = "db",
      external = (
        http = ()
      )
    ),
    (name = "internet",
      network = (
        allow = ["public"],
        tlsOptions = (trustBrowserCas = true)
      )
    ),
    (name = "internal",
      external = (
        http = ()
      )
    ),
    (name = "s3",
      external = (
        http = ()
      )
    ),
    (name = "primary",
      external = (
        http = ()
      )
    ),
    (name = "broker",
      external = (
        http = ()
      )
    ),
    (name = "sandbox",
      external = (
        http = ()
      )
    )
  ],
  sockets = [
    (name = "http", address = "*:8080", http = (), service = "publicIngress"),
    (name = "internal", address = "*:8081", http = (), service = "internalIngress"),
    # Build preflight, for the builder only. Customer code can get requests
    # onto the trusted 8081 path (ASSETS fetches, region forwarding), so the
    # preflight gets its own socket, which no binding or outbound route reaches.
    (name = "preflight", address = "*:8082", http = (),
      service = (name = "main", entrypoint = "PloyPreflightService")),
    # Shows infra/handler-listen.pl when workerd stops. It replaces the address
    # with a local socket that nobody uses; elsewhere this is a public route.
    # Keep it last: workerd stops its sockets in this order.
    (name = "stop", address = "127.0.0.1:0", http = (), service = "publicIngress")
  ],
  logging = (
    structuredLogging = true
  )
);

const publicIngressWorker :Workerd.Worker = (
  modules = [
    (name = "public-ingress.js", esModule = embed "dist/public-ingress.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  bindings = [
    (name = "core", service = "main"),
    (name = "PLOY_CLIENT_IP_HEADER", fromEnvironment = "PLOY_CLIENT_IP_HEADER")
  ]
);

const internalIngressWorker :Workerd.Worker = (
  modules = [
    (name = "internal-ingress.js", esModule = embed "dist/internal-ingress.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  bindings = [
    (name = "core", service = "main")
  ]
);

const worker :Workerd.Worker = (
  modules = [
    (name = "serve.js", esModule = embed "dist/serve.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  compatibilityFlags = [
    "experimental",
    "enable_ctx_exports",
    "nodejs_compat",
    "nodejs_als",
    "enable_nodejs_http_modules",
    "enable_nodejs_fs_module",
    "enable_nodejs_vm_module",
    "enable_nodejs_tty_module",
    "enable_nodejs_process_v2"
  ],
  globalOutbound = "internet",
  bindings = [
    (name = "diagnostics", service = "diagnostics"),
    (name = "PLOY_DIAGNOSTICS_ENABLED", fromEnvironment = "PLOY_DIAGNOSTICS_ENABLED"),
    (name = "loader", workerLoader = ()),
    (name = "internal", service = "internal"),
    (name = "ai", service = "ai"),
    (name = "outbound", service = "outbound"),
    (name = "s3", service = "s3"),
    (name = "internet", service = "internet"),
    (name = "db", service = "db"),
    (name = "primary", service = "primary"),
    (name = "broker", service = "broker"),
    (name = "sandbox", service = "sandbox"),
    (name = "tail", service = "log"),
    # Events of customer code arrive apart from the handler's own.
    (name = "userTail", service = (name = "log", entrypoint = "UserWorkerTail")),
    (name = "memoryCache", memoryCache = (
      id = "deployment-cache",
      limits = (
        maxKeys = 10000,
        maxValueSize = 10485760,
        maxTotalValueSize = 104857600
      )
    )),
    (name = "S3_BUCKET", fromEnvironment = "S3_BUCKET"),
    (name = "S3_ENDPOINT", fromEnvironment = "S3_ENDPOINT"),
    (name = "S3_REGION", fromEnvironment = "S3_REGION"),
    (name = "S3_ACCESS_KEY_ID", fromEnvironment = "S3_ACCESS_KEY_ID"),
    (name = "S3_SECRET_ACCESS_KEY", fromEnvironment = "S3_SECRET_ACCESS_KEY"),
    (name = "DB_STORAGE_DIR", fromEnvironment = "DB_STORAGE_DIR"),
    (name = "REGION", fromEnvironment = "REGION"),
    (name = "DB_PRIMARY_REGION", fromEnvironment = "DB_PRIMARY_REGION"),
    (name = "DEPLOYMENT_CACHE_TTL_MS", fromEnvironment = "DEPLOYMENT_CACHE_TTL_MS"),
    (name = "DEPLOYMENT_CACHE_NEGATIVE_TTL_MS", fromEnvironment = "DEPLOYMENT_CACHE_NEGATIVE_TTL_MS"),
    (name = "PLOY_AI_TOKEN_SECRET", fromEnvironment = "PLOY_AI_TOKEN_SECRET"),
    (name = "PUBLIC_PROTOCOL", fromEnvironment = "PUBLIC_PROTOCOL"),
    (name = "NODE_ENV", fromEnvironment = "NODE_ENV"),
    (name = "PLOY_TIMING_SAMPLE_RATE", fromEnvironment = "PLOY_TIMING_SAMPLE_RATE"),
    (name = "RESPONSE_COMPRESSION", fromEnvironment = "RESPONSE_COMPRESSION"),
    (name = "WORKER_STARTUP_CPU_LIMIT_MS", fromEnvironment = "WORKER_STARTUP_CPU_LIMIT_MS"),
    (name = "TENANT_CPU_SHARE_LIMIT", fromEnvironment = "TENANT_CPU_SHARE_LIMIT"),
    (name = "REPLACED_WORKER_DROP_AFTER_MS", fromEnvironment = "REPLACED_WORKER_DROP_AFTER_MS"),
    (name = "WEB_ANALYTICS_TRUSTED_PROXY_CIDRS", fromEnvironment = "WEB_ANALYTICS_TRUSTED_PROXY_CIDRS"),
    # Must match publicIngressWorker: it overwrites X-Real-IP with the
    # edge-observed client only when set, and auth trusts X-Real-IP only then.
    (name = "PLOY_CLIENT_IP_HEADER", fromEnvironment = "PLOY_CLIENT_IP_HEADER")
  ],
  tails = ["log"]
);

const logWorker :Workerd.Worker = (
  modules = [
    (name = "tail.js", esModule = embed "dist/tail.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  compatibilityFlags = [
    "nodejs_compat",
    "enable_nodejs_process_v2"
  ],
  bindings = [
    (name = "diagnostics", service = "diagnostics"),
    (name = "PLOY_DIAGNOSTICS_ENABLED", fromEnvironment = "PLOY_DIAGNOSTICS_ENABLED"),
    (name = "HANDLER_POD", fromEnvironment = "HOSTNAME"),
    (name = "TENANT_CPU_SHARE_LIMIT", fromEnvironment = "TENANT_CPU_SHARE_LIMIT"),
    (name = "internal", service = "internal")
  ]
);

const aiWorker :Workerd.Worker = (
  modules = [
    (name = "ai.js", esModule = embed "dist/ai.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  bindings = [
    (name = "internal", service = "internal")
  ]
);

const outboundWorker :Workerd.Worker = (
  modules = [
    (name = "outbound.js", esModule = embed "dist/outbound.bundle.js")
  ],
  compatibilityDate = "2025-09-15",
  bindings = [
    (name = "internet", service = "internet"),
    (name = "ai", service = "ai")
  ]
);
