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

## Deployment

`.github/workflows/deploy.yml` applies the D1 migrations and deploys the Worker when a release is published or the workflow is started by hand. It needs the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and the variable `CLOUDFLARE_D1_DATABASE_ID`, and does nothing until they are set.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
