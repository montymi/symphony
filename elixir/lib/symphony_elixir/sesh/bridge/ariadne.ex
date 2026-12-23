defmodule SymphonyElixir.Sesh.Bridge.Ariadne do
  @moduledoc """
  Read-only graph calls from the private controller. The worker never gets a
  service credential or a free-form language endpoint. Only rows belonging
  to the requested graph are returned, without the gateway envelope.
  """
  alias SymphonyElixir.Sesh.{Policy, ServiceAuth}

  # `scope` is the controller's own read (a requirement's words, joined by "-"); the worker has no tool for it.
  @rows %{"query" => "matches", "connections" => "connections", "neighbors" => "edges", "decisions" => "decisions", "scope" => "files"}
  @sha ~r/\A[0-9a-f]{40}\z/
  @limit 16_000

  @spec read(map(), keyword()) :: {:ok, map()} | :error
  def read(%{"verb" => verb, "name" => name, "repo" => repo, "commit" => commit} = body, opts)
      when map_size(body) == 4 and is_binary(name) and is_binary(repo) and is_binary(commit) do
    with {:ok, key} <- Map.fetch(@rows, verb),
         true <- Regex.match?(~r/\A[a-z][a-z0-9-]{0,40}\z/, repo),
         true <- Regex.match?(@sha, commit),
         true <- Regex.match?(~r|\A[A-Za-z0-9_./-]{1,440}\z|, name),
         true <- verb == "scope" or byte_size(name) <= 120,
         {:ok, policy} <- Policy.fetch(),
         capability = "ariadne." <> verb,
         true <- (capability <> "@1") in policy.context_grants,
         {:ok, token} <- Keyword.get(opts, :context_token, &ServiceAuth.token/0).(),
         sentence = "#{verb} #{repo}:#{name}@#{commit}",
         url = policy.connect_origin <> "/rest/v1/capabilities/" <> capability <> "/invoke",
         post = Keyword.get(opts, :context_post, &Req.post/2),
         {:ok, %{status: 200, body: reply}} <- post.(url, request(sentence, token)),
         %{"ok" => true, "capability" => ^capability, "result" => result} <- reply,
         %{"as_of" => %{^repo => sha} = pins, ^key => rows} <- result,
         true <- map_size(pins) == 1 and is_binary(sha) and is_list(rows),
         true <- Regex.match?(@sha, sha),
         true <- scoped?(rows, repo) do
      data = Jason.encode!(rows)
      clipped = byte_size(data) > @limit
      text = if clipped, do: String.replace_invalid(binary_part(data, 0, @limit), ""), else: data
      {:ok, %{"as_of" => sha, "repo" => repo, "data" => text, "clipped" => clipped}}
    else
      _ -> :error
    end
  rescue
    _ -> :error
  end

  def read(_, _), do: :error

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
  defp scoped?(row, repo) when is_map(row), do: Map.get(row, "repo", repo) == repo and scoped?(Map.values(row), repo)
  defp scoped?(_, _), do: true
end
