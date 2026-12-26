#!/usr/bin/env bash
# Ephemeral runners use private initdb profiles. Do not start a system service.
set -euo pipefail
if [[ "$(uname -s)" == Darwin ]]; then
  brew install postgresql@18 pgvector
  bin="$(brew --prefix postgresql@18)/bin"
  for tool in postgres initdb pg_ctl pg_isready pg_dump pg_restore psql; do
    "$bin/$tool" --version | grep -E '\(PostgreSQL\) 18\.'
  done

  # Central can fall back to lexical search. Require both extensions to load
  # in the selected major before the fixtures create their own databases.
  probe="$(mktemp -d /tmp/mote-pg.XXXXXXXX)"
  cleanup_probe() {
    if [[ -f "$probe/data/postmaster.pid" ]]; then
      "$bin/pg_ctl" -D "$probe/data" -m fast -w stop
    fi
    rm -rf "$probe"
  }
  trap cleanup_probe EXIT
  "$bin/initdb" -D "$probe/data" -U mote -E UTF8 --locale=C --auth-local=trust --auth-host=reject --no-sync
  "$bin/pg_ctl" -D "$probe/data" -l "$probe/postgres.log" -o "-h '' -k $probe -c unix_socket_permissions=0700" -w start
  "$bin/psql" -X -h "$probe" -U mote -d postgres -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION pg_trgm; CREATE EXTENSION vector;'

  echo "$bin" >> "$GITHUB_PATH"
  echo "MOTE_PG_BIN_DIR=$bin" >> "$GITHUB_ENV"
  exit 0
fi

if ! apt-cache show postgresql-18-pgvector >/dev/null 2>&1; then
  sudo apt-get update -q
  sudo apt-get install -y --no-install-recommends postgresql-common ca-certificates
  sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
fi
sudo apt-get update -q
sudo mkdir -p /etc/postgresql-common
echo 'create_main_cluster = false' | sudo tee -a /etc/postgresql-common/createcluster.conf >/dev/null
sudo apt-get install -y --no-install-recommends postgresql-18 postgresql-client-18 postgresql-18-pgvector
echo /usr/lib/postgresql/18/bin >> "$GITHUB_PATH"
/usr/lib/postgresql/18/bin/postgres --version
