# Public ingress exposes health, public identity and disabled-by-default broker routes.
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

  # Hades delivers each signed admission statement here, over HTTPS, because it runs in another
  # Railway project and cannot reach this service's private network. The route authenticates nothing
  # itself: it forwards the exact bytes and the three headers the controller's intake checks (the
  # HMAC over timestamp and body, then the statement's own Ed25519 signature against the pinned
  # keys), and answers what the intake answers. Off with the intake: no secret, no listener, 502.
  @intake_path "/internal/v1/admission-statements"
  @intake_max 65_536
  @intake_bases ["http://127.0.0.1:8084", "http://[::1]:8084"]
  # The same shapes the intake demands: a request that cannot pass them is refused before its body is read.
  @intake_ts ~r/^[1-9][0-9]{9,10}$/
  @intake_sig ~r/^v1=[0-9a-f]{64}$/

  def call(%Plug.Conn{method: "POST", request_path: @intake_path} = conn, _opts) do
    with "" <- conn.query_string,
         ["application/json"] <- get_req_header(conn, "content-type"),
         [ts] <- get_req_header(conn, "x-symphony-admission-timestamp"),
         [sig] <- get_req_header(conn, "x-symphony-admission-signature"),
         true <- Regex.match?(@intake_ts, ts) and Regex.match?(@intake_sig, sig),
         :ok <- intake_declared_size_ok(conn),
         {:ok, body, conn} <- read_body(conn, length: @intake_max, read_length: @intake_max + 1, read_timeout: 5_000),
         true <- byte_size(body) <= @intake_max do
      headers = [
        {"content-type", "application/json"},
        {"x-symphony-admission-timestamp", ts},
        {"x-symphony-admission-signature", sig}
      ]

      case forward_intake(@intake_bases, body, headers) do
        {:ok, %{status: status, body: reply}} when is_binary(reply) and byte_size(reply) <= 4_096 ->
          conn |> put_resp_content_type("application/json") |> put_resp_header("cache-control", "no-store") |> send_resp(status, reply)

        _ ->
          send_resp(conn, 502, "Intake unavailable")
      end
    else
      :too_large -> conn |> put_resp_header("connection", "close") |> send_resp(413, "Too large")
      {:more, _, conn} -> conn |> put_resp_header("connection", "close") |> send_resp(413, "Too large")
      _ -> send_resp(conn, 403, "Refused")
    end
  rescue
    _ -> send_resp(conn, 502, "Intake unavailable")
  end

  @viewer_base "http://127.0.0.1:8090"
  @sentence_max 4_096

  # Match the two language endpoints before the broker. The preview is anonymous.
  # Only the fixed run endpoint receives a bearer. Neither accepts browser state.
  def call(%Plug.Conn{method: "POST", request_path: path} = conn, _opts)
      when path in ["/styx/check", "/styx/run"] do
    conn = put_resp_header(conn, "cache-control", "no-store")
    {timeout, limit, statuses} =
      case path do
        "/styx/check" -> {5_000, 32_768, [200, 400, 413]}
        "/styx/run" -> {15_000, 4_194_304, [200, 400, 401, 403, 404, 409, 413, 503]}
      end

    with :enabled <- if(viewer_up?(), do: :enabled, else: :disabled),
         "" <- conn.query_string,
         ["application/json"] <- get_req_header(conn, "content-type"),
         {:ok, headers} <- language_headers(path, conn),
         :ok <- declared_size_ok(conn, @sentence_max),
         {:ok, body, conn} <- read_body(conn, length: @sentence_max, read_length: @sentence_max + 1, read_timeout: 5_000),
         true <- byte_size(body) <= @sentence_max do
      with {:ok, %{status: status, body: reply}} <- Req.post(@viewer_base <> path, body: body, headers: headers,
             retry: false, redirect: false, decode_body: false, receive_timeout: timeout, connect_options: [timeout: 1_000]),
           true <- status in statuses and is_binary(reply) and byte_size(reply) <= limit do
        conn = if status == 401, do: put_resp_header(conn, "www-authenticate", "Bearer"), else: conn
        conn |> put_resp_content_type("application/json") |> send_resp(status, reply)
      else
        _ -> send_resp(conn, 502, "Viewer unavailable")
      end
    else
      :disabled -> send_resp(conn, 404, "Not found")
      :unauthorized -> conn |> put_resp_header("www-authenticate", "Bearer") |> send_resp(401, "Bearer required")
      false -> conn |> put_resp_header("connection", "close") |> send_resp(413, "Too large")
      :too_large -> conn |> put_resp_header("connection", "close") |> send_resp(413, "Too large")
      {:more, _, conn} -> conn |> put_resp_header("connection", "close") |> send_resp(413, "Too large")
      _ -> send_resp(conn, 400, "Send JSON without query parameters")
    end
  rescue
    _ -> send_resp(conn, 502, "Viewer unavailable")
  end

  def call(%Plug.Conn{method: "POST", request_path: path} = conn, _opts) do
    if path == "/v1/operation" or Regex.match?(~r|^/runs/sesh-[0-9a-f]{64}/v1/chat/completions$|, path) do
      with "" <- conn.query_string,
           [auth] <- get_req_header(conn, "authorization"),
           true <- Regex.match?(~r/^Bearer [0-9a-f]{64}$/, auth),
           ["application/json"] <- get_req_header(conn, "content-type"),
           :ok <- declared_size_ok(conn, 10_485_760),
           :ok <- broker_knows(path, auth),
           {:ok, body, conn} <- read_body(conn, length: 10_485_760, read_length: 10_485_761, read_timeout: 10_000),
           true <- byte_size(body) <= 10_485_760 do
        case Req.post("http://127.0.0.1:8081" <> path, body: body,
               headers: [{"authorization", auth}, {"content-type", "application/json"}],
               retry: false, redirect: false, decode_body: false, receive_timeout: 295_000) do
          {:ok, %{status: status, body: reply}} when is_binary(reply) and byte_size(reply) <= 1_048_576 ->
            conn |> put_resp_content_type("application/json") |> put_resp_header("cache-control", "no-store") |> send_resp(status, reply)
          _ -> send_resp(conn, 502, "Broker unavailable")
        end
      else
        _ -> send_resp(conn, 403, "Refused")
      end
    else
      send_resp(conn, 404, "Not found")
    end
  rescue
    _ -> send_resp(conn, 502, "Broker unavailable")
  end

  # The run viewer. The gateway (deploy/viewer_gateway, Python, authkit) signs the owner in and answers for the app
  # to Charon; this passes only its own routes to it over loopback, and nothing else. It holds no data and no
  # decision: the gateway checks the session before it asks the controller for anything. Off with the gateway
  # (no token, secret or viewer subject configured): 404, like any other path.
  @viewer_get ~r"^(/ui|/ui/|/ui/ui\.js|/ui/place\.js|/ui/ferry\.js|/ui/ui\.css|/ui/theme\.js|/ui/palettes\.js|/ui/profile-seal\.js|/ui/api/[a-z0-9/_-]{1,160}|/health|/api/auth/(me|start|callback)|/\.well-known/montymi\.json|/\.well-known/montymi/kits\.json|/styx/(grammar|check))$"
  @viewer_icons ~w(
    /favicon.ico /apple-touch-icon.png /brand/favicon.svg /brand/favicon-96x96.png
    /brand/safari-pinned-tab.svg /brand/symphony-mark-dark.svg /brand/symphony-mark-primary.svg
    /brand/site.webmanifest /brand/icons/symphony-dark-192.png /brand/icons/symphony-dark-512.png
    /brand/icons/symphony-dark-1024.png /brand/icons/symphony-dark-maskable-512.png
    /brand/icons/symphony-dark-maskable-1024.png /brand/icons/symphony-monochrome-512.png
  )
  @viewer_relay ~w(content-type location set-cookie cache-control content-security-policy x-content-type-options referrer-policy cross-origin-resource-policy)

  # The base address is the viewer's front door: where the viewer is up, send the browser to /ui. Off with the gateway,
  # it is a 404 like any other path.
  def call(%Plug.Conn{method: "GET", request_path: "/"} = conn, _opts) do
    if viewer_up?() do
      conn |> put_resp_header("location", "/ui") |> send_resp(303, "")
    else
      send_resp(conn, 404, "Not found")
    end
  end

  def call(%Plug.Conn{method: method, request_path: path} = conn, _opts) when method in ["GET", "POST"] do
    viewer_get? = method == "GET" and (path in @viewer_icons or Regex.match?(@viewer_get, path))

    if viewer_up?() and (viewer_get? or (method == "POST" and path == "/api/auth/logout")) do
      url = @viewer_base <> path <> if(conn.query_string == "", do: "", else: "?" <> String.slice(conn.query_string, 0, 2048))
      headers = for name <- ["cookie", "accept"], [value] <- [get_req_header(conn, name)], do: {name, value}

      case Req.request(method: if(method == "GET", do: :get, else: :post), url: url, headers: headers, body: "", retry: false,
             redirect: false, decode_body: false, receive_timeout: 15_000, connect_options: [timeout: 1_000]) do
        {:ok, %{status: status, body: reply, headers: upstream}} when is_binary(reply) and byte_size(reply) <= 4_194_304 ->
          conn =
            Enum.reduce(@viewer_relay, conn, fn name, acc ->
              Enum.reduce(Map.get(upstream, name, []), acc, fn value, inner ->
                if name == "set-cookie", do: prepend_resp_headers(inner, [{name, value}]), else: put_resp_header(inner, name, value)
              end)
            end)

          send_resp(conn, status, reply)

        _ ->
          send_resp(conn, 502, "Viewer unavailable")
      end
    else
      send_resp(conn, 404, "Not found")
    end
  rescue
    _ -> send_resp(conn, 502, "Viewer unavailable")
  end

  def call(conn, _opts), do: send_resp(conn, 404, "Not found")

  defp viewer_up?, do: :persistent_term.get({__MODULE__, :viewer}, false)

  defp language_headers("/styx/check", _conn), do: {:ok, [{"content-type", "application/json"}]}

  # Only check the wire format here. AuthKit verifies the signature, audience,
  # gateway client, token lifetime and player role before any controller read.
  defp language_headers("/styx/run", conn) do
    with [auth] <- get_req_header(conn, "authorization"),
         true <- Regex.match?(~r/\ABearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\z/, auth) do
      {:ok, [{"content-type", "application/json"}, {"authorization", auth}]}
    else
      _ -> :unauthorized
    end
  end

  # The public side takes bodies of megabytes, so the controller is asked first (token only, no body) whether this
  # token belongs to a live grant for this run; a stranger with any 64-hex string never gets a byte buffered.
  defp broker_knows(path, auth) do
    case Req.post("http://127.0.0.1:8081" <> path <> "/probe", body: "", headers: [{"authorization", auth}],
           retry: false, redirect: false, decode_body: false, receive_timeout: 2_000, connect_options: [timeout: 1_000]) do
      {:ok, %{status: 204}} -> :ok
      _ -> :unknown
    end
  end

  defp declared_size_ok(conn, max) do
    case get_req_header(conn, "content-length") do
      [len] -> if match?({n, ""} when n <= max, Integer.parse(len)), do: :ok, else: :too_large
      _ -> :ok
    end
  end

  # A declared length over the limit is refused before a byte of the body is read.
  defp intake_declared_size_ok(conn) do
    case get_req_header(conn, "content-length") do
      [len] -> if match?({n, ""} when n <= @intake_max, Integer.parse(len)), do: :ok, else: :too_large
      _ -> :ok
    end
  end

  # The intake binds `::` (the private network is IPv6); loopback is reached over whichever family answers.
  # The intake answers in milliseconds, so a short wait: a slow or absent upstream is a 502, not a held connection.
  defp forward_intake([base | rest], body, headers) do
    case Req.post(base <> @intake_path, body: body, headers: headers, retry: false, redirect: false, decode_body: false,
           receive_timeout: 2_000, connect_options: [timeout: 1_000]) do
      {:ok, _} = ok -> ok
      {:error, _} when rest != [] -> forward_intake(rest, body, headers)
      other -> other
    end
  end
end

{:ok, _} = Application.ensure_all_started(:bandit)
# The operator policy: who this service is and where it invokes capabilities. Unset or invalid, every
# Sesh call refuses. The digest is the same one the Node controller reports for the same text.
case SymphonyElixir.Sesh.Policy.boot(System.get_env()) do
  {:ok, policy} -> IO.puts("SESH_POLICY_ELIXIR loaded " <> String.slice(policy.digest, 0, 12))
  :unset -> IO.puts("SESH_POLICY_ELIXIR not_configured")
  {:error, _} -> IO.puts("SESH_POLICY_ELIXIR refused invalid_policy")
end
identity = StyxBootstrap.Identity.init!()
{:ok, _} = Application.ensure_all_started(:req)
broker = Port.open({:spawn_executable, "/usr/local/bin/node"}, [:binary, :exit_status, args: ["/app/worker/controller-server.mjs"]])
# The controller prints fixed status codes only (SESH_* lines: a word, then up to four lowercase
# codes). Those are the only controller lines that reach the service log; anything else is dropped.
status_line = ~r/^SESH_[A-Z_]+( [a-z0-9_]+){0,4}$/
# Port output is a byte stream; readiness may arrive in multiple chunks.
await_ready = fn await_ready, buffer, deadline ->
  remaining = max(0, deadline - System.monotonic_time(:millisecond))
  receive do
    {^broker, {:data, chunk}} ->
      buffer = buffer <> chunk
      cond do
        byte_size(buffer) > 4096 -> raise "broker startup output exceeded limit"
        String.ends_with?(buffer, "\n") and Enum.any?(String.split(buffer, "\n", trim: true), &(&1 in ["BROKER_LISTENING disabled", "BROKER_LISTENING configured"])) ->
          IO.puts(if("BROKER_LISTENING configured" in String.split(buffer, "\n", trim: true), do: "BROKER_LISTENING configured", else: "BROKER_LISTENING disabled"))
          # Status lines that arrived with the ready line (dispatch and admission intake state).
          buffer |> String.split("\n", trim: true) |> Enum.filter(&Regex.match?(status_line, &1)) |> Enum.each(&IO.puts/1)
        true -> await_ready.(await_ready, buffer, deadline)
      end
    {^broker, {:exit_status, _}} -> raise "broker startup failed"
  after
    remaining -> raise "broker startup timeout"
  end
end
await_ready.(await_ready, "", System.monotonic_time(:millisecond) + 10_000)
IO.puts("Symphony public identity " <> Jason.encode!(identity))
# The run viewer's gateway (Python, in its own venv): only when the operator has set the values it needs.
# Output is not captured (it goes to the service log, with access logging off: a sign-in callback carries a code).
# Sign-in comes from ids made by hand (AUTH_ISSUER, AUTH_CLIENT_ID, AUTH_PROJECT_ID) or, for an admitted app, from Charon
# against the pinned AUTH_NETWORK_KEY.
viewer_env = Enum.map(["SYMPHONY_UI_TOKEN", "AUTH_STATE_SECRET"], &System.get_env/1)
viewer_sign_in = Enum.all?(["AUTH_ISSUER", "AUTH_CLIENT_ID", "AUTH_PROJECT_ID"], &(System.get_env(&1, "") != "")) or System.get_env("AUTH_NETWORK_KEY", "") != ""

if Enum.all?(viewer_env, &(is_binary(&1) and &1 != "")) and viewer_sign_in and File.exists?("/opt/viewer/bin/uvicorn") do
  Port.open({:spawn_executable, "/opt/viewer/bin/uvicorn"},
    [:nouse_stdio, :hide, args: ["app:from_env", "--factory", "--app-dir", "/app/viewer_gateway", "--host", "127.0.0.1", "--port", "8090", "--no-access-log", "--log-level", "warning"]])
  :persistent_term.put({StyxBootstrap.Health, :viewer}, true)
  IO.puts("SESH_VIEWER enabled")
else
  IO.puts("SESH_VIEWER off")
end
port = System.fetch_env!("PORT") |> String.to_integer()
{:ok, _} = Bandit.start_link(plug: {StyxBootstrap.Health, identity}, port: port, ip: {0, 0, 0, 0})
# Off unless SYMPHONY_SESH_DISPATCH=enabled. Loopback-only bridge to the controller;
# it never adds a public route and never makes a ticket dispatchable.
case SymphonyElixir.Sesh.Bridge.start_specs(System.get_env()) do
  :disabled ->
    :ok

  {:ok, specs} ->
    {:ok, _} = Supervisor.start_link(specs, strategy: :one_for_one)
    IO.puts("SESH_BRIDGE enabled")

  {:error, code} ->
    IO.puts("SESH_BRIDGE refused " <> Atom.to_string(code))
end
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
# Forward the controller's later status lines (a refused or retained dispatch, a failed intake
# listen) line by line, and fail when it exits. Unmatched data used to pile up in this mailbox
# unread, so those lines never reached the log and the mailbox only grew.
forward_status = fn forward_status, partial ->
  receive do
    {^broker, {:data, chunk}} ->
      {complete, [rest]} = (partial <> chunk) |> String.split("\n") |> Enum.split(-1)
      complete |> Enum.filter(&Regex.match?(status_line, &1)) |> Enum.each(&IO.puts/1)
      forward_status.(forward_status, binary_part(rest, 0, min(byte_size(rest), 512)))

    {^broker, {:exit_status, _}} ->
      raise "broker exited"
  end
end

forward_status.(forward_status, "")
