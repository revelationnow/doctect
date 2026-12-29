# Build from the repository root: docker build -f companion/Dockerfile -t companion .
FROM node:22-slim AS page
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps --ignore-scripts
# Named one by one, so that nothing private in the folder can enter the build.
COPY types.ts tsconfig.json ./
COPY constants ./constants
COPY services ./services
COPY shared ./shared
COPY companion ./companion
RUN npx vite build -c companion/vite.config.ts

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
COPY companion/package.json companion/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY companion/server ./server
COPY --from=page /app/companion/dist ./dist
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "server/index.js"]
