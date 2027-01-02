# Run from elixir/ with MIX_ENV=test mix run --no-start ../deploy/viewer_relay_test.exs.
# Compile the production Plug alone. Never evaluate controller/worker startup.
ExUnit.start()
{:ok, _} = Application.ensure_all_started(:req)
path = Path.join(__DIR__, "bootstrap_health.exs")
{:__block__, _, statements} = path |> File.read!() |> Code.string_to_quoted!()

[health] =
  for {:defmodule, _, [{:__aliases__, _, [:StyxBootstrap, :Health]}, _]} = mod <- statements,
      do: mod

Code.compile_quoted(health, path)

defmodule ViewerRelayTest do
  use ExUnit.Case, async: false
  import Plug.Conn
  alias StyxBootstrap.Health

  @auth "Bearer synthetic.header.signature"
  @body ~s({"q":"runs","expect":"read","canonical":"runs"})
  @key {Health, :viewer}

  setup do
    saved = Req.default_options()
    :persistent_term.put(@key, true)

    on_exit(fn ->
      Req.default_options(saved)
      :persistent_term.erase(@key)
    end)

    reply(200, ~s({"ok":true}))
    :ok
  end

  defp reply(status, body) do
    test = self()

    Req.default_options(
      plug: fn req ->
        {:ok, sent_body, req} = read_body(req)
        send(test, {:forwarded, req, sent_body})

        req
        |> put_resp_header("location", "https://elsewhere.example")
        |> put_resp_header("set-cookie", "never=relay")
        |> send_resp(status, body)
      end
    )
  end

  defp request(path, body \\ @body) do
    Plug.Test.conn(:post, path, body)
    |> put_req_header("authorization", @auth)
    |> put_req_header("cookie", "symphony_session=browser")
    |> put_req_header("x-private", "irrelevant")
    |> put_req_header("content-type", "application/json")
  end

  test "the exact run path sends only the bearer and JSON to the viewer" do
    conn = Health.call(request("/styx/run"), [])
    assert conn.status == 200
    assert get_resp_header(conn, "cache-control") == ["no-store"]
    assert get_resp_header(conn, "set-cookie") == []
    assert get_resp_header(conn, "location") == []
    refute String.contains?(conn.resp_body, @auth)
    assert_received {:forwarded, req, @body}
    assert req.method == "POST"
    assert request_url(req) == "http://127.0.0.1:8090/styx/run"
    assert get_req_header(req, "authorization") == [@auth]
    assert get_req_header(req, "content-type") == ["application/json"]
    assert get_req_header(req, "cookie") == []
    assert get_req_header(req, "x-private") == []
  end

  test "the anonymous preview still drops credentials" do
    assert Health.call(request("/styx/check", ~s({"q":"runs"})), []).status == 200
    assert_received {:forwarded, req, _}
    assert get_req_header(req, "authorization") == []
    assert get_req_header(req, "cookie") == []
  end

  test "rejects ambiguous, unauthenticated, malformed and oversized requests before forwarding" do
    conn = request("/styx/run")
    duplicate = %{conn | req_headers: [{"authorization", @auth} | conn.req_headers]}
    assert Health.call(duplicate, []).status == 401
    assert Health.call(delete_req_header(conn, "authorization"), []).status == 401
    assert Health.call(put_req_header(conn, "authorization", "Basic wrong"), []).status == 401
    assert Health.call(request("/styx/run?q=runs"), []).status == 400
    assert Health.call(put_req_header(conn, "content-type", "text/plain"), []).status == 400
    assert Health.call(request("/styx/run", String.duplicate("a", 4097)), []).status == 413
    assert Health.call(request("/styx/run/stop"), []).status == 404
    assert Health.call(Plug.Test.conn(:get, "/styx/run"), []).status == 404
    :persistent_term.put(@key, false)
    assert Health.call(conn, []).status == 404
    refute_received {:forwarded, _, _}
  end

  test "keeps auth status, never follows a redirect or exposes a failure body" do
    for status <- [401, 403] do
      reply(status, ~s({"error":"refused"}))
      assert Health.call(request("/styx/run"), []).status == status
      assert_received {:forwarded, _, _}
    end

    for status <- [307, 500] do
      reply(status, "private details")
      conn = Health.call(request("/styx/run"), [])
      assert conn.status == 502
      refute conn.resp_body =~ "private details"
      assert_received {:forwarded, _, _}
      refute_received {:forwarded, _, _}
    end
  end

  test "the base address sends the browser to the viewer, and is a 404 where the viewer is off" do
    conn = Health.call(Plug.Test.conn(:get, "/"), [])
    assert conn.status == 303
    assert get_resp_header(conn, "location") == ["/ui"]
    refute_received {:forwarded, _, _}

    :persistent_term.put(@key, false)
    assert Health.call(Plug.Test.conn(:get, "/"), []).status == 404
  end

  test "the viewer's theme files are relayed like its script and styles" do
    for path <- ["/ui/theme.js", "/ui/palettes.js", "/ui/profile-seal.js", "/ui/ui.js", "/ui/place.js", "/ui/ferry.js", "/ui/ui.css"] do
      assert Health.call(Plug.Test.conn(:get, path), []).status == 200
      assert_received {:forwarded, req, _}
      assert request_url(req) == "http://127.0.0.1:8090" <> path
    end

    assert Health.call(Plug.Test.conn(:get, "/ui/other.js"), []).status == 404
  end

  test "the viewer relays only the shipped icon files and only while enabled" do
    brand = Path.join(__DIR__, "viewer_gateway/ui/brand")
    files = Path.wildcard(Path.join(brand, "**/*")) |> Enum.filter(&File.regular?/1)
    assert files != []

    for file <- files do
      name = Path.relative_to(file, brand)
      prefix = if name in ["favicon.ico", "apple-touch-icon.png"], do: "/", else: "/brand/"
      path = prefix <> name
      assert Health.call(Plug.Test.conn(:get, path), []).status == 200
      assert_received {:forwarded, req, _}
      assert request_url(req) == "http://127.0.0.1:8090" <> path
    end

    assert Health.call(Plug.Test.conn(:get, "/brand/unlisted.svg"), []).status == 404
    assert Health.call(Plug.Test.conn(:post, "/brand/site.webmanifest"), []).status == 404
    :persistent_term.put(@key, false)
    assert Health.call(Plug.Test.conn(:get, "/favicon.ico"), []).status == 404
    refute_received {:forwarded, _, _}
  end
end
