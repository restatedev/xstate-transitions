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
import { createMachine, machineFromJSON, setup } from "xstate";
import { TerminalError } from "@restatedev/restate-sdk";
import { MachineRuntime } from "../../src/restate/object";

describe("machine object runtime", () => {
  const child = createMachine({ id: "child" });
  const root = setup({ actors: { child } }).createMachine({ id: "root" });
  const runtime = new MachineRuntime("machines", root, undefined);

  it("uses the root machine when an instance has no persisted machine id", () => {
    expect(runtime.resolveMachine(null)).toBe(root);
  });

  it("resolves a registered child machine by its persisted id", () => {
    expect(runtime.resolveMachine("child")).toBe(child);
  });

  it("rejects an unregistered persisted machine id", () => {
    expect(() => runtime.resolveMachine("missing")).toThrow(
      'No machine with id "missing" is registered for this object.',
    );
  });
});

describe("machine object definitions", () => {
  const child = createMachine({
    id: "child",
    initial: "working",
    states: {
      working: { on: { FINISH: { target: "finished" } } },
      finished: {},
    },
  });
  const root = setup({ actors: { child } }).createMachine({
    id: "root",
    initial: "idle",
    context: { count: 0 },
    states: {
      idle: {
        on: {
          START: { target: "running" },
          INC: ({ context }) => ({ context: { count: context.count + 1 } }),
        },
      },
      running: { invoke: { src: "child", id: "worker" } },
    },
  });
  const runtime = new MachineRuntime("machines", root, undefined);

  it("describes the root machine for an instance without a machine id", () => {
    expect(runtime.definitionOf(root)).toMatchObject({
      id: "root",
      initial: "idle",
      states: {
        idle: { on: { START: { target: "running" } } },
        running: { invoke: { src: "child", id: "worker" } },
      },
    });
  });

  it("describes the registered child machine for a child instance", () => {
    expect(runtime.definitionOf(child)).toMatchObject({
      id: "child",
      states: { working: { on: { FINISH: { target: "finished" } } } },
    });
  });

  it("returns plain JSON that survives serialization", () => {
    const definition = runtime.definitionOf(root);
    expect(JSON.parse(JSON.stringify(definition))).toEqual(definition);
  });

  it("revives a function-free definition with machineFromJSON", () => {
    const revived = machineFromJSON(runtime.definitionOf(child));
    expect(revived.id).toBe("child");
    expect(revived.getStateNodeById("child.finished")).toBeDefined();
  });

  it("represents inline functions as source text", () => {
    expect(runtime.definitionOf(root)).toMatchObject({
      states: {
        idle: { on: { INC: { "@code": expect.any(String), "@lang": "ts" } } },
      },
    });
  });

  it("builds each definition once", () => {
    expect(runtime.definitionOf(child)).toBe(runtime.definitionOf(child));
  });

  it("fails terminally for a machine that cannot be serialized", () => {
    // Cyclic plain data cannot become JSON; creating the object still works.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const broken = createMachine({ id: "broken", context: { cyclic } });
    const brokenRuntime = new MachineRuntime("machines", broken, undefined);

    let failure: unknown;
    try {
      brokenRuntime.definitionOf(broken);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(TerminalError);
    expect(failure).toMatchObject({
      code: 500,
      message: expect.stringContaining(
        'Machine "broken" cannot be serialized to JSON',
      ),
    });
  });
});
