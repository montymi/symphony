FROM node:24-bookworm-slim AS node_runtime
FROM elixir:1.19.5-otp-28
COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/node
RUN command -v openssl >/dev/null && node -e 'require("node:sqlite")'
WORKDIR /app/elixir
COPY elixir/mix.exs elixir/mix.lock ./
RUN mix local.hex --force && mix local.rebar --force && mix deps.get
COPY elixir/ ./
RUN mix deps.compile && mix compile && mix test test/symphony_elixir/sesh_adapter_test.exs test/sesh_grant_validation_test.exs test/sesh_grant_scope_test.exs test/sesh_worker_boundary_test.exs test/sesh_execution_test.exs test/sesh_bridge_test.exs
COPY deploy/runtime_identity.exs /app/runtime_identity.exs
COPY deploy/marathon_smoke.exs /app/marathon_smoke.exs
COPY deploy/bootstrap_health.exs /app/bootstrap_health.exs
COPY deploy/worker/ /app/worker/
COPY docs/contracts/ /docs/contracts/
RUN node --test /app/worker/*.test.mjs
ENV PORT=8080
EXPOSE 8080
CMD ["elixir", "-S", "mix", "run", "--no-start", "/app/bootstrap_health.exs"]
