FROM node:24-bookworm-slim AS node_runtime
# The one reviewed, pinned third-party Node dependency (@vercel/sandbox), installed from the
# lockfile only, with no install scripts. Only node_modules is copied into the final image.
FROM node:24-bookworm-slim AS sandbox_sdk
WORKDIR /sdk
COPY deploy/worker/package.json deploy/worker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
FROM elixir:1.19.5-otp-28
COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/node
RUN command -v openssl >/dev/null && node -e 'require("node:sqlite")'
WORKDIR /app/elixir
COPY elixir/mix.exs elixir/mix.lock ./
RUN mix local.hex --force && mix local.rebar --force && mix deps.get
COPY elixir/ ./
RUN mix deps.compile && mix compile && mix test test/symphony_elixir/sesh_adapter_test.exs test/sesh_grant_validation_test.exs test/sesh_grant_scope_test.exs test/sesh_worker_boundary_test.exs test/sesh_execution_test.exs test/sesh_bridge_test.exs
# The run viewer's gateway: its own venv from a hash-pinned lock (no network at runtime, nothing resolved).
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv && rm -rf /var/lib/apt/lists/*
COPY deploy/viewer_gateway/requirements.lock /tmp/viewer-requirements.lock
RUN python3 -m venv /opt/viewer && /opt/viewer/bin/pip install --no-cache-dir --require-hashes -r /tmp/viewer-requirements.lock && rm /tmp/viewer-requirements.lock
COPY deploy/viewer_gateway/ /app/viewer_gateway/
COPY deploy/runtime_identity.exs /app/runtime_identity.exs
COPY deploy/marathon_smoke.exs /app/marathon_smoke.exs
COPY deploy/bootstrap_health.exs /app/bootstrap_health.exs
COPY deploy/worker/ /app/worker/
COPY --from=sandbox_sdk /sdk/node_modules /app/worker/node_modules
COPY docs/contracts/ /docs/contracts/
RUN SYMPHONY_EXPECT_SDK=1 node --test /app/worker/*.test.mjs
ENV PORT=8080
EXPOSE 8080
CMD ["elixir", "-S", "mix", "run", "--no-start", "/app/bootstrap_health.exs"]
