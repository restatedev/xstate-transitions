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

import type {
  AnyEventObject,
  AnyMachineSnapshot,
  AnyStateMachine,
  SnapshotFrom,
  SnapshotStatus,
} from "xstate";
import {
  ACTOR_MARKER,
  LEGACY_ACTOR_MARKER,
  PARENT_ID,
  parentRef,
} from "./scope";
import type {
  ReturnedSnapshot,
  StoredState,
  StoredTimer,
  Target,
} from "./types";

// A raw xstate snapshot exposes more than we persist, and its `historyValue`
// holds live StateNode instances. These local views describe just the fields we
// read off it, so the reads below need no inline casts.
interface RawSnapshot {
  value: unknown;
  context: unknown;
  status: SnapshotStatus;
  output?: unknown;
  error?: unknown;
  historyValue?: Record<string, { id: string }[]>;
  tags?: Set<string>;
  timers?: readonly LiveTimer[];
  _nextTimerId?: number;
  _stateInputs?: Record<string, unknown>;
  _nextActorIds?: Record<string, number>;
}

/** A pending timer as XState holds it on a live snapshot. */
interface LiveTimer extends Omit<StoredTimer, "target"> {
  target: "self" | { id?: string };
}

/** The ref-marker key `value` carries, if any (current or legacy). */
function refMarkerKey(value: object): string | undefined {
  const record = value as Record<string, unknown>;
  if (typeof record[ACTOR_MARKER] === "string") return ACTOR_MARKER;
  if (typeof record[LEGACY_ACTOR_MARKER] === "string") {
    return LEGACY_ACTOR_MARKER;
  }
  return undefined;
}

/**
 * Whether `value` carries an XState actor-ref marker: `{ "@actor": address }`,
 * or `{ $actor: address }` as XState 6.0.0-beta.1 wrote it.
 */
export function isSerializedRef(value: object): boolean {
  return refMarkerKey(value) !== undefined;
}

/**
 * The address of a serialized actor ref, or `undefined` when `value` is not
 * exactly a ref marker (one marker key plus an optional `incarnation`).
 */
export function serializedRefAddress(value: object): string | undefined {
  const key = refMarkerKey(value);
  if (key === undefined) return undefined;
  const onlyMarkerKeys = Object.keys(value).every(
    (k) => k === key || k === "incarnation",
  );
  return onlyMarkerKeys
    ? ((value as Record<string, unknown>)[key] as string)
    : undefined;
}

/**
 * Rewrite beta.1 actor-ref markers (`{ $actor }`) persisted by earlier
 * versions of this package to the current `{ "@actor" }` form, like XState's
 * own upgrade of beta.1 snapshots. Unlike XState's, it is not gated on a
 * legacy envelope (`StoredState` carries no format stamp), so it also
 * normalizes beta.1 refs that arrived in in-flight events after the upgrade.
 *
 * Only plain JSON data is walked: class instances and live refs (anything with
 * a `toJSON`, such as a child stub, which references itself) are returned as
 * is, so state that was not JSON round-tripped is safe. Unchanged subtrees
 * keep their identity.
 */
export function upgradeLegacyRefs<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => upgradeLegacyRefs(item));
    return (
      items.some((item, i) => item !== (value as unknown[])[i]) ? items : value
    ) as T;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;

  const record = value as Record<string, unknown>;
  if (typeof record.toJSON === "function") return value;
  if (
    refMarkerKey(record) === LEGACY_ACTOR_MARKER &&
    serializedRefAddress(record) !== undefined
  ) {
    const { [LEGACY_ACTOR_MARKER]: address, ...rest } = record;
    return { [ACTOR_MARKER]: address, ...rest } as T;
  }

  let copy: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(record)) {
    const upgraded = upgradeLegacyRefs(item);
    if (upgraded !== item) (copy ??= { ...record })[key] = upgraded;
  }
  return (copy ?? value) as T;
}

function asRaw(snapshot: AnyMachineSnapshot): RawSnapshot {
  return snapshot as unknown as RawSnapshot;
}

function serializeHistory(
  historyValue: Record<string, { id: string }[]> | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, nodes] of Object.entries(historyValue ?? {})) {
    out[key] = nodes.map((node) => node.id);
  }
  return out;
}

function deserializeHistory(
  machine: AnyStateMachine,
  historyValue: Record<string, string[]>,
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [key, ids] of Object.entries(historyValue)) {
    out[key] = ids.map((id) => machine.getStateNodeById(id));
  }
  return out;
}

function serializeTimerTarget(target: LiveTimer["target"]): Target {
  if (target === "self") return { type: "self" };
  if (target.id === PARENT_ID) return { type: "parent" };
  // Any other target is a child ref. One that is no longer a live child when
  // the timer fires is dropped by the interpreter's routing.
  return { type: "child", childId: String(target.id) };
}

function deserializeTimerTarget(target: Target): LiveTimer["target"] {
  switch (target.type) {
    case "self":
      return "self";
    case "parent":
      return parentRef as LiveTimer["target"];
    case "child":
      // Swapped for the canonical child stub when children are re-injected;
      // a child no longer known stays a bare id that routing drops.
      return { id: target.childId };
  }
}

/**
 * An invoke timeout event names the child's incarnation (`sessionId`), and
 * XState only takes `onTimeout` when it matches the live child. That id is
 * random and does not survive rehydration (children come back as stubs), so,
 * like XState's own persistence, drop it: the timer is already cancelled when
 * its invoke ends, so the actor id alone identifies it.
 */
function persistableTimerEvent(event: AnyEventObject): AnyEventObject {
  if (event.type !== "xstate.timeout.actor" || !("sessionId" in event)) {
    return event;
  }
  const { sessionId: _sessionId, ...rest } = event;
  return rest as AnyEventObject;
}

/**
 * Persist the pending timers. XState beta.12 also tracks a per-timer
 * `occurrence` (and `_nextTimerOccurrence`), which is deliberately not
 * persisted: XState only checks it when an `xstate.timer` event carries one,
 * which ours never do, and stale deliveries are already dropped by the
 * `scheduled` uuid check.
 */
function serializeTimers(
  timers: readonly LiveTimer[] | undefined,
): StoredTimer[] {
  return (timers ?? []).map((timer): StoredTimer => ({
    ...(timer.id === undefined ? {} : { id: timer.id }),
    ...(timer.seq === undefined ? {} : { seq: timer.seq }),
    delay: timer.delay,
    type: timer.type,
    event: persistableTimerEvent(timer.event),
    target: serializeTimerTarget(timer.target),
  }));
}

/** Serialize a live snapshot into the persisted form. */
export function toStored(snapshot: AnyMachineSnapshot): StoredState {
  const raw = asRaw(snapshot);
  return {
    value: raw.value,
    context: raw.context,
    status: raw.status,
    output: raw.output,
    error: raw.error,
    historyValue: serializeHistory(raw.historyValue),
    timers: serializeTimers(raw.timers),
    nextTimerId: raw._nextTimerId ?? 0,
    stateInputs: { ...raw._stateInputs },
    nextActorIds: { ...raw._nextActorIds },
  };
}

/** Rehydrate a persisted state back into a live snapshot for transitioning. */
export function fromStored<M extends AnyStateMachine>(
  machine: M,
  persisted: StoredState,
): SnapshotFrom<M> {
  const stored = upgradeLegacyRefs(persisted);
  const snapshot = machine.resolveState({
    value: stored.value,
    context: stored.context,
    status: stored.status,
    output: stored.output,
    error: stored.error,
    historyValue: deserializeHistory(machine, stored.historyValue),
  } as never) as SnapshotFrom<M>;
  // `resolveState` restores only the configuration and context. Restore the
  // rest of what XState carries between transitions: pending timers and their
  // sequence, the inputs active states were entered with, and the counters
  // that keep generated child ids from being reused.
  const raw = asRaw(snapshot);
  raw.timers = (stored.timers ?? []).map((timer) => ({
    ...timer,
    target: deserializeTimerTarget(timer.target),
  }));
  raw._nextTimerId = stored.nextTimerId ?? 0;
  raw._stateInputs = { ...stored.stateInputs };
  raw._nextActorIds = { ...stored.nextActorIds };
  return snapshot;
}

/** Project a live snapshot into the plain shape returned to callers. */
export function toReturnedSnapshot(
  snapshot: AnyMachineSnapshot,
): ReturnedSnapshot {
  const raw = asRaw(snapshot);
  const tags = raw.tags ? [...raw.tags] : [];
  tags.sort();
  return {
    value: raw.value,
    context: raw.context,
    status: raw.status,
    output: raw.output,
    error: raw.error,
    tags,
  };
}
