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
import { createMachine } from "xstate";
import { TerminalError } from "@restatedev/restate-sdk";
import {
  classifyKnownActors,
  createMachineObject,
  restoreSnapshot,
} from "../../src/restate/object";

describe("createMachineObject configuration", () => {
  const machine = createMachine({ id: "machine" });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid finalStateTTL %s",
    (finalStateTTL) => {
      expect(() =>
        createMachineObject("machine", machine, { finalStateTTL }),
      ).toThrow("finalStateTTL must be a finite, non-negative number");
    },
  );

  it("allows immediate cleanup with a zero TTL", () => {
    expect(() =>
      createMachineObject("machine", machine, { finalStateTTL: 0 }),
    ).not.toThrow();
  });

  it("documents public handlers and marks every internal handler", () => {
    const definition = createMachineObject("machine", machine);
    const handlers = getRuntimeHandlers(definition);

    expect(definition).toMatchObject({ description: expect.any(String) });

    for (const name of ["create", "send", "snapshot", "describe", "waitFor"]) {
      expect(getHandlerOptions(handlers[name])).toMatchObject({
        description: expect.any(String),
      });
    }

    for (const name of [
      "initChild",
      "deliverEvent",
      "actorDone",
      "actorError",
      "deliverScheduled",
      "executeActor",
      "subscribe",
      "unsubscribe",
      "cleanupState",
      "cleanupFinalState",
    ]) {
      expect(getHandlerOptions(handlers[name])).toMatchObject({
        description: expect.any(String),
        ingressPrivate: true,
        metadata: { "restate.xstate.internal": "true" },
      });
    }

    expect(getHandlerOptions(handlers.executeActor)).toMatchObject({
      enableLazyState: true,
    });
  });
});

describe("classifyKnownActors", () => {
  it("separates child machines from promise actor executions", () => {
    const children = {
      child: { key: "child-key", machineId: "child-machine" },
    };
    const actorExecutions = {
      child: "child-execution",
      promise: "promise-execution",
    };

    expect(classifyKnownActors(children, actorExecutions)).toEqual({
      knownChildIds: ["child"],
      knownPromiseIds: ["promise"],
    });
  });

  it("classifies every actor execution as a promise without child records", () => {
    expect(classifyKnownActors({}, { first: "one", second: "two" })).toEqual({
      knownChildIds: [],
      knownPromiseIds: ["first", "second"],
    });
  });
});

interface HandlerOptions {
  readonly description?: unknown;
  readonly enableLazyState?: unknown;
  readonly ingressPrivate?: unknown;
  readonly metadata?: unknown;
}

function getRuntimeHandlers(definition: unknown): Record<string, unknown> {
  if (
    typeof definition !== "object" ||
    definition === null ||
    !("object" in definition) ||
    typeof definition.object !== "object" ||
    definition.object === null
  ) {
    throw new TypeError("Expected a Restate virtual object definition");
  }

  return definition.object as Record<string, unknown>;
}

function getHandlerOptions(handler: unknown): HandlerOptions {
  if (typeof handler !== "function") {
    throw new TypeError("Expected a Restate handler function");
  }

  for (const symbol of Object.getOwnPropertySymbols(handler)) {
    const wrapper: unknown = Reflect.get(handler, symbol);
    if (typeof wrapper !== "object" || wrapper === null) continue;

    const options: unknown = Reflect.get(wrapper, "options");
    if (typeof options === "object" && options !== null) {
      return options as HandlerOptions;
    }
  }

  throw new TypeError("Expected a configured Restate handler");
}

describe("restoreSnapshot", () => {
  it("fails terminally when the stored state no longer fits the machine", () => {
    // E.g. a state removed in a later deploy: retrying cannot help.
    const machine = createMachine({
      id: "drifted",
      initial: "a",
      states: { a: {} },
    });
    const stored = {
      value: "removed",
      context: {},
      status: "active" as const,
      historyValue: {},
    };
    expect(() => restoreSnapshot(machine, stored)).toThrow(TerminalError);
    expect(() => restoreSnapshot(machine, stored)).toThrow(
      /stored state does not fit machine "drifted"/,
    );
  });
});
