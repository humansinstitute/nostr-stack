#!/bin/bash
# Use only the local Docker daemon and a new anonymous, disposable bucket.
set -euo pipefail
cd "$(dirname "$0")/.."
case "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" in unix://*) ;; *) exit 1;; esac
unset DOCKER_HOST
mkdir -p tmp/docs/handoffs
fixture=$(mktemp -d "$PWD/tmp/docs/handoffs/execution.XXXXXXXX")
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null; fi
  rm -f "$fixture/s3.json"
  rmdir "$fixture"
}
trap cleanup EXIT
echo '{"identities":[{"name":"fixture","credentials":[{"accessKey":"fixture","secretKey":"fixture"}],"actions":["Admin","Read","Write","List"]}]}' > "$fixture/s3.json"
container=$(docker run --pull=never -d -p 127.0.0.1::8333 -v "$fixture/s3.json:/fixture.json:ro" --entrypoint weed nstack-seaweedfs:4.55-nstack.1 server -dir=/tmp -ip=127.0.0.1 -ip.bind=0.0.0.0 -s3 -s3.config=/fixture.json)
port=$(docker port "$container" 8333/tcp | cut -d: -f2)
env -i LANG=en_US.UTF-8 USER="$(id -un)" PATH="$PATH" HOME="$HOME" EXECUTION_SLOW_TEST="${EXECUTION_SLOW_TEST:-0}" EXECUTION_TEST_PORT="$port" bun --no-env-file scripts/test-channel-approval.mjs
