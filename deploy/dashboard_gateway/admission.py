"""Resolve Symphony's own admission; never borrow another app's identity."""
from authkit import AppConfig, discover, network


def resolve(public_url: str, network_key: str, state_secret: bytes) -> AppConfig:
    if len(state_secret) < 32:
        raise ValueError("state secret too short")
    found = network.signin("symphony", public_url, network_key)
    return AppConfig(
        app="symphony",
        provider=discover(found.issuer),
        client_id=found.client_id,
        client_secret="",
        token_auth="none",
        redirect_uri=f"{public_url}/api/auth/callback",
        project_id=found.project_id,
        org_id=found.org_id,
        state_secret=state_secret,
    )
