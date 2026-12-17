defmodule SymphonyElixir.Sesh.CoverageTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.Sesh.{Adapter, Execution, ServiceAuth}

  @hash "sha256:" <> String.duplicate("a", 64)
  @nonce String.duplicate("b", 32)
  @pr "https://github.com/montymi/sesh/pull/87"
  @sesh_verbs ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"]
  @ariadne_verbs ~w(ariadne.connections@1 ariadne.decisions@1 ariadne.neighbors@1 ariadne.query@1 ariadne.repos@1)

  setup do
    defaults = Req.default_options()
    envs = ~w(STYX_SERVICE_USER_ID STYX_SERVICE_KEY_ID STYX_GATEWAY_PROJECT_ID)
    saved = Map.new(envs, &{&1, System.get_env(&1)})
    saved_path = Application.get_env(:symphony_elixir, :styx_key_path)

    on_exit(fn ->
      Req.default_options(defaults)
      Enum.each(saved, fn {k, v} -> if v, do: System.put_env(k, v), else: System.delete_env(k) end)
      restore_key_path(saved_path)
    end)

    dir = Path.join(System.tmp_dir!(), "sesh-auth-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    {:ok, dir: dir}
  end

  defp restore_key_path(nil), do: Application.delete_env(:symphony_elixir, :styx_key_path)
  defp restore_key_path(path), do: Application.put_env(:symphony_elixir, :styx_key_path, path)

  defp put_identity(dir, mode \\ 0o600) do
    System.put_env("STYX_SERVICE_USER_ID", "404153149151043513")
    System.put_env("STYX_SERVICE_KEY_ID", "456")
    System.put_env("STYX_GATEWAY_PROJECT_ID", "789")
    key = :public_key.generate_key({:rsa, 2048, 65_537})
    path = Path.join(dir, "private.pem")
    File.write!(path, :public_key.pem_encode([:public_key.pem_entry_encode(:RSAPrivateKey, key)]))
    File.chmod!(path, mode)
    Application.put_env(:symphony_elixir, :styx_key_path, path)
    path
  end

  defp json(conn, status, body) do
    conn
    |> Plug.Conn.put_resp_content_type("application/json")
    |> Plug.Conn.send_resp(status, Jason.encode!(body))
  end

  defp stub(fun), do: Req.default_options(plug: fun)

  defp ticket(overrides \\ %{}) do
    item =
      Map.merge(
        %{"id" => 30, "session" => "Sesh", "title" => "T", "description" => "D", "status" => "ready", "ready_revision" => 1, "text_hash" => @hash, "comments" => []},
        overrides
      )

    %{"ok" => true, "capability" => "sesh.tickets", "result" => %{"items" => [item]}}
  end

  defp grants(extra \\ %{}) do
    Map.merge(
      %{"service" => "symphony", "grants" => [%{"app_id" => "sesh", "verbs" => @sesh_verbs}], "audiences" => ["111"]},
      extra
    )
  end

  describe "ServiceAuth.token/0" do
    test "fails closed without identity configuration" do
      Enum.each(~w(STYX_SERVICE_USER_ID STYX_SERVICE_KEY_ID STYX_GATEWAY_PROJECT_ID), &System.delete_env/1)
      assert {:error, :missing_styx_identity_config} = ServiceAuth.token()
      System.put_env("STYX_SERVICE_USER_ID", "404153149151043513")
      System.put_env("STYX_SERVICE_KEY_ID", "not-digits")
      System.put_env("STYX_GATEWAY_PROJECT_ID", "789")
      assert {:error, :missing_styx_identity_config} = ServiceAuth.token()
    end

    test "refuses missing, loose-mode, symlinked and malformed keys", %{dir: dir} do
      path = put_identity(dir)
      Application.put_env(:symphony_elixir, :styx_key_path, Path.join(dir, "absent.pem"))
      assert {:error, :invalid_styx_key} = ServiceAuth.token()

      File.chmod!(path, 0o644)
      Application.put_env(:symphony_elixir, :styx_key_path, path)
      assert {:error, :invalid_styx_key} = ServiceAuth.token()

      File.chmod!(path, 0o600)
      link = Path.join(dir, "link.pem")
      File.ln_s!(path, link)
      Application.put_env(:symphony_elixir, :styx_key_path, link)
      assert {:error, :invalid_styx_key} = ServiceAuth.token()

      junk = Path.join(dir, "junk.pem")
      File.write!(junk, "not a pem")
      File.chmod!(junk, 0o600)
      Application.put_env(:symphony_elixir, :styx_key_path, junk)
      assert {:error, :invalid_styx_key} = ServiceAuth.token()

      bad = Path.join(dir, "bad.pem")
      File.write!(bad, "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n")
      File.chmod!(bad, 0o600)
      Application.put_env(:symphony_elixir, :styx_key_path, bad)
      assert {:error, :invalid_styx_key} = ServiceAuth.token()
    end

    test "issues a token only after the exact grants are validated", %{dir: dir} do
      put_identity(dir)
      owner = self()

      stub(fn conn ->
        case conn.request_path do
          "/oauth/v2/token" ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            send(owner, {:token_request, URI.decode_query(body)})
            json(conn, 200, %{"access_token" => "tok"})

          "/rest/v1/service/grants" ->
            assert {"authorization", "Bearer tok"} in conn.req_headers
            json(conn, 200, grants())
        end
      end)

      assert {:ok, "tok"} = ServiceAuth.token()
      assert_received {:token_request, first}
      assert first["scope"] =~ "urn:zitadel:iam:org:project:id:789:aud"
      refute first["scope"] =~ ":111:"
      assert_received {:token_request, second}
      assert second["scope"] =~ ":789:aud"
      assert second["scope"] =~ ":111:aud"
    end

    test "reports token endpoint and grant endpoint failures without a fallback", %{dir: dir} do
      put_identity(dir)
      stub(fn conn -> json(conn, 503, %{}) end)
      assert {:error, {:styx_token_http, 503}} = ServiceAuth.token()

      stub(fn conn -> json(conn, 200, %{"access_token" => ""}) end)
      assert {:error, {:styx_token_http, 200}} = ServiceAuth.token()

      stub(fn _conn -> raise "boom" end)
      assert {:error, :styx_token_failed} = ServiceAuth.token()

      stub(fn conn -> Req.Test.transport_error(conn, :econnrefused) end)
      assert {:error, :styx_token_transport} = ServiceAuth.token()

      stub(fn conn ->
        if conn.request_path == "/oauth/v2/token", do: json(conn, 200, %{"access_token" => "tok"}), else: json(conn, 403, %{})
      end)

      assert {:error, {:styx_grants_http, 403}} = ServiceAuth.token()

      stub(fn conn ->
        if conn.request_path == "/oauth/v2/token", do: json(conn, 200, %{"access_token" => "tok"}), else: Req.Test.transport_error(conn, :timeout)
      end)

      assert {:error, :styx_grants_transport} = ServiceAuth.token()

      stub(fn conn ->
        if conn.request_path == "/oauth/v2/token",
          do: json(conn, 200, %{"access_token" => "tok"}),
          else: json(conn, 200, grants(%{"grants" => [%{"app_id" => "chess", "verbs" => ["chess.games@1"]}]}))
      end)

      assert {:error, :unexpected_styx_grants} = ServiceAuth.token()
    end
  end

  describe "ServiceAuth.validate_grants/1" do
    test "accepts only exact sesh grants, optionally with the exact read-only Ariadne grant" do
      assert {:ok, ["111"]} = ServiceAuth.validate_grants(grants())
      read_only = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => ["sesh.tickets@1"]}]})
      assert {:ok, ["111"]} = ServiceAuth.validate_grants(read_only)

      both = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => @sesh_verbs}, %{"app_id" => "ariadne", "verbs" => @ariadne_verbs}], "audiences" => ["111", "222"]})
      assert {:ok, ["111", "222"]} = ServiceAuth.validate_grants(both)
    end

    test "rejects wildcards, extra verbs, extra apps, missing apps and mismatched audiences" do
      extra_verb = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => @sesh_verbs ++ ["sesh.close@1"]}]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(extra_verb)

      partial = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => ["sesh.claim@1", "sesh.tickets@1"]}]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(partial)

      wide = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => @sesh_verbs}, %{"app_id" => "ariadne", "verbs" => ["ariadne.query@1"]}], "audiences" => ["1", "2"]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(wide)

      with_languages = ["ariadne.languages@1" | @ariadne_verbs]

      languages =
        grants(%{
          "grants" => [%{"app_id" => "sesh", "verbs" => @sesh_verbs}, %{"app_id" => "ariadne", "verbs" => with_languages}],
          "audiences" => ["1", "2"]
        })

      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(languages)

      ariadne_only = grants(%{"grants" => [%{"app_id" => "ariadne", "verbs" => @ariadne_verbs}]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(ariadne_only)

      other_app = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => @sesh_verbs}, %{"app_id" => "chess", "verbs" => ["x"]}], "audiences" => ["1", "2"]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(other_app)

      bad_verbs = grants(%{"grants" => [%{"app_id" => "sesh", "verbs" => "sesh.tickets@1"}]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(bad_verbs)

      no_app = grants(%{"grants" => [%{"verbs" => @sesh_verbs}]})
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(no_app)

      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(grants(%{"audiences" => ["1", "2"]}))
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(grants(%{"service" => "other"}))
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(nil)
    end

    test "rejects duplicate or non-numeric audiences" do
      two = [%{"app_id" => "sesh", "verbs" => @sesh_verbs}, %{"app_id" => "ariadne", "verbs" => @ariadne_verbs}]
      assert {:error, :invalid_styx_audience} = ServiceAuth.validate_grants(grants(%{"grants" => two, "audiences" => ["1", "1"]}))
      assert {:error, :invalid_styx_audience} = ServiceAuth.validate_grants(grants(%{"audiences" => ["abc"]}))
    end
  end

  describe "Adapter" do
    test "validates tracker states" do
      assert :ok = Adapter.validate_config(%{active_states: ["ready"], terminal_states: ["done"]})
      assert {:error, :invalid_sesh_states} = Adapter.validate_config(%{active_states: ["open"], terminal_states: ["done"]})
    end

    test "reads any ticket through the gateway and keeps only the states asked for", %{dir: dir} do
      put_identity(dir)
      owner = self()

      stub(fn conn ->
        case conn.request_path do
          "/oauth/v2/token" ->
            json(conn, 200, %{"access_token" => "tok"})

          "/rest/v1/service/grants" ->
            json(conn, 200, grants())

          "/rest/v1/capabilities/sesh.tickets/invoke" ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            send(owner, {:sentence, Jason.decode!(body)["sentence"]})
            json(conn, 200, ticket())
        end
      end)

      assert {:ok, [issue]} = Adapter.fetch_issues_by_ids(["30"])
      assert issue.identifier == "SESH-30"
      refute issue.dispatchable
      assert_received {:sentence, "tickets #30"}
      assert {:ok, [_]} = Adapter.fetch_issues_by_states(["ready"])
      assert {:ok, []} = Adapter.fetch_issues_by_states(["doing"])
    end

    test "maps refusals, transport faults and auth failure to errors", %{dir: dir} do
      assert {:error, :missing_styx_identity_config} = Adapter.fetch_issues_by_ids(["30"]) |> missing_identity()
      put_identity(dir)

      route = fn invoke ->
        stub(fn conn ->
          case conn.request_path do
            "/oauth/v2/token" -> json(conn, 200, %{"access_token" => "tok"})
            "/rest/v1/service/grants" -> json(conn, 200, grants())
            _ -> invoke.(conn)
          end
        end)
      end

      route.(fn conn -> json(conn, 403, %{}) end)
      assert {:error, {:sesh_http, 403}} = Adapter.fetch_issues_by_ids(["30"])
      assert {:error, {:sesh_http, 403}} = Adapter.fetch_issues_by_states(["ready"])

      route.(fn conn -> Req.Test.transport_error(conn, :closed) end)
      assert {:error, :sesh_transport} = Adapter.fetch_issues_by_ids(["30"])

      route.(fn conn -> json(conn, 200, %{"ok" => false}) end)
      assert {:error, :invalid_sesh_response} = Adapter.fetch_issues_by_ids(["30"])
    end

    test "rejects tickets that are not exactly the approved shape" do
      for bad <- [
            %{"id" => 0},
            %{"id" => "30"},
            %{"id" => 2_147_483_648},
            %{"session" => "   "},
            %{"session" => 5},
            %{"session" => String.duplicate("s", 101)},
            %{"title" => "   "},
            %{"title" => 5},
            %{"description" => nil},
            %{"status" => "unknown"},
            %{"ready_revision" => -1},
            %{"ready_revision" => "1"},
            %{"text_hash" => "sha256:xyz"},
            %{"text_hash" => 5},
            %{"comments" => "none"},
            %{"comments" => [%{"text" => 5}]},
            %{"comments" => [%{}]}
          ] do
        assert {:error, :invalid_sesh_ticket} = Adapter.normalize(ticket(bad)), inspect(bad)
      end

      assert {:error, :invalid_sesh_response} = Adapter.normalize(put_in(ticket(), ["result", "items"], []))
      assert {:error, :invalid_sesh_response} = Adapter.normalize(Map.put(ticket(), "capability", "sesh.notes"))
    end
  end

  describe "Execution" do
    defp auth_ok, do: fn -> {:ok, "tok"} end
    defp expiry(seconds), do: DateTime.utc_now() |> DateTime.add(seconds, :second) |> DateTime.to_iso8601()

    defp claim_result(overrides \\ %{}) do
      Map.merge(%{"id" => 30, "claim_id" => 7, "ready_revision" => 1, "text_hash" => @hash, "expires_at" => expiry(1800)}, overrides)
    end

    defp ok_post(capability, result), do: fn _url, _opts -> {:ok, %Req.Response{status: 200, body: %{"ok" => true, "capability" => capability, "result" => result}}} end

    test "claim sends the exact sentence with a stable idempotency key and returns the receipt" do
      owner = self()

      post = fn url, opts ->
        send(owner, {:post, url, opts})
        ok_post("sesh.claim", claim_result()).(url, opts)
      end

      assert {:ok, receipt} = Execution.claim(30, 1, @hash, nonce: @nonce, auth: auth_ok(), post: post)
      assert %{"service" => "symphony", "claim_id" => 7, "nonce" => @nonce} = receipt
      assert_received {:post, url, opts}
      assert url == "https://connect.montymi.com/rest/v1/capabilities/sesh.claim/invoke"
      assert opts[:json] == %{sentence: "claim ticket #30 revision 1 hash #{@hash} nonce #{@nonce}"}
      assert {"authorization", "Bearer tok"} in opts[:headers]
      {"idempotency-key", key} = List.keyfind(opts[:headers], "idempotency-key", 0)
      assert key =~ ~r/^[0-9a-f]{64}$/
      assert opts[:redirect] == false and opts[:retry] == false
    end

    test "default options still fail closed when no service identity is configured" do
      Enum.each(~w(STYX_SERVICE_USER_ID STYX_SERVICE_KEY_ID STYX_GATEWAY_PROJECT_ID), &System.delete_env/1)
      assert {:error, :sesh_auth_unavailable} = Execution.claim(30, 1, @hash)

      receipt = %{"service" => "symphony", "id" => 30, "claim_id" => 7, "ready_revision" => 1, "text_hash" => @hash, "nonce" => @nonce}
      assert {:error, :sesh_auth_unavailable} = Execution.submit(receipt, @pr)
    end

    test "claim generates a valid random nonce when none is supplied" do
      post = fn _url, opts ->
        assert opts[:json].sentence =~ ~r/nonce [0-9a-f]{32}$/
        ok_post("sesh.claim", claim_result()).(nil, nil)
      end

      assert {:ok, %{"nonce" => nonce}} = Execution.claim(30, 1, @hash, auth: auth_ok(), post: post)
      assert nonce =~ ~r/^[0-9a-f]{32}$/
    end

    test "claim and submit reject malformed bindings before any network call" do
      post = fn _, _ -> flunk("must not post") end

      bindings = [
        {0, @hash, @nonce},
        {2_147_483_648, @hash, @nonce},
        {1.0, @hash, @nonce},
        {1, "sha256:zz", @nonce},
        {1, @hash, "short"},
        {1, 5, @nonce}
      ]

      for {rev, hash, nonce} <- bindings do
        assert {:error, :invalid_claim_binding} = Execution.claim(30, rev, hash, nonce: nonce, auth: auth_ok(), post: post)
      end

      receipt = %{"service" => "symphony", "id" => 30, "claim_id" => 7, "ready_revision" => 1, "text_hash" => "bad", "nonce" => @nonce}
      assert {:error, :invalid_claim_binding} = Execution.submit(receipt, @pr, auth: auth_ok(), post: post)
    end

    test "claim reports refusals, uncertain transport and auth failure distinctly" do
      refuse = fn _, _ -> {:ok, %Req.Response{status: 409, body: %{}}} end
      assert {:error, {:sesh_refused, 409}} = Execution.claim(30, 1, @hash, nonce: @nonce, auth: auth_ok(), post: refuse)

      for post <- [
            fn _, _ -> {:error, :timeout} end,
            fn _, _ -> raise "network" end,
            fn _, _ -> {:ok, %Req.Response{status: 200, body: %{"ok" => true, "capability" => "sesh.submit", "result" => %{}}}} end,
            fn _, _ -> {:ok, %Req.Response{status: 200, body: "garbage"}} end
          ] do
        assert {:error, :sesh_transport_uncertain} = Execution.claim(30, 1, @hash, nonce: @nonce, auth: auth_ok(), post: post)
      end

      post = fn _, _ -> flunk("must not post") end
      assert {:error, :sesh_auth_unavailable} = Execution.claim(30, 1, @hash, nonce: @nonce, auth: fn -> {:error, :x} end, post: post)
      assert {:error, :sesh_auth_unavailable} = Execution.claim(30, 1, @hash, nonce: @nonce, auth: fn -> {:ok, ""} end, post: post)
    end

    test "claim receipt must match revision, hash, ticket and have usable lifetime" do
      assert {:ok, _} = Execution.claim_receipt(claim_result(), 30, 1, @hash, @nonce)
      other = "sha256:" <> String.duplicate("c", 64)

      for {result, rev, hash} <- [
            {claim_result(%{"id" => 31}), 1, @hash},
            {claim_result(%{"ready_revision" => 2}), 1, @hash},
            {claim_result(%{"text_hash" => other}), 1, @hash},
            {claim_result(%{"claim_id" => 0}), 1, @hash},
            {claim_result(%{"claim_id" => "7"}), 1, @hash},
            {claim_result(%{"expires_at" => 5}), 1, @hash},
            {claim_result(%{"expires_at" => "tomorrow"}), 1, @hash},
            {claim_result(%{"expires_at" => expiry(10)}), 1, @hash},
            {claim_result(%{"expires_at" => expiry(-60)}), 1, @hash},
            {%{}, 1, @hash},
            {nil, 1, @hash}
          ] do
        got = Execution.claim_receipt(result, 30, rev, hash, @nonce)
        assert {:error, :invalid_claim_receipt} = got, inspect(result)
      end
    end

    test "submit attaches only the exact PR to the exact claim" do
      receipt = %{"service" => "symphony", "id" => 30, "claim_id" => 7, "ready_revision" => 1, "text_hash" => @hash, "nonce" => @nonce, "expires_at" => expiry(900)}
      owner = self()

      post = fn url, opts ->
        send(owner, {:post, url, opts})
        ok_post("sesh.submit", %{"id" => 30, "claim_id" => 7, "ready_revision" => 1, "pr" => @pr}).(url, opts)
      end

      assert {:ok, true} = Execution.submit(receipt, @pr, auth: auth_ok(), post: post)
      assert_received {:post, url, opts}
      assert String.ends_with?(url, "/sesh.submit/invoke")
      assert opts[:json].sentence == "submit ticket #30 revision 1 hash #{@hash} nonce #{@nonce} pr #{@pr}"
    end

    test "submit refuses foreign PR urls and unconfirmed or mismatched receipts" do
      receipt = %{"service" => "symphony", "id" => 30, "claim_id" => 7, "ready_revision" => 1, "text_hash" => @hash, "nonce" => @nonce}
      post = fn _, _ -> flunk("must not post") end

      # Which repositories may run is the operator policy, enforced by the controller; this refuses what is not a PR.
      for pr <- ["https://github.example/other/repo/pull/1", "https://github.com/montymi/sesh/pull/0", "https://github.com/montymi/sesh/pull/1/files", nil] do
        assert {:error, :submission_unconfirmed} = Execution.submit(receipt, pr, auth: auth_ok(), post: post)
      end

      assert {:error, :submission_unconfirmed} = Execution.submit(%{receipt | "claim_id" => 0}, @pr, auth: auth_ok(), post: post)

      for result <- [
            %{"id" => 30, "claim_id" => 8, "ready_revision" => 1, "pr" => @pr},
            %{"id" => 30, "claim_id" => 7, "ready_revision" => 2, "pr" => @pr},
            %{"id" => 30, "claim_id" => 7, "ready_revision" => 1, "pr" => @pr <> "0"}
          ] do
        assert {:error, :submission_unconfirmed} = Execution.submit(receipt, @pr, auth: auth_ok(), post: ok_post("sesh.submit", result))
      end

      assert {:error, {:sesh_refused, 403}} = Execution.submit(receipt, @pr, auth: auth_ok(), post: fn _, _ -> {:ok, %Req.Response{status: 403, body: %{}}} end)
      assert {:error, :sesh_transport_uncertain} = Execution.submit(receipt, @pr, auth: auth_ok(), post: fn _, _ -> {:error, :closed} end)
    end
  end

  defp missing_identity(result) do
    Enum.each(~w(STYX_SERVICE_USER_ID STYX_SERVICE_KEY_ID STYX_GATEWAY_PROJECT_ID), &System.delete_env/1)
    _ = result
    Adapter.fetch_issues_by_ids(["30"])
  end
end
