defmodule SymphonyElixir.Sesh.ServiceAuth do
  @moduledoc "Machine authentication through Styx; no human token fallback."
  @issuer "https://styx.montymi.com"
  @grants "https://connect.montymi.com/rest/v1/service/grants"
  @key "/identity/styx/private.pem"
  @envs ~w(STYX_SERVICE_USER_ID STYX_SERVICE_KEY_ID STYX_GATEWAY_PROJECT_ID)

  @spec token() :: {:ok, String.t()} | {:error, term()}
  def token do
    with {:ok, [user, kid, gateway]} <- config(),
         {:ok, key} <- read_key(),
         {:ok, first} <- issue(user, kid, key, [gateway]),
         {:ok, audiences} <- audiences(first),
         {:ok, token} <- issue(user, kid, key, Enum.uniq([gateway | audiences])) do
      {:ok, token}
    end
  end

  defp config do
    values = Enum.map(@envs, &System.get_env/1)
    if Enum.all?(values, &digits?/1), do: {:ok, values}, else: {:error, :missing_styx_identity_config}
  end

  defp digits?(v), do: is_binary(v) and Regex.match?(~r/^\d{1,32}$/, v)

  defp read_key do
    with {:ok, %File.Stat{type: :regular, mode: mode}} <- File.lstat(@key),
         true <- Bitwise.band(mode, 0o777) == 0o600,
         {:ok, pem} <- File.read(@key),
         [entry] <- :public_key.pem_decode(pem) do
      {:ok, :public_key.pem_entry_decode(entry)}
    else
      _ -> {:error, :invalid_styx_key}
    end
  rescue
    _ -> {:error, :invalid_styx_key}
  end

  @doc false
  @spec assertion(String.t(), String.t(), term(), integer()) :: String.t()
  def assertion(user, kid, key, now) do
    header = encode(%{alg: "RS256", typ: "JWT", kid: kid})
    claims = encode(%{iss: user, sub: user, aud: @issuer, iat: now, exp: now + 300})
    input = header <> "." <> claims
    sig = :public_key.sign(input, :sha256, key)
    input <> "." <> Base.url_encode64(sig, padding: false)
  end

  defp encode(value), do: value |> Jason.encode!() |> Base.url_encode64(padding: false)

  defp issue(user, kid, key, projects) do
    scope =
      Enum.join(
        ["openid" | Enum.map(projects, &"urn:zitadel:iam:org:project:id:#{&1}:aud")] ++
          ["urn:zitadel:iam:org:projects:roles"],
        " "
      )

    case Req.post(@issuer <> "/oauth/v2/token",
           form: [grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(user, kid, key, System.system_time(:second)), scope: scope],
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

  defp audiences(token) do
    case Req.get(@grants, headers: [{"authorization", "Bearer " <> token}], redirect: false, retry: false, receive_timeout: 10_000) do
      {:ok, %{status: 200, body: body}} -> validate_grants(body)
      {:ok, %{status: status}} -> {:error, {:styx_grants_http, status}}
      {:error, _} -> {:error, :styx_grants_transport}
    end
  end

  @doc false
  @spec validate_grants(term()) :: {:ok, [String.t()]} | {:error, atom()}
  def validate_grants(%{"service" => "symphony", "grants" => [%{"app_id" => "sesh", "verbs" => verbs}], "audiences" => [project]})
      when is_list(verbs) do
    # Hades replaces the entire service/app grant. Accept only the exact
    # bootstrap read set or the owner-approved claim/submit set, never wildcards.
    allowed = Enum.sort(verbs) in [["sesh.tickets@1"], ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"]]

    cond do
      not allowed -> {:error, :unexpected_styx_grants}
      not digits?(project) -> {:error, :invalid_styx_audience}
      true -> {:ok, [project]}
    end
  end

  def validate_grants(_), do: {:error, :unexpected_styx_grants}
end
