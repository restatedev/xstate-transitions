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
 * State persisted by releases built on XState 6.0.0-beta.1 must keep working.
 * `fixtures/beta1-state.json` was produced by `initialStep`/`resumeStep`
 * running on beta.1 (0.7.0-alpha.0) with the machines below: it holds
 * `{ $actor }` refs to a child, to the instance itself and (in a child
 * instance) to a grandchild, a pending `after` timer and the `xstate.timer`
 * delivery Restate would have scheduled for it.
 */

import { describe, expect, it } from "vitest";
import { createMachine, setup } from "xstate";
import { resumeStep } from "../../src/xstate/interpret";
import type { StoredState } from "../../src/xstate/types";
import fixtures from "./fixtures/beta1-state.json";

const grandkid = createMachine({
  id: "grandkid",
  initial: "on",
  states: { on: {} },
});
const kid = setup({ actors: { grandkid } }).createMachine({
  id: "kid",
  context: { gk: undefined as unknown },
  initial: "active",
  states: {
    active: {
      entry: (_, enq) => ({
        context: { gk: enq.spawn("grandkid", { id: "gk" }) },
      }),
      on: {
        POKE_GK: ({ context }, enq) => {
          enq.sendTo(context.gk as never, { type: "PING" });
        },
        TELL_PARENT: ({ parent }, enq) => {
          enq.sendTo(parent, { type: "HELLO" });
        },
      },
    },
  },
});
const root = setup({ actors: { kid } }).createMachine({
  id: "root",
  context: {
    kidRef: undefined as unknown,
    selfRef: undefined as unknown,
    count: 0,
  },
  initial: "outer",
  entry: ({ self }, enq) => ({
    context: {
      kidRef: enq.spawn("kid", { id: "kid" }),
      selfRef: self,
      count: 0,
    },
  }),
  states: {
    outer: {
      initial: "a",
      states: {
        a: { on: { NEXT: { target: "b" } } },
        b: { after: { 5000: { target: "c" } } },
        c: {},
        hist: { type: "history", history: "shallow", target: "a" },
      },
      on: {
        POKE: ({ context }, enq) => {
          enq.sendTo(context.kidRef as never, { type: "PING" });
        },
        POKE_SELF: ({ context }, enq) => {
          enq.sendTo(context.selfRef as never, { type: "INC" });
        },
        INC: ({ context }) => ({
          context: { ...context, count: context.count + 1 },
        }),
        STOP: ({ context }, enq) => {
          enq.stop(context.kidRef as never);
        },
        LEAVE: { target: "away" },
      },
    },
    away: { on: { BACK: { target: "outer.hist" } } },
  },
});

const stored = (state: unknown) =>
  JSON.parse(JSON.stringify(state)) as StoredState;

const resumeRoot = (state: unknown, event: { type: string }) =>
  resumeStep(root, {
    stored: stored(state),
    event,
    isChild: false,
    knownChildIds: ["kid"],
    knownPromiseIds: [],
  });

const resumeKid = (event: { type: string }) =>
  resumeStep(kid, {
    stored: stored(fixtures.child),
    event,
    isChild: true,
    knownChildIds: ["gk"],
    knownPromiseIds: [],
  });

describe("state persisted on XState 6.0.0-beta.1", () => {
  it("is the beta.1 format", () => {
    expect(fixtures.xstate).toBe("6.0.0-beta.1");
    expect(fixtures.rootTimer.context.kidRef).toEqual({ $actor: "root/kid" });
  });

  it("routes a persisted child ref", () => {
    expect(resumeRoot(fixtures.rootTimer, { type: "POKE" }).effects).toEqual([
      {
        kind: "send",
        target: { type: "child", childId: "kid" },
        event: { type: "PING" },
      },
    ]);
  });

  it("routes a persisted self ref", () => {
    const result = resumeRoot(fixtures.rootTimer, { type: "POKE_SELF" });
    expect(result.effects).toEqual([
      { kind: "send", target: { type: "self" }, event: { type: "INC" } },
    ]);
  });

  it("stops a child through a persisted ref", () => {
    const result = resumeRoot(fixtures.rootTimer, { type: "STOP" });
    expect(result.effects).toContainEqual({
      kind: "stopChild",
      childId: "kid",
    });
  });

  it("fires a pending timer from its scheduled beta.1 delivery", () => {
    const [scheduled] = fixtures.rootTimerEffects;
    expect(scheduled?.kind).toBe("scheduleSend");
    const result = resumeRoot(fixtures.rootTimer, scheduled!.event);
    expect(result.returned.value).toEqual({ outer: "c" });
  });

  it("restores history", () => {
    const result = resumeRoot(fixtures.rootAway, { type: "BACK" });
    expect(result.returned.value).toEqual({ outer: "b" });
  });

  it("re-persists refs with the current marker", () => {
    const next = stored(
      resumeRoot(fixtures.rootTimer, { type: "POKE" }).nextState,
    ) as unknown as { context: { kidRef: unknown; selfRef: unknown } };
    expect(next.context.kidRef).toEqual({ "@actor": "root/kid" });
    expect(next.context.selfRef).toEqual({ "@actor": "root" });
  });

  it("routes a child instance's persisted refs", () => {
    expect(resumeKid({ type: "POKE_GK" }).effects).toEqual([
      {
        kind: "send",
        target: { type: "child", childId: "gk" },
        event: { type: "PING" },
      },
    ]);
    expect(resumeKid({ type: "TELL_PARENT" }).effects).toEqual([
      { kind: "send", target: { type: "parent" }, event: { type: "HELLO" } },
    ]);
  });
});
