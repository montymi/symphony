# Railway bootstrap

Domain: https://symphony.montymi.com. Railway routes port 8080 (PORT defaults to 8080). GET /healthz returns only a static bootstrap status. All other requests are 404. The public listener does not run the Symphony scheduler, expose its Phoenix dashboard or accept credentials. Docker build compiles and runs the focused Sesh adapter tests before publishing the image.

Configure Railway with root directory /, Dockerfile /Dockerfile, healthcheck /healthz, one replica. No secrets are needed at this stage. The temporary token-based adapter is not exercised by the health listener. Do not attach a human token.

Next: owner admits the symphony machine principal via Hades using a public key; private key remains a sealed service secret. Grant only sesh.tickets and required Ariadne reads, and share the Sesh session as viewer initially. Use the Charon service-principals contract and JWT-profile renewal; then verify live read access. Do not grant writes or launch workers before atomic revision-bound claim and isolation are validated. The public health endpoint is not a Styx capability surface; app-facing endpoints must be guarded and registered separately before use.

Build verification: Railway build runs the focused adapter tests; full upstream tests and authenticated live integration remain separate gates.
