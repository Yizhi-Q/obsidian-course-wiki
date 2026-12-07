FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY LICENSE NOTICE manifest.json styles.css tsconfig.json ./
COPY src ./src
COPY cli ./cli
COPY scripts ./scripts
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app

COPY --from=builder /app/dist/course-wiki-mcp.mjs ./dist/course-wiki-mcp.mjs
COPY examples/demo-vault ./examples/demo-vault

RUN printf '#!/bin/sh\nexec node /app/dist/course-wiki-mcp.mjs --vault "${COURSE_WIKI_VAULT:-/app/examples/demo-vault}" --standalone "$@"\n' > /usr/local/bin/course-wiki-mcp \
  && chmod 755 /usr/local/bin/course-wiki-mcp

USER node
CMD ["/usr/local/bin/course-wiki-mcp"]
