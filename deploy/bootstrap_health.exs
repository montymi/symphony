# Public ingress deliberately exposes only a static health endpoint.
# No scheduler, dashboard, credentials, ticket data or worker is started here.
defmodule StyxBootstrap.Health do
  import Plug.Conn

  def init(opts), do: opts

  def call(%Plug.Conn{method: "GET", request_path: "/healthz"} = conn, _opts) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(200, ~s({"status":"ok","mode":"bootstrap","dispatch":false}))
  end

  def call(conn, _opts), do: send_resp(conn, 404, "Not found")
end

{:ok, _} = Application.ensure_all_started(:bandit)
port = System.fetch_env!("PORT") |> String.to_integer()
{:ok, _} = Bandit.start_link(plug: StyxBootstrap.Health, port: port, ip: {0, 0, 0, 0})
Process.sleep(:infinity)
