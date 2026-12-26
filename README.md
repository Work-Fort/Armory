# WorkFort Armory

App registry and marketplace for containerized Scope and Pylon micro-frontend applications (`https://apps.workfort.dev`).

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

## Public API

Needs no sign-in, can be read from any origin and returns published apps only. The bodies are the `workfort.armory.v1` types of [`@workfort/proto`](https://github.com/Work-Fort/Proto).

| Path | Returns |
|---|---|
| `GET /catalog.json` | The whole catalog, in the frozen v1 format that Scope reads |
| `GET /api/v1/apps?q=&category=&page=&limit=` | Search. `q` has at most 100 characters, `limit` is 1 to 50 (default 24) |
| `GET /api/v1/apps/{id}` | One app |
| `GET /api/v1/categories` | Categories with their number of apps |
| `GET /icons/{sha256}.{png,webp}` | The icon of a published app. Any other icon is a 404 |

- **Errors** are a `workfort.common.v1.Problem` (RFC 9457, `application/problem+json`). Build them with `errorResponse`, or `manifestProblem` for a refused manifest, in `src/worker/responses.ts`.
- **Caching:** responses are cached for 60 seconds and never purged, because a purge only reaches one Cloudflare location. Build cache keys only from checked and normalized values.
- **Catalog changes** must raise `catalog_meta.version` and set `updated_at` in the same D1 `batch()`. The `ETag` of `/catalog.json` comes from that version, so without it Scope keeps the old catalog.
- **App manifests** go through `validateManifest` in `src/worker/manifest.ts` before they are stored. It refuses unknown keys, so a new Proto field needs a check there first.

## Deployment

`.github/workflows/deploy.yml` applies the D1 migrations and deploys the Worker when a release is published or the workflow is started by hand. It needs the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and the variable `CLOUDFLARE_D1_DATABASE_ID`, and does nothing until they are set.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
