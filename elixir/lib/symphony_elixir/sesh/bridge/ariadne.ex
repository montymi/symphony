defmodule SymphonyElixir.Sesh.Bridge.Ariadne do
  @moduledoc """
  Pinned reads from the private controller. The public broker owns each run's
  grants. Only this bridge constructs sentences and holds the service token.
  """
  alias SymphonyElixir.Sesh.{Policy, ServiceAuth}

  # Scope prediction by the controller remains independent of the worker's grant.
  @rows %{"query" => "matches", "connections" => "connections", "neighbors" => "edges", "decisions" => "decisions", "scope" => "files"}
  @fields %{
    "coverage" => ~w(repos summary),
    "crypto" => ~w(algorithms formats protocols issuers transport boundaries unknowns counts),
    "impact" => ~w(affected affected_total nearby files tests tests_total documents stopped_early potential),
    "outline" => ~w(files files_total folders provides),
    "overlap" => ~w(shared touching requirements),
    "radar" => ~w(findings),
    "scope" => ~w(files files_total prediction),
    "xray" => ~w(routes)
  }
  @sha ~r/\A[0-9a-f]{40}\z/
  @limit 16_000

  @spec read(map(), keyword()) :: {:ok, map()} | :error
  def read(%{"verb" => verb, "name" => name, "repo" => repo, "commit" => commit} = body, opts)
      when is_binary(verb) and is_binary(name) and is_binary(repo) and is_binary(commit) do
    with true <- Regex.match?(~r/\A[a-z][a-z0-9-]{0,40}\z/, repo) and repo != "system",
         true <- Regex.match?(@sha, commit),
         {:ok, policy} <- Policy.fetch(),
         capability = "ariadne." <> verb,
         true <- (capability <> "@1") in policy.context_grants,
         {:ok, sentence, fields} <- build(body, policy),
         {:ok, token} <- Keyword.get(opts, :context_token, &ServiceAuth.token/0).(),
         url = policy.connect_origin <> "/rest/v1/capabilities/" <> capability <> "/invoke",
         post = Keyword.get(opts, :context_post, &Req.post/2),
         {:ok, %{status: 200, body: reply}} <- post.(url, request(sentence, token)),
         %{"ok" => true, "capability" => ^capability, "result" => result} <- reply,
         %{"as_of" => %{^repo => ^commit} = pins} <- result,
         true <- map_size(pins) == 1,
         {:ok, rows} <- project(result, fields, repo, commit),
         true <- scoped?(rows, repo) do
      data = Jason.encode!(rows)
      clipped = byte_size(data) > @limit
      text = if clipped, do: String.replace_invalid(binary_part(data, 0, @limit), ""), else: data
      {:ok, %{"as_of" => commit, "repo" => repo, "data" => text, "clipped" => clipped}}
    else
      _ -> :error
    end
  rescue
    _ -> :error
  end

  def read(_, _), do: :error

  defp build(%{"verb" => verb, "name" => name, "repo" => repo, "commit" => commit} = body, _) when map_size(body) == 4 do
    with {:ok, key} <- Map.fetch(@rows, verb),
         true <- Regex.match?(~r|\A[A-Za-z0-9_./-]{1,440}\z|, name),
         true <- verb == "scope" or byte_size(name) <= 120 do
      {:ok, "#{verb} #{repo}:#{name}@#{commit}", key}
    end
  end

  defp build(%{"worker" => true, "verb" => verb, "name" => name, "repo" => repo, "commit" => commit} = body, policy) when map_size(body) == 5 do
    with {:ok, fields} <- Map.fetch(@fields, verb),
         true <- "ariadne.#{verb}@1" in policy.worker_context_grants,
         true <- byte_size(name) <= 400 and valid_name?(verb, name) do
      target = if name == "", do: repo, else: repo <> ":" <> name
      {:ok, "#{verb} #{target}@#{commit}!", fields}
    end
  end

  defp build(_, _), do: :error

  defp valid_name?(verb, name) when verb in ~w(coverage radar xray), do: name == ""
  defp valid_name?("scope", name), do: operand?(name, 400)

  defp valid_name?("overlap", name) do
    parts = String.split(name, "~")
    length(parts) in 2..4 and Enum.uniq(parts) == parts and Enum.all?(parts, &operand?(&1, 120))
  end

  defp valid_name?(_, name), do: name == "" or operand?(name, 120)

  defp operand?(name, max) do
    parts = String.split(name, "/")
    byte_size(name) <= max and String.downcase(name) != "system" and length(parts) <= 20 and Enum.all?(parts, &segment?/1)
  end

  defp segment?(part) do
    Regex.match?(~r/\A[A-Za-z0-9_][A-Za-z0-9_.-]*\z/, part) and not String.ends_with?(String.downcase(part), [".", ".pem", ".key"])
  end

  defp project(result, key, _, _) when is_binary(key) do
    with {:ok, rows} when is_list(rows) <- Map.fetch(result, key), do: {:ok, rows}
  end

  # The joined graph can have more repositories than appear in as_of. Require
  # Ariadne's single-repository snapshot as well as the exact revision above.
  defp project(result, [primary | _] = fields, repo, commit) do
    snapshot = :crypto.hash(:sha256, repo <> "@" <> commit) |> Base.encode16(case: :lower) |> binary_part(0, 12)

    if result["snapshot"] == snapshot and is_list(result[primary]) do
      {:ok, Map.take(result, fields ++ ["limits"])}
    else
      :error
    end
  end

  defp request(sentence, token) do
    [
      json: %{sentence: sentence},
      headers: [{"authorization", "Bearer " <> token}],
      redirect: false,
      retry: false,
      receive_timeout: 9_000
    ]
  end

  defp scoped?(rows, repo) when is_list(rows), do: Enum.all?(rows, &scoped?(&1, repo))

  defp scoped?(row, repo) when is_map(row) do
    Map.get(row, "repo", repo) == repo and Enum.all?(Map.keys(Map.get(row, "by_repo", %{})), &(&1 == repo)) and scoped?(Map.values(row), repo)
  end

  defp scoped?(_, _), do: true
end
