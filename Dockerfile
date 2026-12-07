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

USER node
ENTRYPOINT ["node", "/app/dist/course-wiki-mcp.mjs"]
CMD ["--vault", "/app/examples/demo-vault", "--standalone"]
