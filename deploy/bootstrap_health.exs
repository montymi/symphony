# Public ingress exposes health and public identity material only.
# No scheduler, dashboard, credentials, ticket data or worker is started here.
Code.require_file("/app/runtime_identity.exs")

defmodule StyxBootstrap.Health do
  import Plug.Conn

  def init(opts), do: opts

  def call(%Plug.Conn{method: "GET", request_path: "/healthz"} = conn, _opts) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(200, ~s({"status":"ok","mode":"bootstrap","dispatch":false}))
  end

  def call(%Plug.Conn{method: "GET", request_path: "/.well-known/symphony-identity.json"} = conn, identity) do
    conn
    |> put_resp_content_type("application/json")
    |> put_resp_header("cache-control", "no-store")
    |> send_resp(200, Jason.encode!(identity))
  end

  def call(conn, _opts), do: send_resp(conn, 404, "Not found")
end

{:ok, _} = Application.ensure_all_started(:bandit)
identity = StyxBootstrap.Identity.init!()
IO.puts("Symphony public identity " <> Jason.encode!(identity))
port = System.fetch_env!("PORT") |> String.to_integer()
{:ok, _} = Bandit.start_link(plug: {StyxBootstrap.Health, identity}, port: port, ip: {0, 0, 0, 0})
Process.sleep(:infinity)
