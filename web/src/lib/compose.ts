// SPDX-License-Identifier: Apache-2.0
// Generates the docker-compose.yml and .env of an app. The same conventions as
// Scope's App Store (web/shell/src/lib/app-deploy.ts), so both give the same files.
import type { CatalogApp, CatalogEnvVar } from "@workfort/proto";

/** The fort's values for the placeholders in the defaults of variables. */
export interface OidcValues {
  WORKFORT_OIDC_ISSUER: string;
  WORKFORT_OIDC_AUDIENCE: string;
  WORKFORT_OIDC_JWKS_URL: string;
}

export interface DeployInputs {
  env: Record<string, string>;
  /** Host paths of the bind volumes, by the volume's name. */
  binds: Record<string, string>;
}

const PLACEHOLDER = /\$\{(WORKFORT_[A-Z_]+)\}/g;

/** 32 random bytes from Web Crypto, as 64 lowercase hex characters. */
export function random32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export const hasPlaceholder = (value: string) => value.search(PLACEHOLDER) !== -1;

/** Fills in the placeholders that have a value. */
export const fillPlaceholders = (value: string, oidc: Partial<OidcValues>) =>
  value.replace(PLACEHOLDER, (whole, name: string) => (oidc as Record<string, string | undefined>)[name]?.trim() || whole);

/** The placeholders that the app's defaults use. */
export const usedPlaceholders = (app: CatalogApp): (keyof OidcValues)[] => [
  ...new Set(
    (app.container?.env ?? []).flatMap(({ default: value }) =>
      [...(value ?? "").matchAll(PLACEHOLDER)].map((match) => match[1] as keyof OidcValues),
    ),
  ),
];

/** The values to start with: generated secrets and the defaults. */
export function initialInputs(app: CatalogApp): DeployInputs {
  const env = (app.container?.env ?? []).map((item) => [
    item.name,
    item.generate === "random32" ? random32() : (item.default ?? ""),
  ]);
  const binds = (app.container?.volumes ?? []).filter(({ kind }) => kind === "bind").map(({ name }) => [name, ""]);
  return {
    env: Object.fromEntries(env) as Record<string, string>,
    binds: Object.fromEntries(binds) as Record<string, string>,
  };
}

/** What still has to be filled in, by "env:<name>" or "bind:<name>". */
export function inputProblems(app: CatalogApp, inputs: DeployInputs): Record<string, string> {
  const problems: Record<string, string> = {};
  for (const { name, required } of app.container?.env ?? []) {
    const value = (inputs.env[name] ?? "").trim();
    if (required && !value) problems[`env:${name}`] = "Required";
    else if (hasPlaceholder(value)) problems[`env:${name}`] = "Fill in your fort's value for this placeholder";
  }
  for (const { name, kind, required } of app.container?.volumes ?? []) {
    if (kind !== "bind") continue;
    const path = (inputs.binds[name] ?? "").trim();
    if (!path) {
      if (required) problems[`bind:${name}`] = "Choose a host path";
    } else if (!/^(?:\/|[A-Za-z]:[\\/])/.test(path)) {
      problems[`bind:${name}`] = "Use an absolute host path";
    }
  }
  return problems;
}

/** A YAML string. JSON strings are valid YAML, and Compose reads "$$" as "$". */
const quoted = (value: string) => JSON.stringify(value).replaceAll("$", "$$$$");

/** Text for a comment. Without its line breaks it can't start a new line of the file. */
const oneLine = (text: string) => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();

/** One line of the .env file. A value never spans lines. */
export function envLine(name: string, value: string): string {
  if (/^[A-Za-z0-9_./:@+,=-]*$/.test(value)) return `${name}=${value}`;
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("$", "\\$")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n");
  return `${name}="${escaped}"`;
}

export function composeFile(app: CatalogApp, inputs: DeployInputs): string {
  const { image = "", port = 0, env = [], volumes = [] } = app.container ?? {};
  const mounts: string[] = [];
  const dataVolumes: string[] = [];
  for (const { name, kind, mountPath, readOnly } of volumes) {
    const source = kind === "data" ? `${app.name}-${name}` : (inputs.binds[name] ?? "").trim();
    if (kind === "data") dataVolumes.push(source);
    if (source) mounts.push(`      - ${quoted(`${source}:${mountPath}${readOnly ? ":ro" : ""}`)}`);
  }
  return [
    `# ${oneLine(app.label)} ${oneLine(app.version)} (${app.name}) from WorkFort Armory.`,
    "# Start it with `docker compose up -d`, then register it with your fort:",
    `# App Store > Add custom app, URL http://<this-host>:${String(port)}`,
    "services:",
    `  ${app.name}:`,
    `    image: ${quoted(image)}`,
    "    restart: unless-stopped",
    ...(env.length > 0 ? ["    env_file: .env"] : []),
    "    ports:",
    `      - "${String(port)}:${String(port)}"`,
    ...(mounts.length > 0 ? ["    volumes:", ...mounts] : []),
    ...(dataVolumes.length > 0 ? ["volumes:", ...dataVolumes.map((name) => `  ${name}: {}`)] : []),
    "",
  ].join("\n");
}

export const MASK = "••••••••";

/** Whether a variable's value must not be shown unless asked for. */
export const isSecret = ({ secret, generate }: CatalogEnvVar) => secret === true || generate !== undefined;

/** The .env file. With `mask` it is for display only. */
export const envFile = (app: CatalogApp, inputs: DeployInputs, { mask = false } = {}) =>
  (app.container?.env ?? [])
    .map((item) => {
      const value = inputs.env[item.name] ?? "";
      const line = mask && isSecret(item) && value ? `${item.name}=${MASK}` : envLine(item.name, value);
      return `# ${oneLine(item.description)}${item.required ? " (required)" : ""}\n${line}\n`;
    })
    .join("");
