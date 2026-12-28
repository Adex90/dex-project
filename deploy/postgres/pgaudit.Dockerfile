# PostgreSQL 16 with pgaudit, for docker-compose.pgaudit.yml (opt-in; DEPLOYMENT.md §5.13).
# The same base image and digest as docker-compose.yml: keep them equal. The extension is
# compiled from its source release, pinned by checksum, and only its files are copied.
FROM docker.io/library/postgres:16.16-alpine3.24@sha256:42914b05f8e415ea80eb523e0e969468b03c9275dbe9de3fe7d465d2b0f3b7c9 AS build
ADD --checksum=sha256:3bae908ab70ba0c6f51224009dbcfff1a97bd6104c6273297a64292e1b921fee https://github.com/pgaudit/pgaudit/archive/refs/tags/16.1.tar.gz /src/pgaudit.tar.gz
# The server headers include OpenSSL's and Kerberos'.
# hadolint ignore=DL3018
RUN apk add --no-cache build-base krb5-dev openssl-dev \
 && tar -xzf /src/pgaudit.tar.gz -C /src --strip-components=1 \
 && make -C /src USE_PGXS=1 with_llvm=no \
 && make -C /src USE_PGXS=1 with_llvm=no DESTDIR=/out install

FROM docker.io/library/postgres:16.16-alpine3.24@sha256:42914b05f8e415ea80eb523e0e969468b03c9275dbe9de3fe7d465d2b0f3b7c9
COPY --from=build /out/ /
# Never root: the entry point's gosu step does not run (.github/trivyignore.yaml).
USER postgres
