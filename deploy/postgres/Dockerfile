# syntax=docker/dockerfile:1
# PostgreSQL 16 for docker-compose*.yml: the official image with its gosu rebuilt, and,
# as a second target, the same with pgaudit (docker-compose.pgaudit.yml, opt-in;
# DEPLOYMENT.md §5.13).
#
# Every official postgres:16 image (Alpine and Debian) ships gosu 1.20 compiled with
# Go 1.24.6, whose standard library has CVE-2025-68121 (fixed in 1.24.13 and 1.25.7).
# This compiles the same gosu release with a patched Go. Drop the stage once the
# official image's gosu is built with one.
#
# Behind a TLS-intercepting proxy: --secret id=extra_ca,src=<ca.pem>.

FROM docker.io/library/golang:1.27.5-alpine3.24@sha256:73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868 AS gosu
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly
ADD --checksum=sha256:207a2045e890d3ca3326027c5f585733085960b401a49dbc00e3bb628c054cf8 https://github.com/tianon/gosu/archive/refs/tags/1.20.tar.gz /src/gosu.tar.gz
# The modules are checked against gosu's go.sum.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -s /run/secrets/extra_ca ]; then export SSL_CERT_FILE=/run/secrets/extra_ca; fi \
 && tar -xzf /src/gosu.tar.gz -C /src --strip-components=1 \
 && go build -C /src -trimpath -ldflags="-d -w" -o /out/gosu . \
 && /out/gosu nobody true

FROM docker.io/library/postgres:16.16-alpine3.24@sha256:42914b05f8e415ea80eb523e0e969468b03c9275dbe9de3fe7d465d2b0f3b7c9 AS postgres
COPY --from=gosu /out/gosu /usr/local/bin/gosu
# Never root: the entry point's gosu step does not run.
USER postgres

# The extension is compiled from its source release, pinned by checksum, and only its
# files are copied.
FROM postgres AS pgaudit-build
# hadolint ignore=DL3002
USER root
ADD --checksum=sha256:3bae908ab70ba0c6f51224009dbcfff1a97bd6104c6273297a64292e1b921fee https://github.com/pgaudit/pgaudit/archive/refs/tags/16.1.tar.gz /src/pgaudit.tar.gz
# The server headers include OpenSSL's and Kerberos'.
# hadolint ignore=DL3018
RUN apk add --no-cache build-base krb5-dev openssl-dev \
 && tar -xzf /src/pgaudit.tar.gz -C /src --strip-components=1 \
 && make -C /src USE_PGXS=1 with_llvm=no \
 && make -C /src USE_PGXS=1 with_llvm=no DESTDIR=/out install

FROM postgres AS pgaudit
COPY --from=pgaudit-build /out/ /
USER postgres
