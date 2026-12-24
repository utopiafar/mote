#!/usr/bin/env bash
# Ephemeral Ubuntu runners use private initdb profiles. Do not start a system service.
set -euo pipefail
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
