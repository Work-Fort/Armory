// SPDX-License-Identifier: Apache-2.0
import { fromJson, type JsonValue } from "@bufbuild/protobuf";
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

/** Replaces the server. `answer` returns the status and the JSON of each response. */
export function serve(answer: (call: Call) => [status: number, json?: unknown]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    const { body } = init;
    const call = { method: init.method ?? "GET", path, body: typeof body === "string" ? (JSON.parse(body) as unknown) : body };
    calls.push(call);
    const [status, json] = answer(call);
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

/** Chooses an option of a void-select that it has. */
export function choose(element: Element, value: string): void {
  const select = element.querySelector("select");
  if (!select || ![...select.options].some((option) => option.value === value)) throw new Error(`there is no option ${value}`);
  select.value = value;
  element.dispatchEvent(new CustomEvent("void-change", { detail: { value }, bubbles: true }));
}
