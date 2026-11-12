# Builds every infra/split.dockerfile image in one BuildKit session, so the
# shared workspace-builder stage runs once instead of once per app.
#
#   docker buildx bake -f infra/split.docker-bake.hcl --load
#   docker buildx bake -f infra/split.docker-bake.hcl api ui

variable "IMAGE_PREFIX" {
  default = "ploy"
}

variable "IMAGE_TAG" {
  default = ""
}

variable "APP_VERSION" {
  default = "dev"
}

# "true" exports the layer cache; only images.yml on main writes it.
variable "CACHE_WRITE" {
  default = "false"
}

# Replaced by docker/metadata-action's bake-file-labels in images.yml.
target "docker-metadata-action" {}

group "default" {
  targets = ["split"]
}

target "split" {
  name = app
  matrix = {
    app = ["api", "ui", "admin", "builder", "docs", "handler", "internal", "worker", "db", "broker", "sandbox"]
  }
  inherits   = ["docker-metadata-action"]
  context    = "."
  dockerfile = "infra/split.dockerfile"
  target     = app
  platforms  = ["linux/amd64"]
  tags       = [IMAGE_TAG == "" ? "${IMAGE_PREFIX}-${app}" : "${IMAGE_PREFIX}-${app}:${IMAGE_TAG}"]
  args = {
    APP_VERSION = APP_VERSION
  }
  cache-from = ["type=gha,scope=split-${app}-linux-amd64"]
  cache-to   = CACHE_WRITE == "true" ? ["type=gha,mode=max,scope=split-${app}-linux-amd64"] : []
}
