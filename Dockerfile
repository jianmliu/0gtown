# 0gtown — built on 0G. Node 20 + pnpm.
# The engine (aigg-agent-kit) is fetched at its pinned commit inside the build so
# the image is self-contained and doesn't depend on the platform checking out git
# submodules. Set ZEROG_WALLET_PK (+ optionally ZEROG_SKIP_DEPOSIT=1) as platform
# secrets — never bake the key into the image.
FROM node:20-slim

# git (to fetch the engine + memory versioning) + toolchain for native deps (blake-hash)
# + python venv for the embedded aigg-memory sidecar
RUN apt-get update && apt-get install -y --no-install-recommends \
      git python3 python3-venv make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Embedded memory sidecar (MEMORY_EMBED=1): the node server spawns + supervises
# `aigg-memory serve` itself — no second service to deploy. Pinned; deps: PyYAML only.
RUN python3 -m venv /opt/aigg-memory \
  && /opt/aigg-memory/bin/pip install --no-cache-dir \
       "git+https://github.com/jianmliu/aigg-memory.git@0185d51a5e849f870e6f7eebb694e2f0c8f1f061"
ENV MEMORY_CLI=/opt/aigg-memory/bin/aigg-memory

WORKDIR /app
RUN corepack enable

# Engine, pinned to match the kit submodule (replay + cognition + gamekit + npc-agent + onchain).
# Kept out of the later COPY via .dockerignore so it isn't clobbered.
RUN git clone https://github.com/jianmliu/aigg-agent-kit.git kit \
  && git -C kit checkout 6c321b2e957712533dfeca6e0be15227b536e7be

# Install deps first for better layer caching (workspace resolves kit/packages/*).
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

# App source (kit + node_modules excluded via .dockerignore).
COPY . .

ENV ZEROGTOWN_STORAGE=1 \
    ZEROG_NET=mainnet \
    PORT=8137
EXPOSE 8137

CMD ["pnpm", "0gtown"]
