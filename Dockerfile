FROM elixir:1.19.5-otp-28
RUN command -v openssl >/dev/null
WORKDIR /app/elixir
COPY elixir/mix.exs elixir/mix.lock ./
RUN mix local.hex --force && mix local.rebar --force && mix deps.get
COPY elixir/ ./
RUN mix deps.compile && mix compile && mix test test/symphony_elixir/sesh_adapter_test.exs test/sesh_grant_validation_test.exs test/sesh_worker_boundary_test.exs
COPY deploy/runtime_identity.exs /app/runtime_identity.exs
COPY deploy/marathon_smoke.exs /app/marathon_smoke.exs
COPY deploy/bootstrap_health.exs /app/bootstrap_health.exs
ENV PORT=8080
EXPOSE 8080
CMD ["elixir", "-S", "mix", "run", "--no-start", "/app/bootstrap_health.exs"]
