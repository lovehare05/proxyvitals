# ProxyVitals — local proxy health checker (Node + mihomo core)
FROM node:22-alpine

ARG MIHOMO_VERSION=v1.19.33
ARG TARGETARCH
# Pinned SHA-256 of the official release assets
# (github.com/MetaCubeX/mihomo/releases, mihomo-linux-<arch>-v1.19.33.gz)
ARG MIHOMO_SHA256_AMD64=132f6f3edf9a65e62f04853aed3358472e0b2b7666daa8419edfa2ddf5bb6323
ARG MIHOMO_SHA256_ARM64=ba408b317080ee265c46cb923a50018c1b82cbd708551cdd46a1e3e307396187

RUN apk add --no-cache ca-certificates wget \
 && ARCH="${TARGETARCH}" \
 && if [ -z "${ARCH}" ]; then \
      case "$(uname -m)" in \
        x86_64) ARCH=amd64 ;; \
        aarch64|arm64) ARCH=arm64 ;; \
        *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;; \
      esac; \
    fi \
 && case "${ARCH}" in \
      amd64) SHA="${MIHOMO_SHA256_AMD64}" ;; \
      arm64) SHA="${MIHOMO_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
    esac \
 && wget -q -O /tmp/mihomo.gz \
      "https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/mihomo-linux-${ARCH}-${MIHOMO_VERSION}.gz" \
 && echo "${SHA}  /tmp/mihomo.gz" | sha256sum -c - \
 && gunzip -c /tmp/mihomo.gz > /usr/local/bin/mihomo \
 && chmod +x /usr/local/bin/mihomo \
 && rm /tmp/mihomo.gz \
 && /usr/local/bin/mihomo -v

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public

# Inside the container we bind all interfaces; docker-compose maps the port
# to 127.0.0.1 on the host only. Do not publish this port publicly:
# anyone who can reach it could import configs and run tests.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    MIHOMO_BIN=/usr/local/bin/mihomo

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -q -O /dev/null http://127.0.0.1:8787/api/health || exit 1

CMD ["node", "src/server.js"]
