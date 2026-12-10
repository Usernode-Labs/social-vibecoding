# Build from the repository root. The worker consumes the production runner
# as a build context, so its binary, engines, guest and bundler always match.
target "app-runner" {
  context = "runtime/wasm"
  dockerfile = "Dockerfile.runner"
}
target "worker" {
  context = "."
  dockerfile = "worker/Dockerfile"
  contexts = { app-runner = "target:app-runner" }
}
