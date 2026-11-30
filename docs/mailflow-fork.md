# MailFlow fork maintenance

## Verified base and source

The customization series starts at [upstream MailFlow v4.5.1](https://github.com/maathimself/mailflow/tree/v4.5.1), commit `3c6b67e836e7ee9da28cfd10f5a9907092c8041b`. On 2026-11-30 the upstream tag resolved to that commit, and both CT104 image labels reported the same GitHub source URL, revision and version. The images reported these digests.

| Image | Reported repository digest |
| --- | --- |
| Backend | `sha256:1376df954db75ccd127d6937c24c1bf7f4183fc4e141f75b66e22c9bd2dc1998` |
| Frontend | `sha256:bda596d18aabb510a3e88d82871e5b709914666c2ee5347e58e2169f2c9ba1c1` |

The active backend mounts came from the Zoho reply, combined mailboxes, scoped read, and read feedback stages. The active frontend mount came from the read feedback stage. The local patches, modules and icons matched the retained build source where they overlapped. Before sanitization, rebuilding that retained source produced the same frontend files byte for byte as the active mount. The exact intermediate backend snapshots inform the commit order. Intermediate frontend commits are functional reconstructions from the final source and rollout evidence.

This checkout uses the upstream Dockerfiles and Compose build configuration. The only application source differences from that final deployment are the Zoho mailbox configuration and the capability flag that keeps the address out of the web bundle.

## Build and verify locally

Use Node 22 as specified by `.nvmrc` and install both sets of dependencies from their lockfiles. The backend runs as JavaScript directly. Its lint and unit tests check the source.

```sh
nvm use
(cd frontend && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run lint && npm test -- --test-concurrency=2 && npm run build)
(cd backend && npm ci && npm run lint && npm run lint:plugins && npm test -- --maxWorkers=2 --testTimeout=15000)
```

Run these checks with production configuration absent. The customization tests mock PostgreSQL and IMAP. To run upstream's PostgreSQL suites, point `MAILFLOW_TEST_DATABASE_URL` at a disposable local database, as upstream does in CI. For a UI check, serve `frontend/dist` locally with fixtures or use a staging instance with synthetic accounts. Confirm Gmail search and pins, Zoho recipient selection, combined mailbox navigation, and scoped read cancellation, pending state and completion. Verify alias candidates with a synthetic mailbox and mocked provider calls.

## Private Zoho reply configuration

The feature is disabled when `ZOHO_REPLY_PRIMARY` is unset or invalid. Set it to the single permitted Zoho mailbox at **backend runtime**. The backend matches it against the signed-in user's account and uses its domain to filter alias candidates. The frontend receives an eligibility flag. The provider endpoints remain Zoho India, as in the deployed customization.

On a Docker host, use a private Compose file outside the checkout if alias activation is required. The base deployment still needs the standard upstream runtime settings from `.env.example`.

```yaml
services:
  backend:
    environment:
      ZOHO_REPLY_PRIMARY: ${ZOHO_REPLY_PRIMARY:?set the private mailbox address}
    volumes:
      - type: bind
        source: ${ZOHO_REPLY_CONNECTION_FILE:?set the private credential file path}
        target: /run/zoho-reply/connection.json
        read_only: true
        bind:
          create_host_path: false
```

The private file must be readable by the backend container and supply `client_id`, `client_secret`, `refresh_token` and, if Zoho does not report it on the account, `org_id`. Keep this file, the private Compose file and their environment values outside the checkout and build context. Use the base Compose file and explicit private file together when deploying from source. For a build alone, use `docker compose -f docker-compose.yml build` with upstream's required environment set for Compose interpolation.

## Publish the fork

The checkout has a fetch remote named `upstream`. Its push URL is disabled locally. Once the GitHub fork exists, verify the local GitHub login and the fork's parent, then add the fork as `origin`.

```sh
test "$(gh api user --jq .login)" = ayushrungta8 &&
  test "$(gh api repos/ayushrungta8/mailflow --jq .parent.full_name)" = maathimself/mailflow &&
  git remote add origin https://github.com/ayushrungta8/mailflow.git &&
  git config remote.pushDefault origin &&
  git push --set-upstream origin mailflow-custom
```

Run those commands only when ready to publish. Check `git remote -v` first. On a fresh clone of the fork, run `git remote add upstream https://github.com/maathimself/mailflow.git` and `git remote set-url --push upstream DISABLED`.

## Weekly upstream integration

1. Fetch both remotes and review upstream release notes for migrations and behavior changes.

   ```sh
   git fetch --prune --tags upstream
   git fetch --prune origin
   git tag --list 'v*' --sort=-version:refname
   ```

2. Choose a reviewed release tag. Check its commit against the upstream tag advertised by `git ls-remote --tags upstream`, then merge in a review branch created from the current fork branch. Check the candidate base is in upstream history. Resolve conflicts against the intent of each customization.

   ```sh
   release=vX.Y.Z  # replace with the reviewed release
   git merge-base --is-ancestor "$release^{commit}" upstream/main &&
     git switch -c "sync/$release" origin/mailflow-custom &&
     git merge --no-ff "$release^{commit}"
   ```

3. Run the build and tests above, review the custom diff against the selected release, and check for private data before pushing the review branch. Open a PR against the fork's `mailflow-custom` branch. Merge it with history preserved after review and passing checks. Keep production rollout a separate decision after staging verification.

For automation, start with a weekly job that fetches upstream and reports new release candidates. Once the manual sync works on the fork, extend the job to build and test a candidate branch and open a review PR. Give publishing credentials access only to the fork. Keep the job free of production credentials and leave merges and deployments manual.
