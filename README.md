# WorkFort Armory

App registry and marketplace for containerized Scope and Pylon micro-frontend applications, and for Flow workflows (`https://apps.workfort.dev`).

A Cloudflare Worker (`src/worker/`) with a D1 database (`migrations/`), and a Vite web app (`web/`) served through Workers Static Assets.

## Development

[mise](https://mise.jdx.dev) installs the tools and runs every task. No Cloudflare account is needed: the Worker and D1 run locally in Miniflare.

```sh
mise run dev     # http://localhost:8787, with a migrated local D1
mise run check   # everything CI runs: lint, typecheck, test, build
```

For hot reload of the web app, run `mise exec -- vite web` next to `mise run dev`.

- **Security headers** are set on every Worker response in `src/worker/responses.ts`, and on static files in `web/public/_headers`. A test keeps the two the same. Wrap responses of auth, publisher and admin routes in `noStore`.
- **New Worker paths** also go in `run_worker_first` in `wrangler.toml`. Otherwise browsers get the web app instead.
- **Migrations** are append-only: add `migrations/000N_<name>.sql`, never edit one that has been released.
- **Dependencies** need a permissive license. `mise run lint:licenses` checks the whole tree.

## Web app

`web/src/` is a single-page app of Lit elements that render into the page itself, with `@voidable/ui` and `@voidable/theme`. `app.ts` picks the page for the path: `/`, `/apps/{id}`, `/workflows`, `/workflows/{id}`, `/submit`, `/submit/workflow`, `/submit-workflow`, `/my-submissions`, `/my-submissions/workflows`, `/my-submissions/workflows/{id}` and `/admin/...`.

- **Publishers' text** is only ever a Lit text binding. Never use `unsafeHTML`, `innerHTML` or a Markdown renderer for it, and show links through `outsideLink` and icons through `appIcon`.
- **Validation** in the browser is the server's own `validateManifest` and, for workflows, `workflow-bundle.ts`, so there are no second rules to keep in step.
- **Compose files** (`lib/compose.ts`) follow the conventions of Scope's App Store. Secrets are generated in the browser and never sent.
- **The review page** (`lib/diff.ts`) compares every field of two manifests, also ones a later contract adds.
- **Workflow previews** (`lib/workflow-preview.ts`) draw the screens from the bundle and its own examples. They are inert: no request, no script, no working link or button. `TestWorkflowPreviewNoEffects` checks it.
- **Tests** in `test/web/` run in happy-dom with a fake server.

## Public API

Needs no sign-in, can be read from any origin and returns published apps and workflows only. The bodies are the `workfort.armory.v1` types of [`@workfort/proto`](https://github.com/Work-Fort/Proto).

| Path | Returns |
|---|---|
| `GET /catalog.json` | The whole catalog, in the frozen v1 format that Scope reads |
| `GET /advisories.json` | Every known critical problem in any version that was ever published |
| `GET /api/v1/apps?q=&category=&page=&limit=` | Search, also by tag. `q` has at most 100 characters, `limit` is 1 to 50 (default 24) |
| `GET /api/v1/apps/{id}` | One app, never from a cache. Ask it right before an install: it says whether the app is still published and whether new installs are paused |
| `GET /api/v1/categories` | Categories with their number of apps |
| `GET /api/v1/workflows?q=&category=&page=&limit=` | Search workflows, with the same limits as apps |
| `GET /api/v1/workflows/{id}` | One workflow, in the same way |
| `GET /api/v1/workflow-categories` | Categories with their number of workflows |
| `GET /workflows/sha256/{bundle_digest}.json` | The exact bytes of a published workflow bundle |
| `GET /icons/{sha256}.{png,webp}` | The icon of a published app or workflow. Any other icon is a 404, except for its uploaders and admins |

- **Errors** are a `workfort.common.v1.Problem` (RFC 9457, `application/problem+json`). Build them with `errorResponse`, or `manifestProblem` for a refused manifest, in `src/worker/responses.ts`.
- **Caching:** responses other than those about one app or workflow are cached for 60 seconds and never purged, because a purge only reaches one Cloudflare location. Build cache keys only from checked and normalized values.
- **Catalog changes** must raise `catalog_meta.version` and set `updated_at` in the same D1 `batch()`. The `ETag` of `/catalog.json` comes from that version, so without it Scope keeps the old catalog.
- **`entry_digest`** (`src/worker/entry-digest.ts`) names the published manifest of a catalog entry: the SHA-256 of its RFC 8785 form, without `icon_url`, `verification`, `entry_digest` and `release_artifacts`, and without `tags` if there are none. It is no image digest. Clients compute it again, so its rule in `workfort/armory/v1/catalog.proto` must not change. `test/fixtures/armory_catalog_entry_v1.json` has golden entries for clients in any language.
- **App manifests** go through `validateManifest` in `src/worker/manifest.ts` before they are stored. It refuses unknown keys, so a new Proto field needs a check there first.

### Workflow bundles

A bundle is a `WorkflowBundle` from Proto as JSON. `src/worker/workflow-bundle.ts` checks it before it is stored, and refuses instead of repairing:

- **Bytes:** at most 512 KiB, and exactly the RFC 8785 form of its ProtoJSON with `snake_case` keys and without default values. Duplicate and unknown keys are refused before the Protobuf decoder sees them.
- **No bindings to one Fort**, no extensions that run code, no Go templates, no links except `https`, no secrets and no invisible characters, also in prompts and preview examples.
- **Expressions** (`expression.ts`) are CEL with a bounded size and only known names.
- **`bundle_digest`** is the SHA-256 of those bytes, and `entry_digest` names the entry of the catalog as it does for apps.
- **What people read before installing** (steps, actions, instructions to agents) is taken from the bundle itself, so a publisher can't describe it differently.

### Handing over a workflow

The Workflows app shares a workflow through the website (`src/worker/workflow-handoffs.ts`), because only the publisher's own browser has a session here:

1. The app sends the bundle and optional listing details to `POST /api/v1/workflow-handoffs`, a `CreateWorkflowHandoffRequest`. This works from any origin and refuses cookies and an `Authorization` header. Everything is checked before it is stored, and anything wrong is a 422.
2. The answer has `handoff_token` and `expires_at`, and never a `handoff_url`. The app opens `<the address of the Armory it trusts>/submit-workflow#handoff=<handoff_token>` itself.
3. The page takes the token out of the address at once. It trades it at `POST /api/v1/workflow-handoffs/claim`, or gives it to `POST /auth/login` if nobody is signed in. Either one uses the token up. The result is a draft of that account, at `/submit-workflow?draft=<id>`.
4. Nothing is submitted until the publisher chooses Send. That deletes the draft.

- **Limits:** a handoff ends after 15 minutes. One client (an IPv4 address or an IPv6 /64) can have 20 waiting, and all together 2000. A draft ends after 24 hours, and an account has at most 10.
- **Nothing in the browser:** the token is only in the memory of the page, and everything else in D1. D1 has only the token's SHA-256.
- **Without a handoff**, `/submit-workflow` takes the file, as `/submit/workflow` does. After a link that no longer works, the page says to start again from Workflows, and takes the file only if asked.

## Sign-in and publisher API

For the web app on the same origin only: no CORS and `Cache-Control: no-store`. The bodies are `workfort.armory.v1` types too, and errors are the same `Problem`.

| Path | Does |
|---|---|
| `GET /auth/login`, `GET /auth/callback` | Signs in with the configured OpenID Connect issuer, and then opens the path in `?return_to=`, if it is one of this site. No token of the issuer is ever stored |
| `POST /auth/login` | Starts a sign-in that takes along a handoff (in the body) or the caller's draft (`?draft=`), for another account. The address of the issuer is in `Location` |
| `POST /auth/logout` | Ends the session |
| `GET /api/v1/me` | Who is signed in, also when nobody is |
| `POST /api/v1/submissions` | Submits a new app or an update, as revision 1. At most 5 pending, and 10 in 24 hours |
| `GET /api/v1/submissions/mine?page=&limit=` | The caller's submissions, newest first |
| `GET /api/v1/submissions/{id}` | One of them |
| `PUT /api/v1/submissions/{id}` | Edits a pending one by adding a revision. At most 20 per submission |
| `POST /api/v1/submissions/{id}/withdraw` | Withdraws a pending one |
| `/api/v1/workflow-submissions`, with the same paths and limits | The same for workflows, with the bundle in the body. A rejected one can be withdrawn too, and only its publisher can read it here |
| `POST /api/v1/workflow-handoffs/claim` | Turns a handoff into a draft of the caller, whose path is in `Location` |
| `GET /api/v1/workflow-drafts/{id}` | One of the caller's drafts |
| `GET`, `POST /api/v1/watchlist`, `DELETE /api/v1/watchlist?entry_kind=&entry_id=` | The apps and workflows that the caller wants mail about. Only they can read it |
| `POST /api/v1/icons` | Stores a PNG or WebP of at most 128 KiB, sent as the raw body. At most 20 in 24 hours |

- **Accounts** (`src/worker/accounts.ts`) are identified by issuer and subject only. Never look one up by an address, a handle or a name: they can change hands. Sign-in (`src/worker/oidc.ts`) is the authorization code flow with PKCE, and works with any standard issuer.
- **Publishing** needs an address that the issuer calls verified, or it gets a 403 `email_unverified`. The address is stored only to send mail. It must never be in a response, a log or the audit log.
- **New routes** go in `src/worker/private-api.ts`. It refuses every change under `/api/` and `/auth/` whose `Origin` is missing or not Armory's own.
- **Who may do what** comes from `requireVerified`, `requirePublisher` or `currentUser` in `src/worker/session.ts`, which read admin rights and blocks from D1 on every request.
- **Limits and ownership** are checked inside the SQL statement that writes, so simultaneous requests can't get past them.
- **Icons** that no app, workflow or submission uses are deleted a day after their last upload, by the hourly cron trigger in `wrangler.toml`. It also deletes workflow bundles that nothing uses any more, and handoffs and drafts that have ended.

## Admin API

Under `/api/v1/admin/`, with the same rules as the publisher API. Every request checks that the caller is an admin: from `ADMIN_SUBJECTS`, or from the table `admins`. Changes without a submission to return answer 204.

| Path | Does |
|---|---|
| `GET submissions?status=&page=&limit=` | The review queue: `pending` (default), `approved` or `rejected` |
| `GET submissions/{id}` | One submission, with the published app and warnings |
| `POST submissions/{id}/approve`, `POST submissions/{id}/reject` | Decides about one exact revision. 409 if it is not the latest or no longer pending. An approval needs a current security scan, or it gets a 409 `security_scan_required`. If that scan failed, it also needs `security_waiver_reason`, or it gets a 409 `security_waiver_required`. With that reason, an admin can also approve what the automated review rejected, and an approval of what is already published only makes the exception |
| `POST apps/{id}/delist` | Takes an app out of the catalog and rejects its pending submissions. Its name stays with its owner |
| `POST apps/{id}/transfer-owner` | Gives an app to another publisher and rejects the old owner's pending submissions |
| `GET workflow-submissions`, `GET workflow-submissions/{id}`, `POST workflow-submissions/{id}/approve`, `.../reject` | The same for workflows |
| `POST workflows/{id}/delist`, `POST workflows/{id}/transfer-owner` | The same for a published workflow |
| `GET submissions/{id}/security-scan`, `GET workflow-submissions/{id}/security-scan` | The current security scan of the latest revision, or 404. It is also the `security_scan` of a submission and its review |
| `GET submissions/{id}/verifications?revision=&shell_channel=&page=&limit=` | The verification results of a submission |
| `GET verifications/regressions?shell_version=&page=&limit=` | Published apps that passed in a stable Scope and no longer do in a candidate. `not_compared` counts the platform builds without a matching stable result |
| `GET`, `POST admins`, `DELETE admins?issuer=&subject=` | Further admins. Any admin may add or remove admins, and those in `ADMIN_SUBJECTS` can't be removed |
| `GET`, `POST blocked-publishers`, `DELETE blocked-publishers?issuer=&subject=` | Who may not publish. An admin can't be blocked: remove them as admin first |
| `GET audit-log?page=&limit=` | Every admin action, newest first |

- **Every change** goes through `audited` in `src/worker/audit.ts`. It writes the audit entry and the change in one transaction, and neither without the other.
- **Warnings** (`src/worker/review.ts`) also tell what an update changes: `image_changed`, `env_changed`, `volumes_changed` and `icon_changed`. The others are `registry_owner_mismatch` and `previously_delisted`, and those about verifications, one for each platform: `verification_missing`, `verification_failed`, `verification_inconclusive` and `candidate_regression`. Those about security scans are `security_scan_failed`, `security_scan_inconclusive` and `security_installs_paused`.
- **A user in a request** is either `account` with `issuer` and `subject`, or both `github_user_id` and `github_login` of a user whose GitHub identity Armory already knows. The `DELETE` routes also take `/{github_user_id}` instead of the query.

## Security scans

`POST /api/v1/security-scans` takes the report of a security scan of an app or a workflow from the service that coordinated it. The bodies, the checks and their order are in `workfort/armory/v1/security_scan.proto` of [Proto](https://github.com/Work-Fort/Proto). The limits, the bound evidence and retries are those of the verification API.

- **Access** needs `Authorization: Bearer <token>` with one of `SECURITY_SCAN_INGEST_TOKENS`. No session counts, and neither does a token for verifications. The job that scans must never have the token.
- **Reports** (`src/worker/security-report.ts`) name a policy by its version. Armory works out the status itself from that policy, and refuses a report that claims another one or is about another entry or other content than the revision.
- **Records** in `security_scan_records` are append-only. The current one of a revision is the greatest by policy, scanner, database and scan time, never the last that arrived.
- **The catalog** has the current scan of the published revision as `security_scan`, which is not in `entry_digest`. Without one, the entry has not been scanned. A critical finding without an exception sets `installs_paused`, writes `pause_installs` to the audit log and shows the admins a warning. Nothing is removed.
- **Exceptions** are in `security_waivers`, which is append-only too. One counts for an exact `entry_digest` and the critical and high findings that it was made for. Its reason is public.
- **Publishing** always needs a current scan, also when an admin approves (`scanGate` in `src/worker/security-waivers.ts`): one that finished, is about the exact `entry_digest`, has bound evidence, is by the newest trusted policy and is at most 30 days old. An exception replaces none of that. It only counts for a scan that `failed`.

After each stored scan or verification, `src/worker/automated-review.ts` decides about the pending submission:

- **Publishes** it if the scan is `passed` or `advisories`, with all needed checks done and no critical or high finding. The scan must also have bound evidence, the newest trusted policy and an age of at most 30 days. An app also needs a `passed` verification in a stable Scope of exactly the scanned image, for each of its platforms. An entry that an admin delisted never comes back this way.
- **Rejects** it if there is a critical or high finding without an exception. The review note says what was found and what to do.
- **Leaves** everything else pending.

Its audit entries have `decision_source: "automated_review"`, the actor ID 0, and the IDs of the results.

## Advisories

`GET /advisories.json` is an `AdvisoryFeed` from `workfort/armory/v1/advisory.proto`. Clients compare it with what they have installed themselves, so it takes no parameters and Armory never learns what anybody has.

- **Content** (`src/worker/advisories.ts`): one advisory for each critical finding code of an app or workflow. It is worked out from the current scans of everything that was ever published, also of older versions and delisted entries.
- **An advisory never leaves the feed**, and its `advisory_version` only grows. It is `RESOLVED` once a later version has a finished scan without the problem, at least as new as the scan that found it. It is `WAIVED` if every affected version has an exception, and `WITHDRAWN` if no version is affected any more.
- **Updates** follow every stored scan or verification and every approval. The hourly cron trigger repairs what failed.
- **Mail** (`src/worker/advisory-mail.ts`) goes to the publisher and to those who watch the entry, if their address is verified. It is queued in the transaction that changes the advisory, once for each advisory, version and recipient, and all of that is checked again right before it is sent. Without a mail service it waits.

## Verification API

`POST /api/v1/verifications` takes the verification report of a submission's revision from the service that coordinated the run. The bodies, the checks and their order are in `workfort/armory/v1/verification.proto` of [Proto](https://github.com/Work-Fort/Proto).

- **Access** needs `Authorization: Bearer <token>` with one of `VERIFICATION_INGEST_TOKENS`. A session never counts, and no `Origin` is needed.
- **Reports** are checked in `src/worker/verification-report.ts`, which works out the outcome itself. The body may have 4 MiB, or it gets a 413 `too_large`. The decoded report may have 1 MiB, or it gets a 422 `invalid_request`.
- **Records** in `verification_records` are append-only. A record counts only for its own revision and approves nothing.
- **Bound evidence** (`src/worker/evidence-bindings.ts`) is optional. In `bound_evidence` the coordinator lists the stored objects that it checked itself: exactly those in the report in any order, or none. Anything else is a 422 `evidence_mismatch`. The list is stored with the record in `verification_evidence_bindings`, which is append-only too, and a retry with another list is a 409 `conflicting_retry`. So it can't be added later.
- **Trusted suites** are the ones in `src/worker/verifier-suites/`, copied unchanged from Scope's releases, and those in `VERIFICATION_TRUSTED_SUITES_JSON`.

Results are read with a session, never with an ingest token:

| Route | Answer |
|---|---|
| `GET /api/v1/submissions/{id}/verifications?revision=&shell_channel=&page=&limit=` | The results of a submission, latest first |
| `GET /api/v1/verifications/{id}` | One result with the exact bytes of its report, or 500 `report_corrupt` if they no longer have the recorded digest |
| `POST /api/v1/verifications/{id}/evidence/{evidence_id}/url` | A link to one piece of evidence that works for 5 minutes, or 409 `evidence_unavailable` if it isn't bound or its store can't be signed for |

- **Who may read**: admins, and the current owner. That is the app's owner for an approved submission, and the submitter for any other. Everybody else gets the same 404 as for an unknown ID. `Submission.verifications` follows the same rule in every response.
- **Evidence links** (`src/worker/evidence-signing.ts`) lead directly to the storage, such as R2, with an AWS Signature Version 4 in the query. Armory never passes the bytes on, and neither stores nor logs a link.
- **The catalog** has the latest stable result for each platform build of the published revision, as `verification` (`src/worker/verification-records.ts`). It has no text from the report. A result whose platform or versions don't have their exact form is left out, and an older one never takes its place.
- **The catalog's version** goes up in the transaction that stores a result, and only if the result changes what the catalog says.

## Release artifacts

`src/worker/release-artifacts.ts` binds a revision to the exact objects of its image in the public artifact storage (R2). The published binding is `release_artifacts` in the catalog, described in `ReleaseArtifactBinding` of `workfort/armory/v1/catalog.proto`. Clients get the objects directly from the storage, at `<artifact_base_url>/manifests/sha256/<hex>` and `<artifact_base_url>/blobs/sha256/<hex>`. Armory never passes the bytes on. In the bucket, the keys start with `v1/`.

`POST /api/v1/release-artifacts` registers the objects of a pending or published revision, after the caller stored and verified them:

```json
{
  "submission_id": "<ID>",
  "revision": 1,
  "artifact_base_url": "https://artifacts.example.org/v1",
  "source_index_digest": "sha256:<hex>",
  "platforms": [
    {
      "platform": "linux/amd64",
      "platform_manifest_digest": "sha256:<hex>",
      "manifest_media_type": "application/vnd.oci.image.manifest.v1+json",
      "manifest_size_bytes": 1024,
      "config_digest": "sha256:<hex>",
      "config_media_type": "application/vnd.oci.image.config.v1+json",
      "config_size_bytes": 2048,
      "total_size_bytes": 1051648,
      "layers": [
        { "digest": "sha256:<hex>", "media_type": "application/vnd.oci.image.layer.v1.tar+gzip", "size_bytes": 1048576 }
      ]
    }
  ]
}
```

- **Access** needs `Authorization: Bearer <token>` with one of `ARTIFACT_PUBLISH_TOKENS`, or an admin's session.
- **The image** must be the one that the revision pins. `source_index_digest` is the pinned digest. Without an index, leave it out: the pinned digest is then that of the only platform manifest. Anything else is a 422 `artifact_mismatch`.
- **Sizes** are numbers or decimal strings. `total_size_bytes` counts each digest once and is at most 1 GiB for each platform.
- **A binding never changes.** The same request again gets the same answer with a 200 instead of a 201, and other artifacts for the revision a 409 `conflicting_release`.
- **Delisting** deletes the manifests of all the app's releases from the bucket, except those that another published app has. Blobs stay. A manifest that a pending submission has is deleted only when that submission is closed. The hourly cron trigger does that, and tries again what failed.
- **Garbage collection**: the cron trigger also deletes the objects that only expired releases have. A release expires 30 days after it was superseded or delisted. The release of a submission that was rejected or withdrawn, or of a revision that a newer one replaced, counts as superseded from then on. An object that any other release has stays, such as a shared layer. Each run deletes at most 500 objects, and their rows in `release_artifact_objects`.

`scripts/mirror-release-artifacts.ts` stores an image and registers it. It needs disk space for the whole image, so run it in a short-lived job, never on a host that is always on:

```sh
node scripts/mirror-release-artifacts.ts \
  --image ghcr.io/example-org/slate:1.0.0@sha256:<hex> --platform linux/amd64 --platform linux/arm64 \
  --submission <ID> --revision 1 --artifact-base-url https://artifacts.example.org/v1
```

- **Input**: `--image` and every `--platform` as in the app's manifest. The environment has `ARTIFACT_PUBLISH_TOKEN` (one of `ARTIFACT_PUBLISH_TOKENS`), `R2_ENDPOINT` (only the origin), `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. For a private registry, it also has `REGISTRY_USERNAME` and `REGISTRY_PASSWORD`.
- **Checks**: every digest and size, the platform in every config, and the limit of 1 GiB for each platform. If anything is wrong, nothing is uploaded.
- **Uploads** skip objects that are already in the bucket. After a failure, run it again.

## Local sign-in

To sign in locally, create a confidential client at any OpenID Connect issuer with the callback URL `http://localhost:8787/auth/callback`, and put `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `ADMIN_SUBJECTS` in `.dev.vars` (ignored by Git). Use port 8787 for this, because the `Origin` check refuses changes sent through `vite web`.

## Deployment

Production is deployed from a controlled operator environment, not from GitHub Actions. It needs Wrangler's Cloudflare credentials and `CLOUDFLARE_D1_DATABASE_ID`, the ID of the production database, which replaces the placeholder in `wrangler.toml`. Don't commit that change.

```sh
sed -i "s/00000000-0000-0000-0000-000000000000/${CLOUDFLARE_D1_DATABASE_ID:?}/" wrangler.toml
mise run check   # also builds the web app that is deployed
mise exec -- wrangler d1 migrations apply DB --env production --remote
mise exec -- wrangler deploy --env production
```

Deploy right after the migrations. Migration `0012` ends all sessions, and until the new Worker is there, sign-in and everything that needs it fail. The public routes keep working.

The custom domain `apps.workfort.dev` is managed in `workfort-infrastructure` (`pulumi/cloudflare-main`), so `wrangler.toml` has no route for it.

Sign-in needs Worker secrets, set once with `wrangler secret put <name> --env production`. Without the first three it answers 503.

- `OIDC_ISSUER`: the exact `issuer` of the OpenID Connect issuer, an `https` address. Changing it signs everybody out, and accounts of the old one can no longer be used.
- `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`: a confidential client there, with the callback URL `https://apps.workfort.dev/auth/callback` and the scopes `openid profile email`.
- `ADMIN_SUBJECTS`: the subjects (`sub`) of the first admins at that issuer, separated by commas.
- `LEGACY_GITHUB_LINKS` (optional): `<GitHub user ID>=<subject>` for each publisher from before accounts, separated by commas. Add a pair only after you verified that both are the same person. At their next sign-in the account gets the apps, workflows, submissions and any block of that GitHub user, but never admin rights.

Mail about advisories needs `EMAIL_CONFIG_JSON`, set the same way. It is one of these objects:

```json
{ "kind": "http", "url": "https://<mail service>/<path>", "token": "<bearer token>", "from": "<sender>" }
```

```json
{ "kind": "ses", "region": "<region>", "access_key_id": "<access key ID>", "secret_access_key": "<secret access key>", "from": "<sender>" }
```

The first one gets a POST with `from`, `to`, `subject` and `text` as JSON, and an `Idempotency-Key`.

Verification has its own, set the same way:

- `VERIFICATION_INGEST_TOKENS`: the accepted bearer tokens, separated by commas. To rotate one, add the new token, switch the caller, then remove the old one. Without any, every request is refused.
- `VERIFICATION_EVIDENCE_STORES`: names of the stores that may hold evidence, separated by commas. Without it, every report with evidence is refused.
- `VERIFICATION_EVIDENCE_SIGNING_CONFIG_JSON` (optional): a JSON object with the stores that Armory can sign evidence links for. Use a key that can only read the bucket. A store that is missing here or in `VERIFICATION_EVIDENCE_STORES`, or whose entry is not valid, gives no links.

  ```json
  {
    "verification-evidence": {
      "endpoint": "https://<account ID>.r2.cloudflarestorage.com",
      "bucket": "<bucket>",
      "region": "auto",
      "access_key_id": "<access key ID>",
      "secret_access_key": "<secret access key>"
    }
  }
  ```

  `endpoint` is only the origin, without the bucket. `region` may be left out, and is then `auto`.
- `VERIFICATION_TRUSTED_SUITES_JSON` (optional): a JSON array of further `MicrofrontendVerificationSuite` objects. If it is not valid, new reports get a 503.

Security scans have their own too:

- `SECURITY_SCAN_INGEST_TOKENS`: the accepted bearer tokens, separated by commas. Use others than for verifications. Without any, every request is refused.
- `SECURITY_SCAN_POLICIES_JSON` (optional): a JSON object with further policies by their version, beside the built-in `1.0.0`. Each has `blocks`, the severities that fail a scan, and `needs`, the checks for each kind of target. If it is not valid, new reports get a 503.

Release artifacts have their own too, all optional:

- `ARTIFACT_PUBLISH_TOKENS` (secret): the bearer tokens that may register artifacts, separated by commas. Without any, only admins can.
- `ARTIFACTS_BUCKET`: the R2 bucket `armory-artifacts`, bound with `[[env.production.r2_buckets]]` in `wrangler.toml`. The bucket must exist before a deploy. It and its public domain are managed in `workfort-infrastructure` (`pulumi/cloudflare-main`). In production, `artifact_base_url` is `https://artifacts.apps.workfort.dev/v1`. Without the binding, no artifact is ever deleted.
- `ARTIFACT_PURGE_ZONE_ID` and `ARTIFACT_PURGE_API_TOKEN` (secret): the Cloudflare zone of the artifacts' domain, and a token that may only purge its cache. Without them, the edge cache can keep serving the manifests of a delisted app.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
