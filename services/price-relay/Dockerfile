# syntax=docker/dockerfile:1
# The price relay's image (services/price-relay, risk 71; DEPLOYMENT.md §10.13).
#
# Build from the REPOSITORY ROOT: Cargo resolves the backend its tests use by path.
#
#   docker build -f services/price-relay/Dockerfile -t synthetic-capital-price-relay .
#
# Built without `dev-mock`: until a provider is integrated (src/main.rs) the binary
# refuses to start, so this image can never serve made-up prices.
#
# Behind a TLS-intercepting proxy: --secret id=extra_ca,src=<ca.pem>. AUDIT_EPOCH and
# the audit policy work as in backend/Dockerfile.

# --------------------------------------------------------------------------
FROM docker.io/library/rust:1.97.1-slim-trixie@sha256:8e8cf8f7fd54a2d23d5a743b3a03f56e26b6c774276c33fa0595111704ebb15c AS audit
RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then \
        cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra_ca > /tmp/ca-bundle.crt; \
        export CARGO_HTTP_CAINFO=/tmp/ca-bundle.crt; \
    fi; \
    cargo install cargo-audit --locked --version 0.22.2 --root /opt/cargo-audit; \
    rm -f /tmp/ca-bundle.crt
WORKDIR /audit
COPY backend/.cargo/audit.toml .cargo/audit.toml
COPY services/price-relay/Cargo.lock ./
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
ENV CARGO_PROFILE_RELEASE_LTO=fat \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
    CARGO_PROFILE_RELEASE_STRIP=debuginfo \
    CARGO_INCREMENTAL=0 \
    CARGO_TERM_COLOR=never
WORKDIR /src/services/price-relay
# The backend's manifest alone, with empty sources: a test-only dependency, never compiled here.
COPY backend/Cargo.toml backend/build.rs /src/backend/
RUN mkdir -p /src/backend/src && touch /src/backend/src/lib.rs && echo 'fn main() {}' > /src/backend/src/main.rs
COPY services/price-relay/Cargo.toml services/price-relay/Cargo.lock ./
COPY services/price-relay/src ./src
RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -s /run/secrets/extra_ca ]; then \
        cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra_ca > /tmp/ca-bundle.crt; \
        export CARGO_HTTP_CAINFO=/tmp/ca-bundle.crt; \
    fi; \
    cargo build --release --locked --bin price-relay; \
    rm -f /tmp/ca-bundle.crt; \
    install -D -m 0755 target/release/price-relay /out/price-relay
# No image without a passing dependency audit.
COPY --from=audit /audit.ok /tmp/audit.ok

# --------------------------------------------------------------------------
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:3ee00291cf386ec52a552e6a858d555debd74776eb4bfa53fa3df2cd6677515e
ARG REVISION=unknown
LABEL org.opencontainers.image.title="synthetic-capital-price-relay" \
      org.opencontainers.image.description="Synthetic Capital price relay: checked XAU/USD and USD/MXN for the backend's oracle" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="https://github.com/Adex90/dex-project" \
      org.opencontainers.image.base.name="gcr.io/distroless/cc-debian13:nonroot"
COPY --from=builder /out/price-relay /usr/local/bin/price-relay
# No shell, writes nothing: run it with a read-only root filesystem and no capabilities.
USER 65532:65532
EXPOSE 8090
# That the process answers, not that there is a price: a provider's outage must not
# restart the container. GET /readyz, with the key, says whether it can quote.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --start-interval=2s --retries=3 \
    CMD ["/usr/local/bin/price-relay", "health"]
ENTRYPOINT ["/usr/local/bin/price-relay"]
