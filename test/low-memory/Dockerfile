FROM node:22.24.0-bookworm-slim

RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git openssh-client python3 time \
  && rm -rf /var/lib/apt/lists/*

RUN npm install --global npm@11.21.3

WORKDIR /workspace

COPY package.json package-lock.json .npmrc ./
RUN npm ci

COPY test/consumer-tools/package.json test/consumer-tools/package-lock.json /consumer-tools/
RUN cd /consumer-tools && npm ci --ignore-scripts --no-audit --no-fund
ENV BABELFISH_CONSUMER_TOOLS=/consumer-tools BABELFISH_CONSUMER_OFFLINE=1 BABELFISH_CONSUMER_CACHE=/root/.npm npm_config_cache=/root/.npm

COPY . .
RUN npm run build
RUN npm install --prefix /tmp/package-consumer --install-links --omit=dev --ignore-scripts --no-audit --no-fund /workspace \
  && rm -rf /tmp/package-consumer

ENTRYPOINT ["./test/low-memory/entrypoint.sh"]
CMD ["e2e"]
