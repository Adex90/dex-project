# Synthetic Capital backend image (Rust: axum + sqlx).
#
# Build from the REPOSITORY ROOT: the SQL migrations in ../migrations are
# embedded in the binary at compile time.
#
#   docker build -f backend/Dockerfile -t synthetic-capital-backend .
#
# Base images are pinned by digest in the FROM lines, where Dependabot keeps
# them current (it cannot see an image named through an ARG). A digest is a
# content address: behind a pull-through mirror (dockerd "registry-mirrors")
# the bytes are the same. Builder and runtime are both Debian 13 (trixie).
#
# Behind a TLS-intercepting proxy, pass its CA as an optional BuildKit secret.
# It is trusted only while crates are downloaded and never lands in a layer:
#
#   --secret id=extra_ca,src=/path/to/corporate-ca.pem
#
# Dependency audit: the `audit` stage checks Cargo.lock against the RustSec
# advisory database (cargo audit, policy in backend/.cargo/audit.toml) and the
# build fails on a known vulnerability. It runs alongside the compilation. CI
# passes --build-arg AUDIT_EPOCH=<run id> so a cached layer never hides a new
# advisory; a local build re-checks whenever Cargo.lock changes.
#
# Runtime contract (README "Production database users", .env.example):
#   (no args) | servir    HTTP server on BIND_ADDR (default 0.0.0.0:8080)
#   migrar                one-shot job: migrations + bootstrap as the schema
#                         owner, then the app login if DB_APP_PASSWORD is set
#   salud [vivo|listo]    probe of the local server; exit 0 only on HTTP 200
# Every configuration variable NAME also accepts NAME_FILE (secrets files).
# The process writes nothing to disk: run it with a read-only root filesystem.

# --------------------------------------------------------------------------
FROM docker.io/library/rust:1.100.0-slim-trixie@sha256:24516ae4487ab804e3db145c93f7240e58e225587ab9b7c62ea31a218727bf67 AS audit

# cargo-audit itself, pinned and built from its own lockfile (cached layer).
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then \
        cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra_ca > /tmp/ca-bundle.crt; \
        export CARGO_HTTP_CAINFO=/tmp/ca-bundle.crt; \
    fi; \
    cargo install cargo-audit --locked --version 0.22.2 --root /opt/cargo-audit; \
    rm -f /tmp/ca-bundle.crt

WORKDIR /audit
COPY backend/Cargo.lock ./
COPY backend/.cargo/audit.toml ./.cargo/audit.toml
# Fetches the current advisory database on every run: any known vulnerability
# (or unsound or yanked crate) not listed in audit.toml fails the image build.
ARG AUDIT_EPOCH=local
RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then \
        cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra_ca > /tmp/ca-bundle.crt; \
        export SSL_CERT_FILE=/tmp/ca-bundle.crt; \
    fi; \
    echo "RustSec audit (${AUDIT_EPOCH})"; \
    /opt/cargo-audit/bin/cargo-audit audit --file Cargo.lock; \
    rm -f /tmp/ca-bundle.crt; \
    touch /audit.ok

# --------------------------------------------------------------------------
FROM docker.io/library/rust:1.100.0-slim-trixie@sha256:24516ae4487ab804e3db145c93f7240e58e225587ab9b7c62ea31a218727bf67 AS builder

# Release profile for the image: fat LTO, one codegen unit, debuginfo stripped
# (symbols stay, so panic messages and backtraces remain readable). panic stays
# "unwind": a panicking request handler must not take the whole server down.
ENV CARGO_PROFILE_RELEASE_LTO=fat \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
    CARGO_PROFILE_RELEASE_OPT_LEVEL=3 \
    CARGO_PROFILE_RELEASE_DEBUG=false \
    CARGO_PROFILE_RELEASE_STRIP=debuginfo \
    CARGO_PROFILE_RELEASE_PANIC=unwind \
    CARGO_INCREMENTAL=0 \
    CARGO_TERM_COLOR=never

WORKDIR /src/backend

# 1. Dependencies only, cached until Cargo.toml or Cargo.lock change: a stub
#    crate with the real manifest downloads and compiles every dependency.
COPY backend/Cargo.toml backend/Cargo.lock backend/build.rs ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && touch src/lib.rs

RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then \
        cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra_ca > /tmp/ca-bundle.crt; \
        export CARGO_HTTP_CAINFO=/tmp/ca-bundle.crt; \
    fi; \
    cargo fetch --locked --target "$(rustc --print host-tuple)"; \
    rm -f /tmp/ca-bundle.crt

# backend/.cargo/audit.toml ignores two advisories only because their crates are never
# built. Both are in Cargo.lock through sqlx's optional drivers: rsa (RUSTSEC-2023-0071)
# through MySQL, libsqlite3-sys (RUSTSEC-2026-0459) through SQLite. Fail if either enters
# the build graph. (cargo tree prints nothing for a crate outside the graph; any error,
# including a crate that has left Cargo.lock and made its exception stale, fails the step.)
RUN set -eu; \
    for crate in rsa libsqlite3-sys; do \
        construido="$(cargo tree --frozen -i "$crate" -e normal,build)"; \
        if [ -n "$construido" ]; then \
            echo "$crate is now built: its advisory applies, drop its exception in backend/.cargo/audit.toml" >&2; \
            exit 1; \
        fi; \
    done

RUN cargo build --release --frozen --bin synthetic-capital

# 2. The application. COPY keeps the build context's mtimes, which can be
#    older than the stub build: touch the crate roots so cargo rebuilds them.
COPY migrations /src/migrations
COPY backend/src ./src
RUN touch src/main.rs src/lib.rs \
 && cargo build --release --frozen --bin synthetic-capital \
 && install -D -m 0755 target/release/synthetic-capital /out/synthetic-capital

# 3. Gate: no image without a passing dependency audit (the marker stays here,
#    out of the runtime image).
COPY --from=audit /audit.ok /tmp/audit.ok

# --------------------------------------------------------------------------
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:46bae1955087b0be4992274c775bbc94896c664fad4a45c0ab0cbbb6d4cf47ea

ARG VERSION=0.1.0
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE=https://github.com/Adex90/dex-project
LABEL org.opencontainers.image.title="synthetic-capital-backend" \
      org.opencontainers.image.description="Synthetic Capital backend: 100% reserve IFPE and maturity-matched SOFOM (axum + sqlx)" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.base.name="gcr.io/distroless/cc-debian13:nonroot"

COPY --from=builder /out/synthetic-capital /usr/local/bin/synthetic-capital

# distroless "nonroot": uid/gid 65532, no shell, no package manager.
USER 65532:65532
EXPOSE 8080
# Liveness only, no database: a PostgreSQL outage must not restart the
# container. Load balancers and readiness checks use GET /salud.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
    CMD ["/usr/local/bin/synthetic-capital", "salud", "vivo"]
ENTRYPOINT ["/usr/local/bin/synthetic-capital"]
