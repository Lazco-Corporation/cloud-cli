# Release

A release is a `v<version>` tag on a commit that `main` holds.
The tag starts `.github/workflows/release-npm.yml`, which publishes `@lazco/cli` to npm and creates the GitHub release with the five binaries.

## What the version covers

The version follows semver for the shell only: the global flags, the output and error shapes, the `CLI_` codes, and the config file format.
A new API operation changes no version, because the commands come from the spec at run time.
While the version is 0.x, `lazco mcp install` writes the package unpinned. From 1.0 on, it pins the major version.

## Cut a release

1. Merge everything for the release to `main`, and pull it.
2. Add a `## [<version>]` section to `CHANGELOG.md` on `main`. Its text becomes the release notes.
3. Run `bash scripts/release.sh <patch|minor|major>`, or an explicit version such as `0.2.0-rc.1`. Add `--dry-run` to run every check and print the commands instead.

`scripts/release.sh`:

- refuses a commit that `origin/main` does not hold, judged by ancestry, so a detached HEAD on a merged commit may release and an unpushed commit on `main` may not
- runs `bun run check`, `bun run type-check`, `bun run test:unit` and `bun run build`
- bumps the version with `npm version`, which commits and tags in one step
- checks that `CHANGELOG.md` has the section and that npm does not have the version yet, and undoes the local commit and tag when a check fails
- pushes the commit and the tag

Never edit the version in `package.json` by hand.

## The release workflow

| Job | Does |
|---|---|
| `guard` | `ci-actions/require-tag-on-main@v1`: refuses a tag whose commit `main` does not hold. A manual run with `dry-run` false is refused here |
| `check` | Runs the checks and the unit tests, and starts the built package on Node 22. It can read no secret |
| `build` | Checks that `CHANGELOG.md` has the notes, builds the npm package and the five binaries, and signs and notarizes the macOS ones with the keys of Infisical `lazco-cloud-cli` `prod` `/macos-signing`. It fails without those keys |
| `verify-macos` | On every macOS version GitHub has a runner for, on Apple silicon and Intel, takes the binary out of the archive, checks its signature, team, identifier and notarization with Apple's `codesign`, and proves the keychain, the refresh lock and an upgrade to another signed build |
| `verify-linux` | Checks `SHA256SUMS` and starts the linux-x64 binary |
| `publish` | Takes the files that the two jobs before it checked, reads `NPM_TOKEN` from Infisical `lazco-cloud-cli` `prod` `/ci`, publishes with `ci-actions/npm-publish@v1` with provenance, and creates the GitHub release with the archives and `SHA256SUMS`. A rerun of a tag that npm already has still creates the release, and replaces a draft that a cancelled run left. A published release is never changed |

A version with a `-` goes to the `next` dist-tag and is marked a prerelease. Every other version goes to `latest`.
Every job runs on `ubuntu-24.04`, except `verify-macos`.
No secret lives in GitHub: a job reads Infisical through OIDC, `build` with the identity of `vars.INFISICAL_CI_PROD_IDENTITY_ID` and `publish` with the one of `vars.INFISICAL_CI_IDENTITY_ID`.

After `check` the run stops at `build` until a reviewer of the environment `production` approves it, on the page of the run or with `gh`.
Approve only a run whose tag and commit you expect.

## Rehearse a release

```sh
gh workflow run release-npm.yml -R Lazco-Corporation/cloud-cli --ref main -f dry-run=true
```

The dry run does everything but the publish and the GitHub release.
It signs like a release does, so it waits for the same approval.
It runs `npm whoami` with the publish token, runs `npm-publish` with `dry-run`, and keeps the archives, `SHA256SUMS` and the npm tarball as the artifact `release-dry-run` for 7 days.

## The macOS signing keys

Only the `build` job of the release reaches these keys.
It runs in the GitHub environment `production`, which takes `main` and `v*` tags only and waits for one of its reviewers.
The Infisical identity `Cloud CLI GitHub Actions Prod` accepts that environment and nothing else, and reads this one path.
The identity `cloud-cli-ci`, which any branch can use, must never get this path.

Infisical `lazco-cloud-cli` `prod` `/macos-signing` holds two values:

| Key | Holds |
|---|---|
| `MACOS_SIGNING_PEM_BASE64` | base64 of one PEM file with the Developer ID Application certificate and its private key. CI has a certificate of its own, so it can be revoked without touching any other |
| `MACOS_NOTARY_KEY_BASE64` | base64 of the App Store Connect API key, as the JSON that `rcodesign encode-app-store-connect-api-key` writes |

The certificate in use ends on 2028-01-22.
A binary signed before that day keeps working, because its signature carries Apple's timestamp, but no release can be signed after it.
To renew it, the Account Holder of the Apple Developer team creates a new Developer ID Application certificate from a new private key, and both go into `MACOS_SIGNING_PEM_BASE64`.
The team stays the same, so no user is asked for a password again.

When the private key leaks, revoke the certificate in the Apple Developer account, renew it as above, and release a new version.
macOS then refuses the versions that the revoked certificate signed.

## Check a release

- `npm view @lazco/cli@<version>` shows provenance and the dist-tag.
- The GitHub release `v<version>` holds the five archives and `SHA256SUMS`.
- `npx -y @lazco/cli --version` prints the version.
- `curl -fsSL https://raw.githubusercontent.com/Lazco-Corporation/cloud-cli/main/scripts/install.sh | bash -s -- install` installs it on macOS and Linux.
- On macOS, `codesign -dvv "$(command -v lazco)"` names `TeamIdentifier=BMRNGRW6CG`.
- `lazco --describe` against the API lists the commands of its spec, and needs no sign-in.

The CLI reads the spec of the API it talks to, so the API must serve `GET /v1/spec` and `GET /v1/whoami` before the release that points users at it.
