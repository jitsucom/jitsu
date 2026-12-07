# A preview can use the PR's builder before its Node-major tag is published.
target "builder" {
  dockerfile = "builder.Dockerfile"
  platforms  = ["linux/amd64"]
}

target "console" {
  dockerfile = "all.Dockerfile"
  target     = "console"
  platforms  = ["linux/amd64"]
  contexts = {
    "jitsucom/jitsu-builder:node26" = "target:builder"
  }
  args = {
    CI                     = "true"
    JITSU_BUILD_DOCKER_TAG = "canary"
  }
}
