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
                 retry: false, redirect: false, receive_timeout: 15_000, connect_options: [timeout: 5_000],
                 into: fn {:data, chunk}, {req, resp} ->
                   body = resp.body || ""
                   if byte_size(body) + byte_size(chunk) > 16_384 do
                     {:halt, {req, %{resp | body: :too_large}}}
                   else
                     {:cont, {req, %{resp | body: body <> chunk}}}
                   end
                 end) do
            {:ok, %Req.Response{status: 200, body: body}} when is_binary(body) ->
              case Jason.decode(body) do
                {:ok, %{"model" => @model, "choices" => [%{"message" => %{"role" => "assistant", "content" => content}}]}} when is_binary(content) and byte_size(content) > 0 -> IO.puts("MARATHON_SMOKE ok")
                _ -> IO.puts("MARATHON_SMOKE unexpected response")
              end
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
end
