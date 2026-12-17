## What and why

<!-- One paragraph: what this changes and why. Non-obvious reasons belong in
code comments, not only here. -->

## Related issue

Closes #

## Verification

<!-- Paste the actual results, not just ticks. -->

- [ ] `bun run typecheck && bun test && bun run lint` all pass locally
      (with the PostgreSQL / Redis containers running)
- [ ] Touches exchange code: the official API documentation sections I relied
      on are linked below, and I tested against an exchange demo/testnet
      account (which exchange, what was tested)
- [ ] Adds a database migration: generated with `bun run db:generate`, not
      hand-edited

## Contribution terms

- [ ] Every commit is signed off (`git commit -s`) under the
      [Developer Certificate of Origin](https://developercertificate.org/).
- [ ] I have read and agree to the **Contribution License** section of
      `CONTRIBUTING.md` in this repository, and I
      have the right to grant it for everything in this pull request.

<!-- Accepted pull requests are applied to the upstream repository and come
back with the next export; this pull request will then be closed with a note
saying where it landed. -->
