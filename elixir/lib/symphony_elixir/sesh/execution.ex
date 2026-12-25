defmodule SymphonyElixir.Sesh.Execution do
  @moduledoc "Trusted controller-only, revision-bound Sesh claim and submission."
  alias SymphonyElixir.Sesh.{Policy, ServiceAuth}

  @max_id 2_147_483_647
  # A pull request address for SOME repository. Which repositories are permitted is the operator policy,
  # enforced by the controller before it asks for a submission; this only refuses what is not a PR.
  @pr ~r|^https://github\.com/[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9][A-Za-z0-9._-]{0,99}/pull/[1-9][0-9]{0,9}$|

  # The reasons a claim may be given back for: a fixed list (docs/contracts/claim-release.md), never free text.
  @release_reasons ~w(worker_config_invalid worker_envelope_invalid worker_import_failed worker_broker_refused
                      worker_broker_error worker_broker_unreachable worker_tool_refused worker_patch_budget
                      worker_agent_failed worker_result_too_large worker_failed validation_refused
                      proposal_invalid dispatch_failed)

  @max_report 3600
  @report ~r|\AF[1-9][0-9]? [A-Za-z0-9 ._@+/,:;=-]+\z|

  @doc "The reasons `release/3` accepts."
  @spec release_reasons() :: [String.t()]
  def release_reasons, do: @release_reasons

  @spec claim(integer(), integer(), String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def claim(ticket, revision, hash, opts \\ []) do
    nonce = Keyword.get_lazy(opts, :nonce, fn -> :crypto.strong_rand_bytes(16) |> Base.encode16(case: :lower) end)

    with {:ok, fields} <- fields(ticket, revision, hash, nonce),
         {:ok, result} <- invoke("claim", "claim " <> fields, opts) do
      claim_receipt(result, ticket, revision, hash, nonce)
    end
  end

  @spec submit(map(), String.t(), keyword()) :: {:ok, true} | {:error, term()}
  def submit(%{"service" => service, "id" => ticket, "claim_id" => claim_id, "ready_revision" => revision, "text_hash" => hash, "nonce" => nonce}, pr, opts \\ []) do
    with {:ok, %Policy{service_id: ^service}} <- Policy.fetch(),
         true <- is_integer(claim_id) and claim_id > 0,
         true <- is_binary(pr) and Regex.match?(@pr, pr),
         {:ok, fields} <- fields(ticket, revision, hash, nonce),
         {:ok, result} <- invoke("submit", "submit " <> fields <> " pr " <> pr, opts),
         %{"id" => ^ticket, "claim_id" => ^claim_id, "ready_revision" => ^revision, "pr" => ^pr} <- result do
      {:ok, true}
    else
      {:error, _} = error -> error
      _ -> {:error, :submission_unconfirmed}
    end
  end

  @doc """
  Give a claim back (docs/contracts/claim-release.md). Only when the operator policy lists `sesh.release@1`, only
  with a reason from the fixed list, and only reported as done when Sesh answers for exactly this claim.
  """
  @spec release(map(), String.t(), keyword()) :: {:ok, true} | {:error, term()}
  def release(%{"service" => service, "id" => ticket, "claim_id" => claim_id, "ready_revision" => revision, "text_hash" => hash, "nonce" => nonce}, reason, opts \\ []) do
    with {:ok, %Policy{service_id: ^service, grants: grants}} <- Policy.fetch(),
         :ok <- if("sesh.release@1" in grants, do: :ok, else: {:error, :release_not_granted}),
         true <- is_integer(claim_id) and claim_id > 0,
         true <- reason in @release_reasons,
         {:ok, fields} <- fields(ticket, revision, hash, nonce),
         {:ok, result} <- invoke("release", "release " <> fields <> " reason " <> reason, opts),
         %{"id" => ^ticket, "claim_id" => ^claim_id, "ready_revision" => ^revision, "released" => true} <- result do
      {:ok, true}
    else
      {:error, _} = error -> error
      _ -> {:error, :release_unconfirmed}
    end
  end

  @doc """
  Answer a report request (docs/contracts/report-runs.md). Only when the operator policy lists `sesh.report@1`, only rows of
  the report's own characters (Sesh reads them against its fixed words), and only reported as done when Sesh answers for
  exactly this claim. The same rows may be sent again, so each attempt has its own idempotency key: the gateway would
  otherwise replay the first refusal for ever.
  """
  @spec report(map(), String.t(), keyword()) :: {:ok, true} | {:error, term()}
  def report(%{"service" => service, "id" => ticket, "claim_id" => claim_id, "ready_revision" => revision, "text_hash" => hash, "nonce" => nonce}, rows, opts \\ []) do
    with {:ok, %Policy{service_id: ^service, grants: grants}} <- Policy.fetch(),
         :ok <- if("sesh.report@1" in grants, do: :ok, else: {:error, :report_not_granted}),
         true <- is_integer(claim_id) and claim_id > 0,
         true <- is_binary(rows) and byte_size(rows) <= @max_report and Regex.match?(@report, rows),
         {:ok, fields} <- fields(ticket, revision, hash, nonce),
         {:ok, result} <- invoke("report", "report " <> fields <> " \"" <> rows <> "\"", Keyword.put(opts, :attempt, :crypto.strong_rand_bytes(16))),
         %{"id" => ^ticket, "claim_id" => ^claim_id, "ready_revision" => ^revision, "reported" => true} <- result do
      {:ok, true}
    else
      {:error, _} = error -> error
      _ -> {:error, :report_unconfirmed}
    end
  end

  defp fields(ticket, revision, hash, nonce) do
    if is_integer(ticket) and ticket in 1..@max_id and is_integer(revision) and revision in 1..2_147_483_647 and
         is_binary(hash) and Regex.match?(~r/^sha256:[0-9a-f]{64}$/, hash) and
         is_binary(nonce) and Regex.match?(~r/^[0-9a-f]{32}$/, nonce) do
      {:ok, "ticket ##{ticket} revision #{revision} hash #{hash} nonce #{nonce}"}
    else
      {:error, :invalid_claim_binding}
    end
  end

  @doc false
  @spec claim_receipt(term(), integer(), integer(), String.t(), String.t()) :: {:ok, map()} | {:error, atom()}
  def claim_receipt(%{"id" => ticket, "claim_id" => id, "ready_revision" => revision, "text_hash" => hash, "expires_at" => expires}, ticket, revision, hash, nonce)
      when is_integer(id) and id > 0 and is_binary(expires) do
    with {:ok, %Policy{service_id: service}} <- Policy.fetch(),
         {:ok, at, _} <- DateTime.from_iso8601(expires),
         true <- DateTime.diff(at, DateTime.utc_now(), :second) >= 40 do
      {:ok, %{"service" => service, "id" => ticket, "claim_id" => id, "ready_revision" => revision, "text_hash" => hash, "nonce" => nonce, "expires_at" => expires}}
    else
      _ -> {:error, :invalid_claim_receipt}
    end
  end

  def claim_receipt(_, _, _, _, _), do: {:error, :invalid_claim_receipt}

  defp invoke(verb, sentence, opts) do
    auth = Keyword.get(opts, :auth, &ServiceAuth.token/0)
    post = Keyword.get(opts, :post, &Req.post/2)
    capability = "sesh." <> verb
    key = :crypto.hash(:sha256, [sentence, Keyword.get(opts, :attempt, "")]) |> Base.encode16(case: :lower)

    with {:ok, %Policy{connect_origin: origin}} <- Policy.fetch() do
      invoke(auth, post, origin <> "/rest/v1/capabilities/", capability, sentence, key)
    end
  end

  defp invoke(auth, post, root, capability, sentence, key) do
    case auth.() do
      {:ok, token} when is_binary(token) and byte_size(token) > 0 ->
        case post.(root <> capability <> "/invoke",
               json: %{sentence: sentence},
               headers: [{"authorization", "Bearer " <> token}, {"idempotency-key", key}],
               retry: false,
               redirect: false,
               receive_timeout: 10_000
             ) do
          {:ok, %{status: 200, body: %{"ok" => true, "capability" => ^capability, "result" => result}}}
          when is_map(result) ->
            {:ok, result}

          # A 200 that does not match the exact receipt may still mean the write
          # happened: never report it as a clean refusal.
          {:ok, %{status: 200}} ->
            {:error, :sesh_transport_uncertain}

          {:ok, %{status: status, body: body}} ->
            {:error, failure(status, body)}

          _ ->
            {:error, :sesh_transport_uncertain}
        end

      _ ->
        {:error, :sesh_auth_unavailable}
    end
  rescue
    _ -> {:error, :sesh_transport_uncertain}
  end

  defp failure(status, body) do
    if refusal?(status, body), do: {:sesh_refused, status}, else: :sesh_transport_uncertain
  end

  # Only an answer that says no. A gateway error, a timeout, "too many" or "the first call with
  # this key is still running" all leave open whether Sesh wrote, and must never be taken as proof
  # that it did not.
  defp refusal?(status, _body) when status in [408, 425, 429] or status not in 400..499, do: false
  defp refusal?(409, body), do: not String.contains?(inspect(body), "idempotency_in_progress")
  defp refusal?(_status, _body), do: true
end
