# hevy2opengym: two-way Hevy ⇄ openGym sync.
# Stage 1 bundles openGym's own Hevy importer from the release you run (OPENGYM_REF),
# so exercise matching is exactly what the app's "Import from Hevy" does.
FROM node:22-alpine AS build
ARG OPENGYM_REF=v1.4.7
RUN apk add --no-cache git
WORKDIR /build
RUN git clone --depth 1 --branch ${OPENGYM_REF} https://github.com/DuarteSantos8/openGym.git og
COPY package.json entry.js ./
RUN npm install --no-audit --no-fund esbuild@0.24.2 \
 && npx esbuild entry.js --bundle --platform=node --format=esm \
      --alias:og=/build/og/frontend/src/lib --outfile=dist/hevy-lib.mjs --log-level=warning
# The web site's CSS: Tailwind's standalone CLI (build stage only; nothing from it ships but the CSS).
ARG TAILWIND_VERSION=v4.3.5
ARG TARGETARCH
COPY src/web ./src/web
RUN arch=$([ "$TARGETARCH" = "arm64" ] && echo arm64 || echo x64) \
 && wget -qO /usr/local/bin/tailwindcss "https://github.com/tailwindlabs/tailwindcss/releases/download/${TAILWIND_VERSION}/tailwindcss-linux-${arch}-musl" \
 && chmod +x /usr/local/bin/tailwindcss \
 && tailwindcss -i src/web/site.css -o dist/site.css --minify

FROM node:22-alpine
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY --from=build /build/dist ./dist
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "src/main.mjs"]
