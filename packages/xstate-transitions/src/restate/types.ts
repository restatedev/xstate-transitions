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
  ObjectContext,
  ObjectOptions,
  ObjectSharedContext,
  VirtualObjectDefinition,
} from "@restatedev/restate-sdk";
import type {
  AnyEventObject,
  AnyStateMachine,
  EventFrom,
  InputFrom,
  MachineJSON,
} from "xstate";
import type { NormalizedError } from "../xstate/actors";
import type { Condition, ReturnedSnapshot, SpawnParams } from "../xstate/types";

/** One validation issue in the library-neutral Standard Schema format. */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?:
    ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

/** The result shape defined by Standard Schema. */
export type StandardSchemaResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> };

/**
 * Structural Standard Schema contract. Compliant validation libraries satisfy
 * this without an adapter or a runtime dependency from this package.
 */
export interface StandardSchema<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?:
      { readonly input: unknown; readonly output: T } | undefined;
    readonly validate: (
      value: unknown,
      options?: {
        readonly libraryOptions?: Record<string, unknown> | undefined;
      },
    ) => StandardSchemaResult<T> | Promise<StandardSchemaResult<T>>;
  };
}

export type MachineObjectOptions = {
  /**
   * If set, an instance is disposed this many milliseconds after it reaches a
   * final state. After disposal, all handlers reject with a 410 TerminalError.
   */
  readonly finalStateTTL?: number;
} & ObjectOptions;

/** Payload of the internal `executeActor` handler. */
export interface ExecuteRequest {
  readonly params: SpawnParams;
  readonly executionId: string;
  /** The requesting instance's machine id (`null` for the root machine). */
  readonly machineId: string | null;
}

/** A successful actor execution delivered through an ingress-private handler. */
export interface ActorDoneRequest {
  readonly actorId: string;
  readonly executionId: string;
  readonly output?: unknown;
}

/** A failed actor execution delivered through an ingress-private handler. */
export interface ActorErrorRequest {
  readonly actorId: string;
  readonly executionId: string;
  readonly error: NormalizedError;
}

/** Payload of the internal `deliverScheduled` handler. */
export interface ScheduledEvent {
  readonly sendId: string;
  readonly uuid: string;
}

/**
 * Payload of token-guarded final-state cleanup. Parent-driven child disposal
 * uses the separate, unconditional `cleanupState` handler.
 */
export interface CleanupFinalStateRequest {
  readonly token: string;
}

/** Persisted record of a pending delayed delivery, keyed by sendId. */
export interface ScheduledDelivery {
  readonly uuid: string;
  readonly event: AnyEventObject;
}

/** Payload of the internal `initChild` handler. */
export interface InitRequest {
  readonly machineId: string;
  readonly parentKey: string;
  readonly invokeId: string;
  readonly executionId: string;
  readonly input?: unknown;
}

/** Persisted record of a spawned/invoked child, keyed by child id. */
export interface ChildRecord {
  readonly key: string;
  readonly machineId: string;
}

/** Persisted set of awakeables waiting on a single condition. */
export interface Subscription {
  awakeables: string[];
}

/** @internal Payload for the exclusive wait-registration handler. */
export interface SubscribeRequest {
  readonly condition: Condition;
  readonly awakeableId: string;
}

/** Payload for removing one pending awakeable after its wait has ended. */
export type UnsubscribeRequest = SubscribeRequest;

export interface WaitForRequest<_M extends AnyStateMachine = AnyStateMachine> {
  readonly condition: Condition;
  readonly timeout?: number;
}

/**
 * Result of the `describe` handler: the instance's machine definition together
 * with its current snapshot, to render the machine and highlight the active
 * state(s).
 */
export interface MachineDescription {
  /**
   * The JSON definition of the machine this instance runs (the child machine
   * for a child instance), as produced by XState's `machineToJSON`. Inline
   * functions appear as `{ "@code": string, "@lang": "ts" }` source objects;
   * actor logic and runtime schemas are omitted, and so is an invoke whose
   * `src` is inline promise logic. The shape follows the pinned XState version.
   */
  readonly definition: MachineJSON;
  /** The instance's current snapshot, as returned by `snapshot`. */
  readonly snapshot: ReturnedSnapshot;
}

export interface MachineVirtualObject<
  M extends AnyStateMachine = AnyStateMachine,
> {
  create: (context: ObjectContext, input: InputFrom<M>) => Promise<void>;
  send: (context: ObjectContext, event: EventFrom<M>) => Promise<void>;
  snapshot: (context: ObjectContext) => Promise<ReturnedSnapshot>;
  describe: (context: ObjectContext) => Promise<MachineDescription>;
  waitFor: (
    context: ObjectSharedContext,
    request: WaitForRequest<M>,
  ) => Promise<ReturnedSnapshot>;
}

/** @internal The complete handler surface used by the Restate runtime. */
export interface MachineInternalVirtualObject<
  M extends AnyStateMachine = AnyStateMachine,
> extends MachineVirtualObject<M> {
  deliverEvent: (
    context: ObjectContext,
    event: AnyEventObject,
  ) => Promise<void>;
  actorDone: (
    context: ObjectContext,
    request: ActorDoneRequest,
  ) => Promise<void>;
  actorError: (
    context: ObjectContext,
    request: ActorErrorRequest,
  ) => Promise<void>;
  executeActor: (
    context: ObjectSharedContext,
    request: ExecuteRequest,
  ) => Promise<void>;
  deliverScheduled: (
    context: ObjectContext,
    request: ScheduledEvent,
  ) => Promise<void>;
  initChild: (context: ObjectContext, request: InitRequest) => Promise<void>;
  subscribe: (
    context: ObjectContext,
    request: SubscribeRequest,
  ) => Promise<void>;
  unsubscribe: (
    context: ObjectContext,
    request: UnsubscribeRequest,
  ) => Promise<void>;
  cleanupFinalState: (
    context: ObjectContext,
    request: CleanupFinalStateRequest,
  ) => Promise<void>;
  cleanupState: (context: ObjectContext) => Promise<void>;
}

/** A reference to this virtual object's definition, used to build clients. */
export type MachineDefinition = VirtualObjectDefinition<
  string,
  MachineInternalVirtualObject
>;

/** The bundle of state an effect executor needs to act against Restate. */
export interface HandlerContext {
  readonly ctx: ObjectContext;
  readonly self: MachineDefinition;
  /** Set only for a child instance: the parent's object key. */
  readonly parentKey?: string;
  /** Set only for a child instance: the invoke/spawn id it runs under. */
  readonly invokeId?: string;
  /** Unique generation of this child invocation. */
  readonly executionId?: string;
  readonly finalStateTTL?: number;
}
