# Security Policy

Hoko Terminal holds users' exchange API keys and places orders with them. We
take reports about it seriously and would much rather hear about a problem
privately than read about it in a public issue.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a security
problem.**

Report it privately through GitHub's private vulnerability reporting:

1. Open the **Security** tab of this repository.
2. Click **Report a vulnerability**.
3. Describe the issue, the affected component and version (the upstream
   revision named in the latest export commit is the most precise version
   identifier), steps to reproduce, and the impact you believe it has.

The report is visible only to you and the maintainers. We will acknowledge it,
keep you informed while we investigate and fix it, and coordinate disclosure
with you. Please give us a reasonable amount of time to release a fix before
disclosing details publicly.

Please do **not** include real API keys, secrets or other people's data in a
report. If reproducing the issue requires credentials, use exchange
demo/testnet keys you created for the purpose.

## Scope

In scope — this repository's code, in particular:

- **Exchange API key storage**: the envelope encryption of stored keys and the
  master key ring (`packages/credential-crypto`), how decrypted keys are handled
  in the API server and engine, and anything that lets a plaintext key reach
  disk, logs, error reports, or the browser.
- **Authentication and authorization**: the API server's HTTP and WebSocket
  authentication (`apps/api`), the local authentication mode (`AUTH_MODE=local`
  and its loopback-only restriction), and any way for one user to read or act
  on another user's accounts, orders or keys.
- **The order path**: placing, amending and cancelling orders and conditional
  orders (take-profit / stop-loss, trailing, chase) in `apps/api`,
  `apps/engine` and `packages/exchange-adapters` — for example a way to make
  the system send an order the user did not ask for, to the wrong account, or
  with a different size, side or price.
- Fail-open behavior of the security checks that refuse to start the server
  with an unsafe configuration.

Out of scope:

- Vulnerabilities in the exchanges themselves, or in third-party services
  (Privy, PostHog, Telegram, push services). Report those to the vendor.
- Vulnerabilities in a dependency that do not affect how this repository uses
  it. Report them upstream; a short note to us is still welcome if you think we
  should update.
- Deployments operated by someone other than the maintainers, including
  forks and self-hosted instances, and configurations the documentation warns
  against (for example exposing an `AUTH_MODE=local` or development-fallback
  server to a network).
- Losses from trading decisions, market movements, or exchange outages and
  rate limits.
- Social engineering, physical attacks, and denial of service by volume.
- Reports produced only by automated scanners without a demonstrated impact.

## Supported versions

Only the latest export on the default branch is supported. Fixes are made
upstream and arrive here with the next export; older revisions do not receive
backports.
