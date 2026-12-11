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

import { describe, expect, it } from "vitest";
import type { AnyMachineSnapshot } from "xstate";
import { createMachine, initialTransition, transition } from "xstate";
import {
  upgradeLegacyRefs,
  fromStored,
  toReturnedSnapshot,
  toStored,
} from "../../src/xstate/snapshot";

const jsonRoundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("toStored / fromStored", () => {
  const counter = createMachine({
    id: "counter",
    context: { n: 0 },
    initial: "idle",
    states: {
      idle: {
        on: { inc: ({ context }) => ({ context: { n: context.n + 1 } }) },
      },
    },
  });

  it("keeps only serializable fields", () => {
    const [snapshot] = initialTransition(counter);
    const stored = toStored(snapshot as AnyMachineSnapshot);
    expect(Object.keys(stored).sort()).toEqual([
      "context",
      "error",
      "historyValue",
      "nextActorIds",
      "nextTimerId",
      "output",
      "stateInputs",
      "status",
      "timers",
      "value",
    ]);
    expect(stored.value).toBe("idle");
    expect(stored.context).toEqual({ n: 0 });
    expect(stored.status).toBe("active");
  });

  it("round-trips value/context/status through JSON", () => {
    let [snapshot] = initialTransition(counter);
    for (let i = 0; i < 5; i++) {
      const stored = jsonRoundTrip(toStored(snapshot as AnyMachineSnapshot));
      [snapshot] = transition(counter, fromStored(counter, stored), {
        type: "inc",
      } as never);
    }
    expect((snapshot as AnyMachineSnapshot).context).toEqual({ n: 5 });
  });
});

describe("toReturnedSnapshot", () => {
  it("materializes tags as a sorted array and drops methods", () => {
    const machine = createMachine({
      id: "m",
      initial: "a",
      states: { a: { tags: ["z", "a", "m"] } },
    });
    const [snapshot] = initialTransition(machine);
    const returned = toReturnedSnapshot(snapshot as AnyMachineSnapshot);
    expect(returned.tags).toEqual(["a", "m", "z"]);
    expect(returned.value).toBe("a");
    expect(returned.status).toBe("active");
    // plain object -> survives JSON unchanged
    expect(jsonRoundTrip(returned)).toEqual(returned);
  });

  it("exposes output on a final snapshot", () => {
    const machine = createMachine({
      id: "m",
      initial: "done",
      states: { done: { type: "final" } },
      output: () => ({ done: true }),
    });
    const [snapshot] = initialTransition(machine);
    const returned = toReturnedSnapshot(snapshot as AnyMachineSnapshot);
    expect(returned.status).toBe("done");
    expect(returned.output).toEqual({ done: true });
  });
});

describe("upgradeLegacyRefs", () => {
  it("renames beta.1 actor-ref markers anywhere in a JSON value", () => {
    expect(
      upgradeLegacyRefs({
        ref: { $actor: "a/b" },
        list: [{ $actor: "a/c", incarnation: "1" }, 3],
        nested: { deep: { $actor: "a/d" } },
      }),
    ).toEqual({
      ref: { "@actor": "a/b" },
      list: [{ "@actor": "a/c", incarnation: "1" }, 3],
      nested: { deep: { "@actor": "a/d" } },
    });
  });

  it("leaves objects that only look like a marker alone", () => {
    const value = {
      extra: { $actor: "a/b", other: 1 },
      notString: { $actor: 1 },
      current: { "@actor": "a/b" },
    };
    expect(upgradeLegacyRefs(value)).toBe(value);
  });

  it("keeps the identity of unchanged subtrees", () => {
    const untouched = { a: [1, 2] };
    const upgraded = upgradeLegacyRefs({ untouched, ref: { $actor: "x" } });
    expect(upgraded.untouched).toBe(untouched);
  });
});

describe("fromStored with beta.1 refs", () => {
  it("upgrades markers in context, output, timer events and state inputs", () => {
    const machine = createMachine({
      id: "m",
      initial: "a",
      states: { a: {} },
    });
    const legacy = { $actor: "m/k" };
    const current = { "@actor": "m/k" };
    const snapshot = fromStored(machine, {
      value: "a",
      context: { ref: legacy },
      status: "active",
      output: { ref: legacy },
      historyValue: {},
      timers: [
        {
          delay: 10,
          type: "@xstate.raise",
          event: { type: "LATER", ref: legacy },
          target: { type: "self" },
        },
      ],
      nextTimerId: 0,
      stateInputs: { "m.a": { ref: legacy } },
      nextActorIds: {},
    }) as unknown as {
      context: unknown;
      output: unknown;
      timers: { event: unknown }[];
      _stateInputs: unknown;
    };
    expect(snapshot.context).toEqual({ ref: current });
    expect(snapshot.output).toEqual({ ref: current });
    expect(snapshot.timers[0]?.event).toEqual({ type: "LATER", ref: current });
    expect(snapshot._stateInputs).toEqual({ "m.a": { ref: current } });
  });
});
