defmodule SymphonyElixir.TestSeshPolicy do
  @moduledoc false
  # The operator policy as the Sesh bridge tests see it. Installed once for the whole suite (test_helper.exs);
  # tests that need it unset reset it and restore it, and run synchronously.
  alias SymphonyElixir.Sesh.Policy

  def document do
    %{
      "version" => 1,
      "service" => %{
        "id" => "symphony",
        "issuer" => "charon",
        "styx_subject" => "404153149151043513",
        "grants" => ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"],
        "read_only_grants" => ["sesh.tickets@1"],
        "context_grants" => ["ariadne.connections@1", "ariadne.decisions@1", "ariadne.neighbors@1", "ariadne.query@1", "ariadne.repos@1"]
      },
      "connect" => %{"origin" => "https://connect.montymi.com", "issuer" => "https://styx.montymi.com"}
    }
  end

  def text, do: Jason.encode!(document())

  def policy do
    {:ok, policy} = Policy.from_text(text())
    policy
  end

  def install, do: Policy.configure(policy())
end
