# Railway bootstrap

Domain: https://symphony.montymi.com. Railway routes port 8080 (PORT defaults to 8080). GET /healthz returns only a static bootstrap status. All other requests are 404. The public listener does not run the Symphony scheduler, expose its Phoenix dashboard or accept credentials. Docker build compiles and runs the focused Sesh adapter tests before publishing the image.

Configure Railway with root directory /, Dockerfile /Dockerfile, healthcheck /healthz, one replica. No secrets are needed at this stage. The temporary token-based adapter is not exercised by the health listener. Do not attach a human token.

Next: owner admits the symphony machine principal via Hades using a public key; private key remains a sealed service secret. Grant only sesh.tickets and required Ariadne reads, and share the Sesh session as viewer initially. Use the Charon service-principals contract and JWT-profile renewal; then verify live read access. Do not grant writes or launch workers before atomic revision-bound claim and isolation are validated. The public health endpoint is not a Styx capability surface; app-facing endpoints must be guarded and registered separately before use.

Build verification: Railway build runs the focused adapter tests; full upstream tests and authenticated live integration remain separate gates.

## Admission statement intake (private, optional)

Hades (a separate Railway service, no shared volume) delivers Charon-signed `symphony.admission/1` statements here over the Railway private network. Contract, HMAC form and test vector: `docs/contracts/admission-delivery.md`. It does not enable dispatch.

Variables on the Symphony service (set values in Railway; never commit them):

- `SYMPHONY_ADMISSION_INTAKE_SECRET`: 64 lowercase hex, generated for this purpose and shared only with Hades (`CHARON_ADMISSION_DELIVER_SECRET`). Unset: no intake listener. Do not set `SYMPHONY_ADMISSION_STATEMENT_DIR` together with it.
- `SYMPHONY_ADMISSION_KEYS` (or `_KEYS_FILE`) and `SYMPHONY_ADMISSION_OWNER_SUBJECT`: the pinned Hades admission public key (logged by Hades at start as `hades_admission_key`) and the owner's subject. Required.
- Optional `SYMPHONY_ADMISSION_INTAKE_PORT` (default 8084) and `SYMPHONY_ADMISSION_INTAKE_HOST` (default `::`).

Hades sets `CHARON_ADMISSION_DELIVER_URL=http://<symphony service name>.railway.internal:8084/internal/v1/admission-statements`. Add no public domain or TCP proxy for port 8084; the public domain stays on 8080 (`/healthz` only). Startup prints `SESH_ADMISSION_INTAKE disabled|enabled|refused <code>`.
