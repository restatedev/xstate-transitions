/*
 * Copyright (c) 2025-2026 - Restate Software, Inc., Restate GmbH
 *
 * This file is part of the Restate SDK for Node.js/TypeScript,
 * which is released under the MIT license.
 *
 * You can find a copy of the license in file LICENSE in the root
 * directory of this repository or package, or at
 * https://github.com/restatedev/sdk-typescript/blob/main/LICENSE
 */

/*
 * Visualize a running machine instance with the `describe` handler.
 *
 * `describe` returns the machine's XState JSON definition together with the
 * instance's current snapshot. This script fetches it through Restate ingress
 * and prints a Mermaid `stateDiagram-v2` with the active state(s) highlighted.
 * Paste the output into https://mermaid.live, or into a ```mermaid block in any
 * GitHub Markdown file.
 *
 *   pnpm --filter examples visualize <service> <key>
 *   pnpm --filter examples visualize orders order-1
 *
 * Set RESTATE_INGRESS to reach an ingress other than http://localhost:8080.
 *
 * This is a client: it is not served by `src/index.ts`. To redraw as the
 * machine moves, call `describe` once and then poll the cheaper `snapshot`
 * handler; the definition does not change between calls.
 *
 * Two kinds of edge are inferred rather than read:
 *   - a function transition (`on: { EV: ({ event }) => ({ target: "x" }) }`)
 *     has no readable target, only its source text under `@code`. Its targets
 *     are guessed from `target: "..."` literals in that text and drawn with a
 *     `?` label;
 *   - an invoke of inline promise logic is left out of the definition, so its
 *     `onDone`/`onError` edges are missing. Name the actor in
 *     `setup({ actors })` to keep them.
 * Transitions declared on the machine root itself are not drawn.
 */

import { pathToFileURL } from "node:url";
import type { MachineDescription } from "@restatedev/xstate";
import type { StateNodeJSON } from "xstate";

type Transitions = StateNodeJSON["always"];

/** `machineToJSON` also writes a compound state's `onDone`, untyped in `StateNodeJSON`. */
type NodeJSON = StateNodeJSON & { onDone?: Transitions };

interface Edge {
  readonly to: string;
  readonly label: string;
}

/** Renders a `describe` result as a Mermaid `stateDiagram-v2`. */
export function toMermaid({
  definition,
  snapshot,
}: MachineDescription): string {
  const ids = new Map<string, string>();
  const idOf = (path: readonly string[]) => {
    const key = path.join(".");
    let id = ids.get(key);
    if (id === undefined) {
      id = `s${ids.size}`;
      ids.set(key, id);
    }
    return id;
  };

  // State nodes by their XState id, for `#id` targets. XState's default id is
  // the machine id followed by the dotted path.
  const byXStateId = new Map<string, readonly string[]>();
  const index = (node: StateNodeJSON, path: readonly string[]) => {
    byXStateId.set(node.id ?? [definition.id ?? "", ...path].join("."), path);
    idOf(path); // number states in declaration order
    for (const [key, child] of Object.entries(node.states ?? {})) {
      index(child, [...path, key]);
    }
  };
  index(definition, []);
  // Every real state path; a guessed target outside it is not drawn.
  const known = new Set(ids.keys());
  const isKnown = (path: readonly string[]) => known.has(path.join("."));

  const lines = ["stateDiagram-v2"];

  const resolve = (from: readonly string[], target: string) => {
    if (target.startsWith("#")) return byXStateId.get(target.slice(1));
    if (target.startsWith(".")) return [...from, ...target.slice(1).split(".")];
    return [...from.slice(0, -1), ...target.split(".")];
  };

  const draw = (
    node: StateNodeJSON,
    path: readonly string[],
    depth: number,
  ) => {
    const pad = "  ".repeat(depth);
    const children = Object.entries(node.states ?? {});
    if (children.length === 0) return;
    // Mermaid draws an edge inside the composite state that declares it.
    const edges: string[] = [];

    const initial =
      node.initial ?? (node.type === "parallel" ? undefined : children[0]?.[0]);
    if (initial !== undefined)
      lines.push(`${pad}[*] --> ${idOf([...path, initial])}`);

    for (const [index, [key, child]] of children.entries()) {
      const childPath = [...path, key];
      const id = idOf(childPath);
      if (child.states !== undefined && Object.keys(child.states).length > 0) {
        lines.push(`${pad}state "${label(key)}" as ${id} {`);
        draw(child, childPath, depth + 1);
        lines.push(`${pad}}`);
      } else {
        lines.push(`${pad}state "${label(key)}" as ${id}`);
      }
      if (child.type === "final") lines.push(`${pad}${id} --> [*]`);
      // Mermaid accepts region separators only inside a composite state.
      if (
        node.type === "parallel" &&
        depth > 1 &&
        index < children.length - 1
      ) {
        lines.push(`${pad}--`);
      }

      for (const { to, label: text } of edgesOf(child)) {
        const toPath = resolve(childPath, to);
        if (toPath === undefined || !isKnown(toPath)) continue;
        edges.push(`${pad}${id} --> ${idOf(toPath)}: ${label(text)}`);
      }
    }
    lines.push(...edges);
  };

  draw(definition, [], 1);
  const active = activePaths(snapshot.value)
    .filter(isKnown)
    .map((path) => idOf(path));
  lines.push("  classDef active fill:#f4a261,stroke:#9c4f12,stroke-width:2px");
  for (const id of active) lines.push(`  class ${id} active`);
  return lines.join("\n");
}

/** Every outgoing edge of a state node, labelled by what triggers it. */
function edgesOf(node: NodeJSON): Edge[] {
  const edges: Edge[] = [];
  const add = (label: string, transitions: Transitions) => {
    for (const transition of list(transitions)) {
      if ("@code" in transition) {
        for (const to of guessTargets(transition["@code"])) {
          edges.push({ to, label: `${label}?` });
        }
      } else if (!("@expr" in transition) && transition.target !== undefined) {
        for (const to of list(transition.target)) edges.push({ to, label });
      }
    }
  };

  for (const [event, transitions] of Object.entries(node.on ?? {})) {
    add(event, transitions);
  }
  for (const [delay, transitions] of Object.entries(node.after ?? {})) {
    add(`after ${delay}ms`, transitions);
  }
  add("always", node.always);
  add("done", node.onDone);
  for (const invoke of list(node.invoke)) {
    add(`${invoke.src} done`, invoke.onDone);
    add(`${invoke.src} error`, invoke.onError);
  }
  return edges;
}

/** `target: "x"` string literals in a function transition's source text. */
function guessTargets(source: string): string[] {
  const targets = source.matchAll(/target\s*:\s*(["'`])([^"'`]+)\1/g);
  return [...new Set(Array.from(targets, (match) => match[2] ?? ""))];
}

/** The state paths a snapshot `value` marks active, leaves and their parents. */
function activePaths(
  value: unknown,
  prefix: readonly string[] = [],
): string[][] {
  if (typeof value === "string") return [[...prefix, value]];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [
    [...prefix, key],
    ...activePaths(child, [...prefix, key]),
  ]);
}

function list<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value as T];
}

/** Mermaid labels cannot contain quotes, colons, or semicolons. */
function label(text: string): string {
  return text.replace(/[":;]/g, " ").trim();
}

async function main(): Promise<void> {
  const [service, key] = process.argv.slice(2);
  if (service === undefined || key === undefined) {
    console.error("usage: visualize <service> <key>");
    process.exitCode = 2;
    return;
  }

  const ingress = process.env["RESTATE_INGRESS"] ?? "http://localhost:8080";
  const url = `${ingress}/${encodeURIComponent(service)}/${encodeURIComponent(key)}/describe`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    // `describe` is exclusive, so it queues behind a busy object, and Restate
    // retries while the service is unreachable; don't wait forever.
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    console.error(`${response.status} from ${url}: ${await response.text()}`);
    process.exitCode = 1;
    return;
  }

  const description = (await response.json()) as MachineDescription;
  console.log(toMermaid(description));
  console.error(
    `\n${service}/${key} is ${description.snapshot.status} in ${JSON.stringify(description.snapshot.value)}`,
  );
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main().catch((error: unknown) => {
    console.error(`describe failed: ${String(error)}`);
    process.exitCode = 1;
  });
}
