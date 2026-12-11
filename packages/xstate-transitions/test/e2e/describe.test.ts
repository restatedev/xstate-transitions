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
 * `describe` returns the machine definition (XState JSON) together with the
 * current snapshot, so a visualizer can draw the machine and highlight the
 * active state. A child instance describes its own (child) machine.
 */

import { expect, it } from "vitest";
import { createMachine, setup } from "xstate";
import { eventually } from "./eventually.js";
import { describeE2E } from "./harness";

const worker = createMachine({
  id: "worker",
  initial: "working",
  states: {
    working: { on: { FINISH: { target: "finished" } } },
    finished: {},
  },
});

const machine = setup({ actors: { worker } }).createMachine({
  id: "pipeline",
  initial: "idle",
  context: { count: 0 },
  states: {
    idle: {
      on: {
        START: { target: "running" },
        INC: ({ context }) => ({ context: { count: context.count + 1 } }),
      },
    },
    running: { invoke: { src: "worker", id: "w" } },
  },
});

describeE2E("Describe", (createActor) => {
  it(
    "returns the definition with the current snapshot",
    { timeout: 60_000 },
    async () => {
      using actor = await createActor({ machine });

      await actor.send({ type: "INC" });
      expect(await actor.describe()).toMatchObject({
        definition: {
          id: "pipeline",
          initial: "idle",
          states: {
            idle: { on: { START: { target: "running" } } },
            running: { invoke: { src: "worker", id: "w" } },
          },
        },
        snapshot: { value: "idle", context: { count: 1 }, status: "active" },
      });

      await actor.send({ type: "START" });
      expect((await actor.describe()).snapshot.value).toBe("running");
    },
  );

  it(
    "describes a child instance with the child machine",
    { timeout: 60_000 },
    async () => {
      using actor = await createActor({ machine });
      await actor.send({ type: "START" });

      await eventually(() => actor.describe("default::w")).toMatchObject({
        definition: {
          id: "worker",
          states: { working: { on: { FINISH: { target: "finished" } } } },
        },
        snapshot: { value: "working", status: "active" },
      });
    },
  );
});
