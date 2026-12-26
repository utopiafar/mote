#!/bin/sh
set -eu
if [ "$(id -u)" = 0 ] && { [ "${1:-}" != node ] || [ "${2:-}" != scripts/storage-owner-entry.mjs ]; }; then
  echo 'Managed PostgreSQL requires a non-root container user' >&2
  exit 1
fi
# Profile bind mounts can select a numeric host UID absent from /etc/passwd.
# initdb and libpq use getpwuid even with an explicit database role.
if ! getent passwd "$(id -u)" >/dev/null; then
  nss=$(mktemp -d)
  export NSS_WRAPPER_PASSWD="$nss/passwd" NSS_WRAPPER_GROUP="$nss/group"
  cat /etc/passwd >"$NSS_WRAPPER_PASSWD"
  cat /etc/group >"$NSS_WRAPPER_GROUP"
  printf 'mote:x:%s:%s:Mote:/data:/bin/false\n' "$(id -u)" "$(id -g)" >>"$NSS_WRAPPER_PASSWD"
  printf 'mote:x:%s:\n' "$(id -g)" >>"$NSS_WRAPPER_GROUP"
  export LD_PRELOAD=/usr/lib/libnss_wrapper.so
fi
exec "$@"
