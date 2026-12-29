#!/bin/sh
# Entry point of the db container in the opt-in profiles (docker-compose.db-tls.yml,
# docker-compose.pgaudit.yml): the base file's command, then each profile's settings.
# Each profile has its own variable, so both can be used together.
set -ef
# Word splitting is intended: each variable holds several "-c name=value" options.
# shellcheck disable=SC2086
exec docker-entrypoint.sh "$@" ${SC_PG_TLS_ARGS:-} ${SC_PG_AUDIT_ARGS:-}
