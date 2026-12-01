#!/bin/sh
set -eu

# Preserve upstream volume initialization and privilege dropping. The upstream
# entrypoint interprets every argument as a weed command, so invoke the renderer
# directly only after dropping privileges.
if [ "$(id -u)" = "0" ]; then
  uid=$(id -u seaweed)
  gid=$(id -g seaweed)
  if [ "$(stat -c '%u:%g' /data)" != "$uid:$gid" ]; then
    chown -R seaweed:seaweed /data
  fi
  exec su-exec seaweed sh /usr/local/bin/nstack-seaweedfs-entrypoint.sh "$@"
fi

exec sh /usr/local/bin/render-seaweedfs-config.sh "$@"
