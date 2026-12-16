# Public ingress exposes health and public identity material only.
# No scheduler, dashboard, credentials, ticket data or worker is started here.
Code.require_file("/app/runtime_identity.exs")
Code.require_file("/app/marathon_smoke.exs")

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
# One read-only smoke check, with no credentials or ticket text in logs.
Task.start(fn ->
  case Application.ensure_all_started(:req) do
    {:ok, _} ->
      case SymphonyElixir.Sesh.Adapter.fetch_issues_by_ids(["30"]) do
        {:ok, [%{id: "30", dispatchable: false}]} -> IO.puts("STYX_SESH_SMOKE ok read-only")
        {:error, {kind, status}} when is_atom(kind) and is_integer(status) ->
          IO.puts("STYX_SESH_SMOKE refused " <> Atom.to_string(kind) <> " " <> Integer.to_string(status))
        {:error, kind} when is_atom(kind) -> IO.puts("STYX_SESH_SMOKE refused " <> Atom.to_string(kind))
        _ -> IO.puts("STYX_SESH_SMOKE unexpected response")
      end
    _ -> IO.puts("STYX_SESH_SMOKE transport unavailable")
  end
end)
Task.start(fn ->
  case Application.ensure_all_started(:req) do
    {:ok, _} -> StyxBootstrap.MarathonSmoke.run()
    _ -> IO.puts("MARATHON_SMOKE transport unavailable")
  end
end)
Process.sleep(:infinity)
