# STP webhook relay image (Rust: hyper + rustls + ring; no database driver).
#
#   docker build -t synthetic-capital-stp-relay stp-relay
#
# Same conventions as backend/Dockerfile, whose header explains them: base images pinned
# by digest (Dependabot keeps them current), the optional BuildKit secret `extra_ca` for a
# TLS-intercepting proxy, and an `audit` stage (cargo audit, policy in .cargo/audit.toml)
# that fails the build on a known vulnerability and that CI re-runs with
# --build-arg AUDIT_EPOCH=<run id>.
#
# Runtime contract (DEPLOYMENT.md §10.15):
#   (no args) | servir    the relay, on STP_RELAY_BIND_ADDR (default 0.0.0.0:8081)
#   salud [vivo|listo]    probe of the local process on the loopback; exit 0 only on HTTP
#                         200 (listo: the backend answers too)
# Every configuration variable NAME also accepts NAME_FILE (secrets files). The process
# holds one secret (the webhook HMAC key) and writes nothing to disk: run it with a
# read-only root filesystem.

# --------------------------------------------------------------------------
FROM docker.io/library/rust:1.97.1-slim-trixie@sha256:8e8cf8f7fd54a2d23d5a743b3a03f56e26b6c774276c33fa0595111704ebb15c AS audit

# cargo-audit itself, pinned and built from its own lockfile (cached layer, the same as
# the backend image's).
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
COPY Cargo.lock ./
COPY .cargo/audit.toml ./.cargo/audit.toml
# Fetches the current advisory database on every run: any known vulnerability (or unsound
# or yanked crate) fails the image build.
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
FROM docker.io/library/rust:1.97.1-slim-trixie@sha256:8e8cf8f7fd54a2d23d5a743b3a03f56e26b6c774276c33fa0595111704ebb15c AS builder

# Release profile for the image, as in backend/Dockerfile.
ENV CARGO_PROFILE_RELEASE_LTO=fat \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
    CARGO_PROFILE_RELEASE_OPT_LEVEL=3 \
    CARGO_PROFILE_RELEASE_DEBUG=false \
    CARGO_PROFILE_RELEASE_STRIP=debuginfo \
    CARGO_PROFILE_RELEASE_PANIC=unwind \
    CARGO_INCREMENTAL=0 \
    CARGO_TERM_COLOR=never

WORKDIR /src/stp-relay

# 1. Dependencies only, cached until Cargo.toml or Cargo.lock change: a stub crate with
#    the real manifest downloads and compiles every dependency.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && touch src/lib.rs

RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then \
        cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra_ca > /tmp/ca-bundle.crt; \
        export CARGO_HTTP_CAINFO=/tmp/ca-bundle.crt; \
    fi; \
    cargo fetch --locked --target "$(rustc --print host-tuple)"; \
    rm -f /tmp/ca-bundle.crt

RUN cargo build --release --frozen --bin stp-relay

# 2. The application. COPY keeps the build context's mtimes, which can be older than the
#    stub build: touch the crate roots so cargo rebuilds them.
COPY src ./src
RUN touch src/main.rs src/lib.rs \
 && cargo build --release --frozen --bin stp-relay \
 && install -D -m 0755 target/release/stp-relay /out/stp-relay

# 3. Gate: no image without a passing dependency audit (the marker stays here, out of the
#    runtime image).
COPY --from=audit /audit.ok /tmp/audit.ok

# --------------------------------------------------------------------------
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:3ee00291cf386ec52a552e6a858d555debd74776eb4bfa53fa3df2cd6677515e

ARG VERSION=0.1.0
ARG REVISION=unknown
ARG CREATED=unknown
ARG SOURCE=https://github.com/Adex90/dex-project
LABEL org.opencontainers.image.title="synthetic-capital-stp-relay" \
      org.opencontainers.image.description="Synthetic Capital STP webhook relay: source allowlist, X-Spei-Firma signature, no database" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.base.name="gcr.io/distroless/cc-debian13:nonroot"

COPY --from=builder /out/stp-relay /usr/local/bin/stp-relay

# distroless "nonroot": uid/gid 65532, no shell, no package manager.
USER 65532:65532
EXPOSE 8081
# Liveness only: a backend outage must not restart the relay, which then answers STP with
# a 502 or 504 so it retries. `salud listo` also asks the backend.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --start-interval=2s --retries=3 \
    CMD ["/usr/local/bin/stp-relay", "salud", "vivo"]
ENTRYPOINT ["/usr/local/bin/stp-relay"]
