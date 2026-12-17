# Contributing to Hoko Terminal

Thanks for your interest in improving Hoko Terminal. Please read this whole
page before opening a pull request — in particular the
[Contribution License](#contribution-license) section, which you accept by
submitting a contribution.

Security issues do **not** go through public issues or pull requests; see
[SECURITY.md](SECURITY.md).

## How this repository is maintained

This public repository is **generated** from Hoko's upstream (private)
repository by an export script. Nobody edits it by hand, and each sync arrives
as a single commit that names the upstream revision it came from.

What that means for your pull request:

1. Open the pull request here as usual. Review happens here.
2. Once accepted, a maintainer applies your commits to the upstream repository
   (normally a `git cherry-pick`, so your authorship and `Signed-off-by` lines
   are kept).
3. Your change comes back to this repository with the next export.
4. The pull request here is then **closed, not merged**, with a comment saying
   it has been merged upstream and which export carries it.

A closed-not-merged pull request is therefore the normal outcome for an
accepted contribution, not a rejection.

## Development setup

Requirements: [Bun](https://bun.sh) (see `packageManager` in `package.json` for
the version), Docker (for PostgreSQL 18 and Redis 8), and Git.

```bash
bun install
docker compose up -d            # postgres:5432 + redis:6379
cp .env.example .env            # see README.md for what to fill in
bun run db:migrate
bun run dev:api                 # http://localhost:3001
bun run dev:web                 # http://localhost:5173
bun run dev:engine
```

You do not need Privy, PostHog, Telegram or Web Push credentials to develop;
see "Optional integrations" in [README.md](README.md).

Read [AGENTS.md](AGENTS.md) before your first change. It describes the
repository layout, the security boundaries that the lint configuration
enforces, and the conventions reviewers will hold you to.

## Before you open a pull request

All three must pass locally:

```bash
bun run typecheck && bun test && bun run lint
```

- `typecheck` covers every workspace, including the root `tests/` directory.
- `bun test` includes tests that need the PostgreSQL and Redis containers from
  `docker compose up -d`. Without them those tests are skipped with a warning,
  so a green run without the containers proves less than it looks like. Run
  `REQUIRE_TEST_INFRA=1 bun test` to make missing infrastructure a hard
  failure instead.
- `lint` is [Biome](https://biomejs.dev); `bun run lint:fix` applies the safe
  fixes. A pre-commit hook runs Biome on staged files after `bun install`.

Paste the results into the "Verification" section of the pull request.

Scripts that connect to real exchanges (smoke tests, end-to-end scripts) are
**not** part of `bun test` because they place real orders. Run them only
against exchange demo/testnet accounts, and only if you understand what the
header comment of each script says it will do.

## Commits and sign-off (DCO)

Every commit must carry a `Signed-off-by` line. Use `git commit -s`, which adds:

```
Signed-off-by: Your Name <you@example.com>
```

The sign-off certifies the [Developer Certificate of Origin](https://developercertificate.org/)
1.1 — in short, that you wrote the change or otherwise have the right to submit
it. A check on pull requests rejects commits without it. To fix an existing
branch: `git rebase --signoff <base>` and force-push.

Commit message style:

```
<type>(<scope>): <summary>
```

- `type`: `feat`, `fix`, `refactor`, `chore`, `docs`, `test`
- `scope`: the app or package touched, e.g. `api`, `engine`, `web`,
  `exchange-adapters`; several are comma-separated (`api,web`)

Keep a pull request to one change that can be reviewed and reverted on its own.
Branch names: `feat/…`, `fix/…`, `chore/…`, `docs/…`.

## What makes a contribution easy to accept

- **Comments explain why, not what.** If you hit a non-obvious exchange
  behavior or a race, leave the reason (and how you observed it) next to the
  code. Do not delete an existing comment until you understand it; many of them
  record incidents.
- **Check the exchange's official API documentation before writing exchange
  code.** Do not build request parameters from memory. Link the documentation
  section you relied on in the pull request.
- **Accepted is not filled.** An exchange's acknowledgement only proves it
  received the order; the final state must be read back.
- **Shared logic goes in `packages/`.** If the API server and the engine both
  need it, it must not be written twice.
- Database migrations are generated with `bun run db:generate`, never edited
  by hand.

## Contribution License

> This section is the inbound license for contributions. The project license
> (Elastic License 2.0, see [LICENSE](LICENSE)) governs what you may do with
> the software; it does not by itself give the licensor rights in your
> contribution, which is why this section exists.

In this section, "**Hoko**" means the licensor named in [LICENSE](LICENSE),
and "**Contribution**" means any code, documentation or other material that you
submit to this repository, for example as a pull request, a patch, or a
suggested change in a review.

1. **License grant.** You grant Hoko and its successors and assigns a
   perpetual, worldwide, non-exclusive, royalty-free, irrevocable license,
   with the right to sublicense through multiple tiers, to use, reproduce,
   modify, prepare derivative works of, distribute, publicly display, publicly
   perform and otherwise exploit your Contribution, in any form and under any
   license terms, including as part of a hosted or managed service offered to
   third parties.
2. **Patents.** You grant Hoko a perpetual, worldwide, non-exclusive,
   royalty-free, irrevocable patent license to make, have made, use, sell,
   offer for sale, import and otherwise transfer your Contribution and
   combinations of it with the software, under patent claims you can license
   that your Contribution necessarily infringes.
3. **Your representations.** You represent that:
   - you have the right to grant these licenses — the Contribution is your
     original work, or you have permission from its owner (including your
     employer, if your employer has rights in work you create) to submit it
     under these terms; and
   - to your knowledge, the Contribution does not include material whose
     license is incompatible with these terms. If any part of it is a third
     party's work, you identify that part and its license in the pull request.
4. **Acceptance.** You accept this section by submitting a Contribution. You
   confirm it explicitly by ticking the corresponding box in the pull request
   template and by signing off your commits (see above).
5. **No obligation.** Hoko is not required to use your Contribution. Except as
   stated in this section, the Contribution is provided as is, without
   warranties of any kind.
6. **You keep your copyright.** This section is a license, not an assignment.
   You remain free to use your own Contribution in any other way.

GitHub's [Terms of Service](https://docs.github.com/site-policy/github-terms/github-terms-of-service#6-contributions-under-repository-license)
(section D.6) also provide that contributions are made under the terms the
repository states for them; this section is those terms.
