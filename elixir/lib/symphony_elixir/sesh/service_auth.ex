defmodule SymphonyElixir.Sesh.ServiceAuth do
  @moduledoc "Machine authentication through Styx; no human token fallback."
  alias SymphonyElixir.Sesh.Policy

  @key "/identity/styx/private.pem"
  @envs ~w(STYX_SERVICE_USER_ID STYX_SERVICE_KEY_ID STYX_GATEWAY_PROJECT_ID)

  @spec token() :: {:ok, String.t()} | {:error, term()}
  def token do
    with {:ok, policy} <- Policy.fetch(),
         {:ok, [user, kid, gateway]} <- config(),
         # The machine identity in the environment must be the one the policy names: they cannot drift.
         true <- user == policy.styx_subject or {:error, :styx_identity_mismatch},
         {:ok, key} <- read_key(),
         {:ok, first} <- issue(policy, user, kid, key, [gateway]),
         {:ok, audiences} <- audiences(policy, first) do
      issue(policy, user, kid, key, Enum.uniq([gateway | audiences]))
    end
  end

  defp config do
    values = Enum.map(@envs, &System.get_env/1)
    if Enum.all?(values, &digits?/1), do: {:ok, values}, else: {:error, :missing_styx_identity_config}
  end

  defp digits?(v), do: is_binary(v) and Regex.match?(~r/^\d{1,32}$/, v)

  # Operator-controlled application config only; never read from the environment.
  defp key_path, do: Application.get_env(:symphony_elixir, :styx_key_path, @key)

  defp read_key do
    path = key_path()

    with {:ok, %File.Stat{type: :regular, mode: mode}} <- File.lstat(path),
         true <- Bitwise.band(mode, 0o777) == 0o600,
         {:ok, pem} <- File.read(path),
         [entry] <- :public_key.pem_decode(pem) do
      {:ok, :public_key.pem_entry_decode(entry)}
    else
      _ -> {:error, :invalid_styx_key}
    end
  rescue
    _ -> {:error, :invalid_styx_key}
  end

  @doc false
  @spec assertion(String.t(), String.t(), term(), integer(), String.t()) :: String.t()
  def assertion(user, kid, key, now, issuer) do
    header = encode(%{alg: "RS256", typ: "JWT", kid: kid})
    claims = encode(%{iss: user, sub: user, aud: issuer, iat: now, exp: now + 300})
    input = header <> "." <> claims
    sig = :public_key.sign(input, :sha256, key)
    input <> "." <> Base.url_encode64(sig, padding: false)
  end

  defp encode(value), do: value |> Jason.encode!() |> Base.url_encode64(padding: false)

  defp issue(%Policy{issuer: issuer}, user, kid, key, projects) do
    scope =
      Enum.join(
        ["openid" | Enum.map(projects, &"urn:zitadel:iam:org:project:id:#{&1}:aud")] ++
          ["urn:zitadel:iam:org:projects:roles"],
        " "
      )

    jwt = assertion(user, kid, key, System.system_time(:second), issuer)

    case Req.post(issuer <> "/oauth/v2/token",
           form: [grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt, scope: scope],
           redirect: false,
           retry: false,
           receive_timeout: 10_000
         ) do
      {:ok, %{status: 200, body: %{"access_token" => token}}} when is_binary(token) and byte_size(token) > 0 -> {:ok, token}
      {:ok, %{status: status}} -> {:error, {:styx_token_http, status}}
      {:error, _} -> {:error, :styx_token_transport}
    end
  rescue
    _ -> {:error, :styx_token_failed}
  end

  defp audiences(%Policy{connect_origin: origin}, token) do
    case Req.get(origin <> "/rest/v1/service/grants", headers: [{"authorization", "Bearer " <> token}], redirect: false, retry: false, receive_timeout: 10_000) do
      {:ok, %{status: 200, body: body}} -> validate_grants(body)
      {:ok, %{status: status}} -> {:error, {:styx_grants_http, status}}
      {:error, _} -> {:error, :styx_grants_transport}
    end
  end

  @doc false
  @spec validate_grants(term()) :: {:ok, [String.t()]} | {:error, atom()}
  def validate_grants(%{"service" => service, "grants" => grants, "audiences" => projects})
      when is_list(grants) and is_list(projects) do
    # Accept only what the operator policy allows: the execution grant (or its read-only subset) for the
    # tracker app, optionally paired with the policy's read-only context grant for one other app. No
    # wildcard, no other app.
    case Policy.fetch() do
      {:ok, %Policy{service_id: ^service} = policy} -> validate(policy, grants, projects)
      _ -> {:error, :unexpected_styx_grants}
    end
  end

  def validate_grants(_), do: {:error, :unexpected_styx_grants}

  defp validate(policy, grants, projects) do
    apps = Enum.map(grants, &grant_app/1)

    cond do
      Enum.sort(apps) not in allowed_apps(policy) ->
        {:error, :unexpected_styx_grants}

      not Enum.all?(grants, &allowed_grant?(policy, &1)) ->
        {:error, :unexpected_styx_grants}

      length(projects) != length(apps) ->
        {:error, :unexpected_styx_grants}

      length(Enum.uniq(projects)) != length(projects) or not Enum.all?(projects, &digits?/1) ->
        {:error, :invalid_styx_audience}

      true ->
        {:ok, projects}
    end
  end

  # The tracker app alone, or the tracker app with the policy's context app.
  defp allowed_apps(%Policy{app: app, context_grants: []}), do: [[app]]

  defp allowed_apps(%Policy{app: app, context_grants: [first | _]}),
    do: [[app], Enum.sort([app, Policy.grant_app(first)])]

  defp grant_app(%{"app_id" => app}) when is_binary(app), do: app
  defp grant_app(_), do: ""

  defp allowed_grant?(%Policy{app: app} = policy, %{"app_id" => app, "verbs" => verbs}) when is_list(verbs) do
    Enum.sort(verbs) in Enum.reject([Enum.sort(policy.grants), Enum.sort(policy.read_only_grants)], &(&1 == []))
  end

  defp allowed_grant?(%Policy{context_grants: [first | _] = context}, %{"app_id" => app, "verbs" => verbs}) when is_list(verbs) do
    app == Policy.grant_app(first) and Enum.sort(verbs) == Enum.sort(context)
  end

  defp allowed_grant?(_policy, _grant), do: false
end
