# Explicitly enabled, one bounded synthetic request per process. No source or ticket data.
defmodule StyxBootstrap.MarathonSmoke do
  @url "https://api.subconscious.dev/v1"
  @model "subconscious/deepseek-v4.1-flash-marathon"
  def run do
    if System.get_env("SYMPHONY_MARATHON_SMOKE") == "1" do
      try do
        token = System.get_env("SUBCONSCIOUS_API_KEY")
        if is_binary(token) and byte_size(token) > 0 and System.get_env("SUBCONSCIOUS_BASE_URL") == @url and System.get_env("SUBCONSCIOUS_MODEL") == @model do
          case Req.post(@url <> "/chat/completions",
                 headers: [{"authorization", "Bearer " <> token}],
                 json: %{model: @model, messages: [%{role: "user", content: "Reply with OK."}], max_tokens: 32, stream: false},
                 retry: false, redirect: false, decode_body: false, receive_timeout: 15_000, connect_options: [timeout: 5_000],
                 into: fn {:data, chunk}, {req, resp} ->
                   body = if is_binary(resp.body), do: resp.body, else: ""
                   if resp.body == :too_large or byte_size(body) + byte_size(chunk) > 16_384 do
                     {:halt, {req, %{resp | body: :too_large}}}
                   else
                     {:cont, {req, %{resp | body: body <> chunk}}}
                   end
                 end) do
            {:ok, %Req.Response{status: 200, body: body}} when is_binary(body) ->
              report(Jason.decode(body))
            {:ok, %Req.Response{status: 200, body: body}} when is_map(body) ->
              report({:ok, body})
            {:ok, %Req.Response{status: 200}} -> IO.puts("MARATHON_SMOKE invalid body type")
            {:ok, %Req.Response{status: status}} -> IO.puts("MARATHON_SMOKE refused status=" <> Integer.to_string(status))
            _ -> IO.puts("MARATHON_SMOKE transport failed")
          end
        else
          IO.puts("MARATHON_SMOKE invalid configuration")
        end
      rescue
        _ -> IO.puts("MARATHON_SMOKE failed")
      end
    end
  end
  # Report schema facts only, never provider text, IDs, credentials or arbitrary fields.
  def report({:ok, %{"model" => @model, "choices" => [%{"message" => %{"role" => "assistant", "content" => content}}]}}) when is_binary(content) and byte_size(content) > 0 do
    IO.puts("MARATHON_SMOKE ok")
  end
  def report({:ok, body}) when is_map(body) do
    choice = case body["choices"] do
      [one] when is_map(one) -> one
      _ -> %{}
    end
    message = case choice["message"] do
      m when is_map(m) -> m
      _ -> %{}
    end
    IO.puts("MARATHON_SMOKE unexpected shape model_match=#{body["model"] == @model} single_choice=#{map_size(choice) > 0} assistant=#{message["role"] == "assistant"} text=#{is_binary(message["content"])} nonempty=#{is_binary(message["content"]) and byte_size(message["content"]) > 0} reasoning=#{is_binary(message["reasoning_content"])}")
  end
  def report(_), do: IO.puts("MARATHON_SMOKE invalid JSON")
end
