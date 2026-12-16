defmodule StyxBootstrap.Identity do
  @moduledoc false
  @root "/identity"
  @dir "/identity/styx"
  @key "/identity/styx/private.pem"

  def init! do
    # Refuse to generate a throwaway identity if the persistent mount is missing.
    mounted? = File.read!("/proc/self/mountinfo") |> String.split("\n")
      |> Enum.any?(fn line -> Enum.at(String.split(line, " "), 4) == @root end)
    unless mounted?, do: raise("identity volume missing")
    case File.lstat(@dir) do
      {:error, :enoent} -> File.mkdir!(@dir)
      {:ok, %File.Stat{type: :directory}} -> :ok
      _ -> raise("invalid identity directory")
    end
    File.chmod!(@dir, 0o700)
    case File.lstat(@key) do
      {:error, :enoent} -> generate!()
      {:ok, %File.Stat{type: :regular}} -> :ok
      _ -> raise("invalid identity key path")
    end
    %File.Stat{type: :regular, mode: mode} = File.lstat!(@key)
    unless Bitwise.band(mode, 0o777) == 0o600, do: raise("unsafe identity key permissions")
    # Only stdout of public-key derivation leaves the process; never emit stderr.
    {public, 0} = System.cmd("openssl", ["pkey", "-in", @key, "-pubout"], stderr_to_stdout: false)
    [{:SubjectPublicKeyInfo, der, :not_encrypted}] = :public_key.pem_decode(public)
    fingerprint = "sha256:" <> Base.encode16(:crypto.hash(:sha256, der), case: :lower)
    %{service_id: "symphony", public_key: public, fingerprint: fingerprint}
  end

  defp generate! do
    # Reserve a private file, then atomically publish it without replacing an existing key.
    tmp = @dir <> "/.key-" <> Base.url_encode64(:crypto.strong_rand_bytes(18), padding: false)
    {:ok, fd} = File.open(tmp, [:write, :exclusive, :binary])
    try do
      File.chmod!(tmp, 0o600)
      File.close(fd)
      {_, 0} = System.cmd("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", tmp], stderr_to_stdout: false)
      File.chmod!(tmp, 0o600)
      {:ok, sync_fd} = :file.open(String.to_charlist(tmp), [:read, :raw, :binary])
      :ok = :file.sync(sync_fd)
      :ok = :file.close(sync_fd)
      case File.ln(tmp, @key) do
        :ok -> :ok
        {:error, :eexist} -> :ok
        _ -> raise("cannot publish identity key")
      end
    after
      File.rm(tmp)
    end
  end
end
