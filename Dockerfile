FROM node:22-slim AS build
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY engine/package.json engine/
COPY demo/package.json demo/
COPY prisma ./prisma
RUN npm ci
COPY engine ./engine
COPY demo ./demo
RUN npx prisma generate && npm run build

FROM node:22-slim AS runtime
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json /app/package-lock.json /app/tsconfig.base.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/engine/package.json ./engine/
COPY --from=build /app/engine/dist ./engine/dist
COPY --from=build /app/demo/package.json ./demo/
COPY --from=build /app/demo/dist ./demo/dist
COPY --from=build /app/prisma ./prisma
EXPOSE 4000
CMD ["node", "demo/dist/index.js"]
