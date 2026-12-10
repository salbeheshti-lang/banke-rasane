FROM oven/bun:1.4.4

# Sharp/librsvg needs an installed Arabic-capable font to render Persian titles.
RUN apt-get update && apt-get install -y --no-install-recommends fontconfig fonts-noto-core \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Build context is the repository root (Render dockerContext: ".").
COPY mini-services/api-service/package.json ./package.json
RUN bun install --production

COPY mini-services/api-service/index.js ./index.js
COPY mini-services/api-service/video-validation.mjs ./video-validation.mjs
COPY mini-services/api-service/video-transcode.mjs ./video-transcode.mjs
COPY mini-services/api-service/image-import.mjs ./image-import.mjs
COPY mini-services/api-service/media-storage.mjs ./media-storage.mjs
COPY mini-services/api-service/backblaze-b2-storage.mjs ./backblaze-b2-storage.mjs
COPY mini-services/api-service/social-cover.mjs ./social-cover.mjs
COPY mini-services/api-service/social-post-text.mjs ./social-post-text.mjs
COPY mini-services/api-service/migration-manifest.mjs ./migration-manifest.mjs
RUN mkdir -p ./assets
COPY public/banke-rasane-logo.png ./assets/banke-rasane-logo.png
COPY public/client-logo-white.png ./assets/client-logo-white.png
COPY public/client-logo.png ./assets/client-logo.png
COPY public/social-banner-template.png ./assets/social-banner-template.png
COPY public/talk-shows-data.json ./talk-shows-data.json

# Render must be able to reach the Bun server from outside the container.
ENV PORT=10000
ENV BANKRESANEH_HOST=0.0.0.0
ENV BANKRESANEH_SEED_PATH=/app/talk-shows-data.json

EXPOSE 10000

CMD ["bun", "run", "index.js"]
