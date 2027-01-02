// SPDX-License-Identifier: Apache-2.0
import { fromJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { CatalogAppSchema, type CatalogApp } from "@workfort/proto";
import { afterEach, vi } from "vitest";
import { exampleManifest } from "../fixtures/example-app";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

export const exampleApp = (change: object = {}): CatalogApp =>
  fromJson(CatalogAppSchema, JSON.parse(JSON.stringify({ ...exampleManifest(), ...change })) as JsonValue);

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Replaces the server. `answer` returns the status and the JSON of each response, but for the
 * security scan of a submission: that is always `scan`, and not one of the calls.
 */
export function serve(answer: (call: Call) => [status: number, json?: unknown], scan?: JsonObject): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    const { body } = init;
    const call = { method: init.method ?? "GET", path, body: typeof body === "string" ? (JSON.parse(body) as unknown) : body };
    const isScan = path.endsWith("/security-scan");
    if (!isScan) calls.push(call);
    const [status, json] = isScan ? (scan ? [200, scan] : [404]) : answer(call);
    return Promise.resolve(new Response(json === undefined ? null : JSON.stringify(json), { status }));
  });
  return calls;
}

/** Puts an element on the page. */
export function show(tag: string, properties: Record<string, unknown> = {}): HTMLElement {
  const element = Object.assign(document.createElement(tag), properties);
  document.body.append(element);
  return element;
}

/** The first element that matches, as soon as it is there. */
export const find = (root: Element, selector: string): Promise<HTMLElement> =>
  vi.waitFor(() => {
    const element = root.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`nothing matches ${selector}`);
    return element;
  });

/** Types into a void-input or void-textarea. */
export function type(element: Element, value: string): void {
  element.dispatchEvent(new CustomEvent("void-input", { detail: { value }, bubbles: true }));
}
