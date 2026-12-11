# XState + Restate Integration Manual

This manual explains how to run XState v6 machines as durable Restate virtual
objects. The first half is a user guide; the second half describes the
implementation, durability model, and testing strategy.

> [!IMPORTANT]
> The integration depends on XState internals and targets XState v6
> `6.0.0-beta.12`. Treat an XState upgrade as an integration change that
> requires the full normal and forced-replay test suites.

## Contents

- [Part I: User guide](#part-i-user-guide)
  - [The mental model](#the-mental-model)
  - [Quick start](#quick-start)
  - [Calling a machine](#calling-a-machine)
  - [XState v6 schemas and runtime ingress validation](#xstate-v6-schemas-and-runtime-ingress-validation)
  - [Modeling durable workflows](#modeling-durable-workflows)
  - [Promise actors and external effects](#promise-actors-and-external-effects)
  - [Delays and cancellation](#delays-and-cancellation)
  - [Waiting for progress](#waiting-for-progress)
  - [Child machines and messaging](#child-machines-and-messaging)
  - [Snapshots, creation, and disposal](#snapshots-creation-and-disposal)
  - [Supported features and limitations](#supported-features-and-limitations)
  - [Testing applications](#testing-applications)
  - [Troubleshooting](#troubleshooting)
- [Part II: Implementation guide](#part-ii-implementation-guide)
  - [Architecture](#architecture)
  - [The pure transition core](#the-pure-transition-core)
  - [Handler and commit lifecycle](#handler-and-commit-lifecycle)
  - [Persisted representation](#persisted-representation)
  - [Effect execution](#effect-execution)
  - [Promise actor execution](#promise-actor-execution)
  - [Child-machine execution](#child-machine-execution)
  - [Delayed delivery and cancellation](#delayed-delivery-and-cancellation)
  - [Waiting and subscriptions](#waiting-and-subscriptions)
  - [Replay and determinism](#replay-and-determinism)
  - [Source map](#source-map)
  - [Contributor test strategy](#contributor-test-strategy)
- [Appendix A: API reference](#appendix-a-api-reference)
- [Appendix B: Durable state keys](#appendix-b-durable-state-keys)
- [Appendix C: Error reference](#appendix-c-error-reference)

# Part I: User guide

## The mental model

`createMachineObject(name, machine)` turns an XState machine definition into a
Restate virtual object definition. Each virtual-object key identifies one
durable instance of that machine:

```text
service name: orders
object key:   order-123
instance:     one persisted execution of the order machine
```

The machine is not kept alive as an in-memory XState actor. For each call, the
integration:

1. loads a serializable machine snapshot from Restate state;
2. rehydrates it into an XState snapshot;
3. computes one XState macrostep without performing external effects;
4. persists the new snapshot; and
5. translates supported XState actions into Restate operations.

This makes the process stateless between requests while Restate owns durable
state, message delivery, retries, delays, and recovery.

Application code does not save the XState snapshot or call `ctx.set` for
machine context. Every successful `create`, event delivery, or actor/child
completion automatically checkpoints the settled machine snapshot. If the
process stops, Restate resumes from the journal and the last durable snapshot
rather than from an in-memory actor or JavaScript call stack.

## Quick start

The repository currently exposes the integration from [`src/index.ts`](src/index.ts).
The examples below therefore import from `./src`; replace that path with your
package entrypoint if you package the integration.

Define a fully typed machine. Use `fromHandler` for external work that needs the
Restate `ctx` (as below, which journals a `fetch` with `ctx.run`); use
`fromPromise` for ctx-less work (see [Promise actors](#promise-actors-and-external-effects)):

```ts
import * as restate from "@restatedev/restate-sdk";
import * as z from "zod";
import { setup, types } from "xstate";
import { createMachineObject, fromHandler } from "./src";

const OrderInputSchema = z.object({
  sku: z.string().min(1),
  quantity: z.number().int().positive(),
});

type OrderInput = z.infer<typeof OrderInputSchema>;

interface OrderContext extends OrderInput {
  reservationId?: string;
  failure?: { name: string; message: string };
  milestones: { confirmed?: true };
}

interface ReserveInput {
  sku: string;
  quantity: number;
}

interface ReserveOutput {
  reservationId: string;
}

const reserveInventory = fromHandler<ReserveOutput, ReserveInput>(
  async ({ input, ctx }) =>
    ctx.run("reserve-inventory", async () => {
      const response = await fetch("https://inventory.example/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });

      if (response.status === 409) {
        throw new restate.TerminalError("Inventory is unavailable");
      }
      if (!response.ok) {
        throw new Error(`Inventory service returned ${response.status}`);
      }

      return (await response.json()) as ReserveOutput;
    }),
);

export const orderMachine = setup({
  schemas: {
    // Real schemas here validate + coerce ingress and appear in discovery.
    input: OrderInputSchema,
    context: types<OrderContext>(),
    events: {
      SUBMIT: z.object({}),
      CANCEL: z.object({}),
    },
  },
  actors: {
    reserveInventory,
  },
}).createMachine({
  id: "order-v1",
  initial: "draft",
  context: ({ input }) => ({ ...input, milestones: {} }),
  states: {
    draft: {
      on: {
        SUBMIT: { target: "reserving" },
        CANCEL: { target: "cancelled" },
      },
    },
    reserving: {
      invoke: {
        id: "reservation",
        src: "reserveInventory",
        input: ({ context }) => ({
          sku: context.sku,
          quantity: context.quantity,
        }),
        onDone: {
          target: "confirmed",
          context: ({ context, output }) => ({
            reservationId: output.reservationId,
            milestones: { ...context.milestones, confirmed: true },
          }),
        },
        onError: {
          target: "failed",
          context: ({ event }) => ({
            failure: event.error as { name: string; message: string },
          }),
        },
      },
    },
    confirmed: {
      type: "final",
    },
    cancelled: { type: "final" },
    failed: { type: "final" },
  },
});

const orders = createMachineObject("orders", orderMachine, {
  journalRetention: { days: 7 },
  finalStateTTL: 30 * 24 * 60 * 60 * 1_000,
});

restate.endpoint().bind(orders).listen();
```

The integration exposes two actor factories, and ordinary XState actors
(`createAsyncLogic`, etc.) remain usable:

```ts
// Ctx-less durable effect: fail-fast, or retryable with fromPromise(fn, { retry }).
import { fromPromise } from "./src";

// Ctx-aware durable effect: the creator receives the Restate ctx.
import { fromHandler } from "./src";

// Ordinary XState promise actor: no ctx (still run durably by the runtime).
import { createAsyncLogic } from "xstate";
```

Prefer the integration's version whenever the actor performs I/O or needs
Restate's durable primitives.

The quick-start uses Zod 4 as an application dependency. The integration itself
does not depend on Zod; it consumes the Standard Schema interface structurally.

To run the included example locally:

```sh
pnpm install
pnpm dev
docker run --net host --add-host=host.docker.internal:host-gateway restatedev/restate:latest
```

Then register the deployment at `http://localhost:9080` in Restate's UI at
<http://localhost:9070>. Restate ingress is available at
`http://localhost:8080` with the default local configuration.

## Calling a machine

The public handler surface is `create`, `send`, `snapshot`, `describe`, and
`waitFor`. The URL shape through Restate ingress is:

```text
/{service-name}/{object-key}/{handler-name}
```

For the `orders` object above:

```sh
# Create or reset this object key to the machine's initial state.
curl http://localhost:8080/orders/order-123/create \
  --json '{"sku":"ABC-42","quantity":2}'

# Deliver a typed machine event.
curl http://localhost:8080/orders/order-123/send \
  --json '{"type":"SUBMIT"}'

# Read the current serializable snapshot.
curl http://localhost:8080/orders/order-123/snapshot \
  --json '{}'

# Read the machine definition (XState JSON) together with the current snapshot.
curl http://localhost:8080/orders/order-123/describe \
  --json '{}'

# Wait at most 30 seconds for a durable context marker to exist.
curl http://localhost:8080/orders/order-123/waitFor \
  --json '{"condition":"/milestones/confirmed","timeout":30000}'
```

You can also use a generated Restate client or the TypeScript SDK client. The
exported `MachineVirtualObject<typeof machine>` type describes the handler
surface, while `EventFrom` and `InputFrom` flow from the XState machine into
`send` and `create`.

`send` completes after the event's macrostep has been computed, persisted, and
its resulting effects have been dispatched. Invoked promise actors and child
machines continue asynchronously and report their results through later events.

## XState v6 schemas and runtime ingress validation

XState v6 machine `schemas` can contain runtime
[Standard Schema](https://standardschema.dev/) validators and remain available
on the constructed machine. This is different from a type-only declaration:
the integration can read those v6 schemas and reuse them as Restate handler
serdes. There is no second Restate-specific schema configuration to keep in
sync.

The current integration consumes two entries:

| XState v6 entry  | Restate boundary                                                       |
| ---------------- | ---------------------------------------------------------------------- |
| `schemas.input`  | Validates/coerces `create` input and describes it in service discovery |
| `schemas.events` | Validates/coerces `send`; describes `send` discovery                   |

Other entries, such as `schemas.context`, remain XState concerns; this
integration does not turn them into public handler serdes. In particular, an
input schema validates what enters `create`; it does not continuously validate
machine context after every transition. Context must independently remain
serializable.

TypeScript types disappear at runtime, while Restate ingress, generated clients,
and other services can all supply untrusted JSON. Use a real schema library
(Zod 4, Valibot, ArkType, …) so the public boundary is actually checked — and,
for libraries that implement the Standard JSON Schema extension (Zod 4 does),
published to the service's discovery manifest:

```ts
import { z } from "zod";

const machine = setup({
  schemas: {
    input: z.object({ accountId: z.string().uuid() }),
    events: {
      DEPOSIT: z.object({ amount: z.coerce.number().positive() }),
      CLOSE: z.object({}),
    },
  },
}).createMachine({
  // ...
});

createMachineObject("accounts", machine); // serdes derived from `schemas`
```

With real schemas in place:

- `create` validates and coerces machine input before initialization;
- `send` validates and coerces the public event before state mutation;
- the input and event JSON Schemas appear in the discovery manifest; and
- validation failures are terminal status 400 errors.

Three rules shape how `schemas` map to the boundary:

- **A v6 schema may still be type-only.** `types<T>()` supplies TypeScript
  information but performs no meaningful runtime validation and carries no JSON
  Schema. The integration therefore treats it as "no runtime validator." A
  type-only `input` is absent from discovery; use a real Standard Schema at any
  boundary you want checked or published.
- **`schemas.events` becomes one discriminated schema.** XState stores a payload
  schema per event type, without the `type` field. The integration adapts the map
  into a single Standard Schema that checks `type` names a declared event,
  validates the payload against that event's schema, reattaches `type` to the
  (possibly coerced) result, and composes the per-event JSON Schemas into a
  discriminated `anyOf` for discovery. An unknown event type is rejected.
- **`send` always advertises an event envelope.** When a machine declares no
  real event schema (no events, or only `types<T>()`), `send` falls back to a
  generic `{ type, ...payload }` schema: it accepts any object with a string
  `type` and publishes that envelope to discovery. The reserved `xstate.*`
  namespace is still rejected.

When porting a v5 machine, moving a TypeScript declaration into v6
`schemas` with `types<T>()` improves typing but does not add runtime validation.
Replace the public `input` and event entries with real Standard Schemas when you
want Restate ingress validation, coercion, and discovery metadata.

Schemas may transform input, and the machine receives the parsed output. Keep
validation synchronous: Restate handler deserialization is synchronous, so an
asynchronous validator is rejected rather than awaited. Also reserve the
`xstate.*` event namespace for the integration; the public `send` handler rejects
it even when no schema is configured.

Do not pass a bare JSON Schema as if it were a validator: schema metadata alone
does not prove a value was checked at runtime. If your library exposes a Standard
Schema adapter (Zod, Valibot, ArkType, TypeBox via an adapter, …), use that.

## Modeling durable workflows

### Think in durable checkpoints

The durable unit is a complete XState macrostep. One call applies an external
event and lets immediate `raise` events, `always` transitions, guards, and
`assign` expressions settle. The integration then stores the resulting state
value, context, status, output/error, and history before the handler completes.
Observers see that settled checkpoint, not each transient microstate visited on
the way to it.

Checkpointing is automatic for initial transitions and for transitions caused
by public events, delayed events, child messages, and actor results. Restate
also journals the abstract `Step` and the operations used to commit its effects,
so a replay does not require an in-memory XState actor to have survived. Do not
add manual persistence calls around `assign`; make the next durable state and
context the result of the transition.

A checkpoint does not preserve arbitrary local variables or a suspended
JavaScript stack. Progress that must survive should be represented as machine
state/context, or as journaled operations inside a `fromHandler` actor.

### Keep transition logic pure

Treat these parts of a machine as pure functions:

- context initializers;
- guards;
- `assign` expressions;
- event and actor-input mappers; and
- output expressions.

They should compute values, not perform network calls, write files, send email,
or mutate process-global state. Model external work as an invoked or spawned
promise actor instead.

Although the resulting `Step` is journaled for replay, pure and deterministic
transition logic remains easier to test, reason about, and migrate. Use
`ctx.date`, `ctx.rand`, or a `ctx.run` result inside a `fromHandler` actor when a
workflow decision needs time, randomness, or I/O.

### Persist only serializable data

Treat machine context as a durable record, not as an in-memory object graph.
Context, events, actor input/output, errors, and machine output all cross a JSON
serialization boundary. Store plain data:

- objects, arrays, strings, numbers, booleans, and `null`;
- explicit identifiers instead of live service clients;
- timestamps instead of `Date` instances; and
- plain error data instead of relying on an `Error` prototype.

Do not store `Date`, `Map`, `Set`, `BigInt`, functions, class instances, sockets,
database handles, or arbitrary XState actor references in context. Convert them
to explicit JSON-safe representations first. Actor references created by
supported `spawn` patterns are reconstructed only for routing; they are not
general serializable application data.

Only two kinds of actor reference stay routable after they are persisted in
context: a reference to one of the instance's own children, and its own
`self`. A reference received from another instance (for example a child
passing up a reference to its own child) is never routed: a `sendTo` to it is
dropped, even if its id matches a local child's.

Runtime ingress schemas do not enforce this invariant: they validate public
input/events, while later transitions and actor outputs can still put an
unserializable value into context. Keep context types JSON-shaped and test
snapshot round trips for important machines.

### Make illegal states hard to express

Use discriminated event unions and narrow context types. Give every machine a
stable, explicit, unique `id`. Use explicit invoke or spawn IDs when later
actions address or stop a child.

```ts
type PaymentEvent =
  { type: "AUTHORIZE"; amount: number } | { type: "DECLINE"; reason: string };
```

The root and every reachable child machine must have a unique machine `id`.
`createMachineObject` rejects distinct machine definitions that reuse an ID,
because persisted child records resolve their logic by that ID.

## Promise actors and external effects

The integration provides two actor factories — `fromPromise` (ctx-less) and
`fromHandler` (ctx-aware) — and also supports ordinary XState promise logic such
as `createAsyncLogic`. All of them run out-of-band in the ingress-private
`executeActor` handler and report back to the machine as `onDone` / `onError`.
`fromPromise` and ordinary XState actors use one runtime-managed `ctx.run`;
`fromHandler` receives the Restate `ctx` and defines its own journal boundaries.

Actor work runs in a shared internal handler and does **not** hold the machine's
exclusive transition lock. The machine can accept other events while an actor
is running, and independent actors can overlap. Stopping an actor removes its
durable execution generation; it does not forcibly cancel user code already in
flight, but any late completion is ignored. The transition that starts an actor
is one checkpoint; its eventual `onDone` or `onError` transition is another.

### Which actor should I choose?

| Choice                            | Creator receives | Retry behavior                                      | Pick it when                                                          |
| --------------------------------- | ---------------- | --------------------------------------------------- | --------------------------------------------------------------------- |
| `fromPromise(creator)`            | `{ input }`      | Rejection goes directly to `onError`                | Failure on the first attempt is a modeled workflow outcome            |
| `fromPromise(creator, { retry })` | `{ input }`      | Non-terminal failures retry under the given policy  | One self-contained operation needs transient-failure retries          |
| `fromHandler(creator)`            | `{ input, ctx }` | Non-terminal failure retries the handler invocation | The actor needs Restate clients or several separately journaled steps |
| XState `createAsyncLogic`         | XState arguments | Rejection goes directly to `onError`                | Existing compatible logic needs neither `ctx` nor a retry policy      |

For a single ctx-less I/O operation, prefer `fromPromise` with an explicit,
bounded retry policy. Choose `fromHandler` when the workflow needs Restate
primitives such as service/object calls, durable time/randomness, awakeables, or
multiple named `ctx.run` boundaries. Use bare `fromPromise` when retrying would
be incorrect and the machine should handle the first failure immediately.

### `fromPromise` (ctx-less)

The creator receives only `{ input }`. Its outcome is recorded inside one
`ctx.run`, so replay uses the journaled outcome instead of invoking a completed
run again. Retry is **opt-in and off by default**: for a bare
`fromPromise(creator)`, the runtime captures a rejection as the run's result and
routes it to `onError`; the rejection is not presented to `ctx.run` as a
retryable failure.

```ts
import { fromPromise } from "./src";

// Fail-fast: no application-level retry.
const chargeCard = fromPromise<Receipt, ChargeInput>(async ({ input }) => {
  return charge(input);
});

// Opt into retries with { retry }: `true` uses Restate's default policy; an
// object bounds attempts/backoff. A transient rejection is then retried by
// ctx.run; a TerminalError still fails without retrying, and exhausting the
// policy routes to onError.
const chargeCardRetried = fromPromise<Receipt, ChargeInput>(
  async ({ input }) => charge(input),
  { retry: { maxRetryAttempts: 5, initialRetryInterval: 200 } },
);
```

Retries happen inside the same actor execution. The machine does not observe
the intermediate failures; it receives `onDone` after a successful attempt or
`onError` after a terminal failure or exhausted policy. Since retrying can call
the external system more than once, pass a stable idempotency key in the actor
input whenever the operation is not naturally idempotent.

### `fromHandler` (ctx-aware)

```ts
import { fromHandler } from "./src";

const reserve = fromHandler<Reservation, ReserveInput>(
  async ({ input, ctx }) => {
    return ctx.run("reserve", () => reserveInventory(input));
  },
);
```

The creator receives `{ input, ctx }`. It runs directly — not wrapped in
`ctx.run`, which would be illegal nested journaling — so it must journal its own
non-Restate side effects with `ctx.run`, and may use Restate-native clients from
`ctx` directly. Because there is no outer run, the creator may issue multiple
sequential `ctx.run` calls; do not call Restate context operations from inside a
`ctx.run` callback. A `TerminalError` routes to `onError`; any other error is
rethrown so Restate retries the whole invocation under its default policy.
On replay, completed journal entries are reused and execution resumes at the
next operation, so keep journaled operation order and names stable for the life
of an invocation.
Follow the Restate SDK's idempotency guidance: a process can fail after an
external system accepts a request but before its result is durably recorded.

### Error behavior at a glance

| Actor kind                  | Returns  | Throws `TerminalError` | Throws another error                  |
| --------------------------- | -------- | ---------------------- | ------------------------------------- |
| `fromPromise` (no `retry`)  | `onDone` | `onError`              | `onError` (no retry)                  |
| `fromPromise` (`{ retry }`) | `onDone` | `onError`              | Retried by `ctx.run`; then `onError`  |
| `fromHandler`               | `onDone` | `onError`              | Rethrown; Restate retries the handler |
| XState `createAsyncLogic`   | `onDone` | `onError`              | `onError` (no retry)                  |

Use a `TerminalError` for a permanent business or input failure that retrying
cannot fix. Throw an ordinary error for a transient operational failure only
when you passed `{ retry }` or you are in a `fromHandler`.

### XState `createAsyncLogic`

Ordinary XState v6 promise actors created with `createAsyncLogic` remain
supported and receive no Restate context. They run through the XState actor
lifecycle but still inside `ctx.run`, so their result is journaled for replay.
Any rejection is normalized to `onError` with the original `{ name, message }`
preserved; it is not retried — behaviourally the same as a bare `fromPromise`.
Prefer this library's `fromPromise` (so you can add `{ retry }`) or `fromHandler`
whenever the work can fail transiently. `createAsyncLogic` actors also receive
`{ input, signal, self, system, emit }`, but only `input` is meaningful here —
the rest are no-ops in the stateless-between-requests model.

### Concurrent actors

Multiple invokes emitted by the same transition are dispatched through a
shared internal Restate handler and may run concurrently. Each completion is
sent back through the exclusive `actorDone` or `actorError` handler. Object
exclusivity serializes those results and applies them one at a time.

Do not depend on completion order unless the state machine models that ordering
explicitly.

## Delays and cancellation

XState `after`, delayed `raise`, and delayed `sendTo` actions are translated to
Restate delayed calls. Restate owns the clock, so the Node.js process does not
need to remain alive while a timer is pending.

```ts
const machine = setup({
  // ...
}).createMachine({
  entry: ({ self }, enq) => {
    enq.sendTo(self, { type: "REMIND" }, { id: "reminder", delay: 60_000 });
  },
  on: {
    FINISH: (_, enq) => {
      enq.cancel("reminder");
    },
  },
});
```

XState keeps every pending timer in the machine snapshot, which the integration
persists. Cancelling (or leaving the state of an `after` transition) removes the
timer from the snapshot and the durable token for its delivery. Restate may
still deliver the already queued internal call, but the integration ignores a
superseded token, and XState ignores a timer that is no longer pending.

Useful details:

- an explicit delay of `0` is still scheduled;
- immediate `raise` is drained inside the current macrostep;
- delayed actions without an explicit ID are numbered by XState's persisted
  timer sequence, so they never collide; and
- use an explicit ID when you need to cancel or replace a particular delivery.

A cycle of eventless transitions or raised events fails the invocation with an
`InfiniteTransitionError` after 1000 microsteps. Set
`createMachine({ options: { maxIterations } })` to choose a different bound.

A transition that throws (a throwing guard or action, an infinite loop, or an
XState rejection such as stopping an actor that is not a child) fails the
invocation with a terminal error instead of being retried, because the same
computation would fail on every retry. Nothing from that step is committed and
the instance keeps accepting events. When the failing event was a delayed event
or an actor result, that delivery is consumed and not redelivered. XState
itself turns some failures, such as a throwing context factory, into an `error`
snapshot rather than a thrown error; those are committed like any other state.

To model a recurring timer, have the delivered event schedule its next delayed
self-event. Do not use `setInterval` or a callback actor.

## Waiting for progress

`waitFor` accepts completion or a context-relative RFC 6901 path:

```ts
type Condition = "done" | `/${string}`;
```

The request contains the condition and an optional timeout. Event delivery is
deliberately not part of this request:

```ts
await client.waitFor({
  condition: "/milestones/confirmed",
  timeout: 30_000,
});
```

`done` resolves when the snapshot status is `done`. A path condition is an
[RFC 6901 JSON Pointer](https://datatracker.ietf.org/doc/html/rfc6901) evaluated
relative to machine context. For example, `/milestones/confirmed` checks
`snapshot.context.milestones.confirmed`.

A context condition resolves when its path identifies any value. Falsy values
(`false`, `0`, `""`) and `null` count as present. Missing object members,
invalid array indices, and paths blocked by a primitive remain pending. Use
`~0` for a literal `~` and `~1` for a literal `/` in an object key.

Machine authors should leave progress markers in context for the remainder of
the machine incarnation. This makes a milestone observable even when the
caller starts waiting after the transition that produced it. If a terminal
snapshot does not contain the requested marker, the wait rejects because that
incarnation can no longer make it appear.

Event delivery stays separate from waiting. The shared `waitFor` handler calls
an exclusive `subscribe` handler that rechecks the latest snapshot before
storing the awakeable. Therefore either the transition runs first and
registration observes its marker, or registration runs first and the
transition settles the stored waiter.

`subscribe` is ingress-private and exists only as the exclusive registration
step used by `waitFor`, which creates and awaits the awakeable for callers.

A timed-out waiter unregisters its awakeable from durable state. Reset and
disposal reject and clear waiters belonging to the old machine incarnation.

## Child machines and messaging

An invoked or spawned state machine runs as a separate instance of the same
Restate virtual object definition. Its key is derived from the parent:

```text
parent key: order-123
child id:   payment
child key:  order-123::payment
```

Nested children extend the same pattern. The integration discovers child
machine definitions recursively from `setup({ actors })` and direct
`invoke.src` references.

Supported routing includes:

- `enq.sendTo(self, event)` for self-messaging;
- `enq.sendTo(children.<id>, event)` for a known child (also how `forwardTo` is
  expressed in v6);
- `enq.sendTo(parent, event)` from a child (v6's replacement for `sendParent`);
  and
- delayed `enq.sendTo(..., { delay })` for supported targets.

When an invoked child reaches `done` or `error`, it reports the appropriate
XState actor event to its parent exactly once. Exiting an invoke stops and
disposes its child instance. Re-entering it starts a fresh child under the same
derived key.

Choose child IDs as stable workflow-local identities. If two logical children
need independent lifecycles, they need distinct IDs.

## Snapshots, creation, and disposal

### Returned snapshot

The `snapshot` and `waitFor` handlers return a plain serializable projection:

```ts
interface ReturnedSnapshot {
  value: unknown;
  context: unknown;
  status: "active" | "done" | "error" | "stopped";
  output?: unknown;
  error?: unknown;
  tags: string[];
}
```

Tags are materialized as a sorted array. XState methods, live state nodes, and
actor internals are not returned.

### Describing a machine for visualization

The `describe` handler returns the machine definition together with the current
snapshot, so a visualizer can draw the machine and highlight its active
state(s):

```ts
interface MachineDescription {
  definition: MachineJSON; // XState's machineToJSON(machine)
  snapshot: ReturnedSnapshot;
}
```

The definition is XState's own JSON format (`MachineJSON`), so its exact shape
follows the pinned XState version. A child instance describes the child machine
it runs, not the root. The definition is built once per machine and cached, but
every call sends it in full: a visualizer that polls can call `describe` once
and then poll `snapshot`.

The definition is a faithful state tree, but not every edge is visible:

- A function transition (`on: { EV: ({ context }) => ... }`), the form
  conditional transitions take, is a `{ "@code": "<source>", "@lang": "ts" }`
  object without a readable `target`.
- An invoke whose `src` is inline promise logic (`src: fromPromise(...)`) is
  omitted together with its `onDone`/`onError` transitions. Invokes of named
  actors (`setup({ actors })`) and of child machines are kept.
- Actor logic and runtime schemas are omitted.

Inline functions (transition functions, entry/exit actions, context factories,
invoke inputs, `output`) appear as `@code` source text, so **`describe` exposes
that source text to anyone who can call the object's public ingress**. Named
`setup` implementations and promise actor bodies are not included. A definition
without inline functions can be revived with `machineFromJSON`; one with them
also needs an evaluator for the `@code` entries. XState's (experimental)
`getMachineSerializationDiagnostics(machine)` lists what a machine exports.

### Creation resets an instance

Calling `create(input)` initializes the root machine at that object key. Calling
`create` again is an intentional reset: it clears runtime bookkeeping and
replaces the machine snapshot with a new initial snapshot using the new input.
It is not a read-or-create no-op.

Use reset only after coordinating or quiescing the existing execution. Reset
does not cancel the underlying promise computation or send cleanup calls to
children whose routing records it clears. Actor completion reports and delayed
deliveries from the old run are generation/token guarded and become no-ops.
Final-state cleanup scheduled by the old run is guarded the same way and cannot
dispose the replacement instance.
Application events that were already routed by an old child are not
generation-scoped, however, and external side effects already performed cannot
be undone.

Calling `send`, `snapshot`, `describe`, or `waitFor` before `create` fails
with status 404.

### Final-state retention

By default, a completed snapshot remains available indefinitely. Configure
`finalStateTTL` in milliseconds to dispose it after completion:

```ts
createMachineObject("orders", orderMachine, {
  finalStateTTL: 24 * 60 * 60 * 1_000,
});
```

The TTL applies when `status === "done"`, including a machine that is final on
entry. It does not currently schedule cleanup for an `error` status. After
cleanup, public handlers fail with status 410. A later explicit `create` starts
a fresh instance and clears the disposed marker.

The value must be finite and non-negative. `0` requests immediate cleanup.

## Supported features and limitations

This table describes the behavior implemented and covered by tests in this
repository, not every feature available in XState itself.

| Pattern                                            | Status                 | Notes                                                         |
| -------------------------------------------------- | ---------------------- | ------------------------------------------------------------- |
| Compound and parallel states                       | Supported              | One full macrostep is persisted per event                     |
| Guards, `assign`, `always`, immediate `raise`      | Supported              | Resolved during pure transition computation                   |
| Final output and tags                              | Supported              | Exposed in returned snapshots                                 |
| Shallow and deep history                           | Supported              | State-node references are serialized as IDs                   |
| Promise `invoke` and `spawn`                       | Supported              | Out-of-band; actor kinds have distinct journaling/retry rules |
| Concurrent promise invokes                         | Supported              | Completion order is not guaranteed                            |
| Machine `invoke` and `spawn`                       | Supported              | Each child becomes its own keyed object instance              |
| `enq.sendTo` (self / child / parent)               | Supported targets only | Self, known child, and parent routing                         |
| `after`, delayed `enq.raise`, delayed `enq.sendTo` | Supported              | Implemented with Restate delayed calls                        |
| `enq.cancel(id)`                                   | Supported              | Uses a durable delivery token                                 |
| `enq.stop(ref)` / invoke exit                      | Supported              | Stopped by explicit stop or when the invoking state exits     |
| Condition-based `waitFor`                          | Integration feature    | Supports `done` and context-relative RFC 6901 paths           |
| Ingress validation from `machine.schemas`          | Integration feature    | Real schemas validate/coerce ingress and appear in discovery  |
| Repeated `create`                                  | Reset with caveat      | Stale actor results are ignored; effects are not undone       |
| Arbitrary executable XState actions (`enq(fn)`)    | **Not supported**      | Unknown/custom action effects are not executed                |
| Callback actors (`createCallbackLogic`)            | **Not supported**      | No long-lived in-process actor exists                         |
| Observable actors and other long-lived actor logic | Not guaranteed         | Only tested actor patterns should be relied upon              |
| Arbitrary actor-system addressing                  | **Not supported**      | Routing is limited to self, parent, and known children        |

The custom-action limitation is especially important. An arbitrary effect
enqueued as `enq(sendEmail)` may type-check in XState, but this integration does
not execute that custom action implementation (only the built-in `@xstate.*`
effects are interpreted). Put the operation in an invoked or spawned promise
actor so it becomes an explicit durable effect boundary.

Callback actors conflict with the stateless-between-requests architecture. For
push sources, either send events into the object from an external Restate
service or model polling/ticking as recurring delayed self-events.

## Testing applications

The design deliberately exposes a pure core and a thin Restate adapter. Use
both layers in application tests.

### 1. Test machine decisions as pure logic

Use XState's pure transition APIs or the integration's `initialStep` and
`resumeStep` functions internally to cover:

- every event/state decision table;
- guards and context updates;
- final output;
- emitted abstract effects; and
- snapshot JSON round-trips.

Pure tests should make up most of the suite because they are fast and isolate
modeling mistakes precisely.

### 2. Unit-test effect functions

Move business I/O behind small typed functions. Test the decision-free
function separately, then test the actor with a minimal fake context where
practical. At minimum, cover:

- success and output mapping;
- transient failure;
- `TerminalError` and `onError`;
- request idempotency behavior; and
- malformed responses from external dependencies.

### 3. Run the complete machine against Restate

The repository's E2E harness starts a real Restate testcontainer and creates a
typed object client. Each E2E suite runs twice:

- normal execution; and
- `alwaysReplay`, which forces replay at suspension points and exposes
  nondeterminism or incorrect journal use.

A representative test looks like:

```ts
import { expect, it } from "vitest";
import { describeE2E } from "./harness";

describeE2E("order workflow", (createActor) => {
  it("reserves and completes", async () => {
    using order = await createActor({
      machine: orderMachine,
      key: "order-123",
      input: { sku: "ABC-42", quantity: 2 },
    });

    const confirmed = order.waitFor("/milestones/confirmed");
    await order.send({ type: "SUBMIT" });

    await expect(confirmed).resolves.toMatchObject({
      status: "done",
      value: "confirmed",
    });
  });
});
```

Include E2E cases for the boundaries pure tests cannot prove:

- retry and terminal-error behavior;
- process/replay safety;
- concurrent actor completion;
- delayed delivery and cancellation;
- parent/child messaging and child re-entry;
- waiter registration races and timeouts;
- repeated `create`; and
- final-state cleanup.

### Repository commands

```sh
# Fast pure/unit suite; no Docker required.
pnpm test:unit

# Type-check production and test code, lint, format-check, then unit tests.
pnpm check

# Full Vitest suite, including Restate testcontainers. Requires Docker.
pnpm test

# Only the e2e suite (Restate testcontainers). Requires Docker.
pnpm test:e2e

# Complete pre-merge validation.
pnpm verify
```

When fixing a bug, first add the smallest pure regression test that reproduces
it. Add an E2E regression when the defect involves Restate state, replay,
concurrency, timers, awakeables, retries, or object-to-object delivery.

## Troubleshooting

### The machine never leaves an invoke state

Check which factory was used, whether the promise resolves, and whether its
`onDone`/`onError` transitions exist. An ordinary error is retried (rather than
sent to `onError`) for a `fromPromise` with `{ retry }` or a `fromHandler`; a
`fromPromise` without `{ retry }` and ordinary XState actors instead route any
error to `onError`.

### A named action did nothing

Arbitrary executable XState actions are not an effect mechanism in this
integration. Convert the action to an invoked/spawned promise actor, a supported
send, or a supported delayed event.

### A waiter missed a state

Waiters observe settled macrosteps. Attach a persistent tag to the stable state
that clients should observe. Do not depend on a tag that is entered and left by
immediate transitions in one macrostep.

### A cancelled delayed call still appears in Restate

This is expected. Cancellation invalidates the integration's durable token; it
does not remove Restate's already queued internal call. Delivery checks the
token and exits without sending the event.

### A child machine cannot be resolved

Give every machine a unique explicit `id`, and make the child reachable through
`setup({ actors })` or a direct `invoke.src` machine reference. Duplicate IDs
are rejected when the object definition is created.

### Behavior changed after upgrading XState

Restore the pinned version, then inspect action shapes and inert actor-scope
behavior before attempting the upgrade again. Run unit probes and the complete
normal/`alwaysReplay` E2E suite. See [Replay and determinism](#replay-and-determinism).

# Part II: Implementation guide

## Architecture

The integration has a pure XState-facing core and an effectful Restate-facing
shell:

```mermaid
flowchart TD
    Client["Restate client"] --> Handler["Virtual-object handler"]
    Handler --> Load["Load StoredState"]
    Load --> Compute["ctx.run: initialStep / resumeStep"]
    Compute --> Step["Step = state + snapshot + effects"]
    Step --> Persist["Persist next StoredState"]
    Step --> Effects["Execute abstract effects"]
    Effects --> Actor["Promise actor handler"]
    Effects --> Timer["Delayed self-call"]
    Effects --> Child["Child object instance"]
    Effects --> Message["Self / parent / child send"]
    Step --> Waiters["Settle condition waiters"]
    Actor --> ActorResult["actorDone / actorError"]
    Child --> ActorResult
    Timer --> DomainEvent["deliverEvent"]
    Message --> DomainEvent
    ActorResult --> Handler
    DomainEvent --> Handler
```

The dependency direction is intentional:

```text
src/xstate/*   knows XState and plain TypeScript data
src/restate/*  executes xstate effects using Restate
```

`src/xstate/interpret.ts` has no Restate import. It can be tested with ordinary
objects and machine definitions. `src/restate/effects.ts` does not decide state
transitions; it executes a closed `Effect` union.

## The pure transition core

The two entrypoints are:

```ts
initialStep(machine, { input, isChild }): Step

resumeStep(machine, {
  stored,
  event,
  isChild,
  knownChildIds,
  knownPromiseIds,
}): Step
```

Both return:

```ts
interface Step {
  nextState: StoredState;
  returned: ReturnedSnapshot;
  effects: Effect[];
}
```

The interpreter uses an inert XState actor scope to run the initial transition
or one macrostep. XState resolves guards, `assign`, `always`, and immediate
raises. The integration inspects the remaining executable XState actions and
maps recognized internal action types to its own discriminated `Effect` union:

```ts
type Effect =
  | { kind: "runPromise"; params: SpawnParams }
  | {
      kind: "startChild";
      childId: string;
      machineId: string;
      input: unknown;
    }
  | { kind: "stopChild"; childId: string }
  | { kind: "stopPromise"; actorId: string }
  | { kind: "send"; target: Target; event: AnyEventObject }
  | {
      kind: "scheduleSend";
      sendId: string;
      event: AnyEventObject;
      delay: number;
    }
  | { kind: "cancel"; sendId: string };
```

This is the central separation of pure logic from effects. Adding a new effect
requires an explicit type, interpreter mapping, Restate executor branch, and
tests at both boundaries.

XState drops live actor references when a snapshot is reconstructed. Before a
transition, the core reinjects inert stubs for known persisted child and promise
actor IDs. This prevents active actors from being restarted and lets `sendTo`
and `forwardTo` resolve child targets without trying to revive an in-memory
actor.

References persisted in context come back as XState's `{ "@actor": address }`
markers. (State persisted on XState `6.0.0-beta.1` used `{ $actor: address }`;
those markers are upgraded to the current form when the state is loaded.) A
marker is replaced with a child's stub only when its address is exactly that
child's address under this instance (`<machine id>/<child id>` for a root,
`#_parent/<machine id>/<child id>` for a child instance), and routes to `self`
when it is the instance's own address. Matching on the full
address, not the trailing id, keeps a reference from another instance from
being mistaken for, and sent to or stopped as, a same-named local child.

## Handler and commit lifecycle

`createMachineObject` builds a registry of the root and reachable child
machines, validates options, and returns a Restate virtual object.

The main event lifecycle is:

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Object handler
    participant R as Restate state/journal
    participant X as Pure XState core
    participant E as Effect executor

    C->>H: send(event)
    H->>R: validate and load state
    H->>R: ctx.run("event", compute)
    R->>X: resumeStep(machine, state, event)
    X-->>R: Step
    R-->>H: recorded Step
    H->>R: set nextState
    H->>E: execute effects in order
    H->>R: settle condition waiters
    H->>E: report terminal child state
    H->>E: optionally schedule final cleanup
    H-->>C: complete
```

`create` follows the same path using `initialStep`, after clearing runtime and
root/child identity metadata. `initChild` is the internal equivalent: it clears
runtime state, stores the child's machine ID and parent identity, then computes
that child machine's initial step.

The commit order is significant:

1. store the next snapshot;
2. execute effects in their emitted order;
3. settle waiters from the returned snapshot;
4. report terminal child status to the parent; and
5. schedule final-state cleanup if configured.

Object exclusivity serializes state mutation. Promise actors execute through a
shared ingress-private handler with lazy state enabled, allowing independent
invokes to overlap without giving them mutation access.

The public and internal protocols are intentionally separate:

- `send` accepts only public machine events, applies the derived event schema,
  and rejects the reserved `xstate.*` namespace;
- `deliverEvent` carries domain events produced by supported machine messaging
  effects without exposing them through public ingress; and
- `actorDone` and `actorError` carry the two finite actor result variants,
  including the execution ID needed for stale-result rejection.

Only `actorDone` and `actorError` construct XState lifecycle events. No generic
handler accepts a union of public domain events and actor-system result events.

## Persisted representation

Raw XState snapshots are not persisted. They contain methods, actor data, sets,
and live `StateNode` references. The integration stores only:

```ts
interface StoredState {
  value: unknown;
  context: unknown;
  status: SnapshotStatus;
  output?: unknown;
  error?: unknown;
  historyValue: Record<string, string[]>;
  timers?: StoredTimer[];
  nextTimerId?: number;
  stateInputs?: Record<string, unknown>;
  nextActorIds?: Record<string, number>;
}
```

History is the non-obvious part. XState represents history using live state-node
objects. `toStored` converts each node to its stable state-node ID;
`fromStored` looks those IDs up through `machine.getStateNodeById` before calling
`machine.resolveState`. This preserves shallow and deep history through JSON
serialization and process loss.

`resolveState` rebuilds only the configuration and context, so `fromStored`
restores the rest of what XState carries between transitions:

- `timers` and `nextTimerId`: pending delays and the sequence that numbers
  unnamed ones (see [Delayed delivery and cancellation](#delayed-delivery-and-cancellation)).
  A timer's target actor is stored as a routing `Target` and restored as the
  same stub ref the scope uses.
- `stateInputs`: the `input` each active state was entered with, which later
  transitions, exit actions, and final output read.
- `nextActorIds`: the per-source counters for generated child ids (`child:0`),
  so an id freed by a stopped child is never reissued to a new one.

`ReturnedSnapshot` is a separate boundary type. It adds sorted tags but omits
internal history and live XState structures.

## Effect execution

`executeEffects` loads the scheduled-delivery, child-routing, and active actor
generation maps once, walks the effect array in order, performs Restate
operations, and writes changed maps back. The exhaustive `switch` ends in an
`assertNever`, so TypeScript makes an unhandled new effect kind a compile-time
error.

Effects are deliberately descriptions, not closures. This keeps them
serializable and makes unit tests simple: a test can assert an exact effect
array without mocking Restate.

Target resolution is also data-driven:

```ts
type Target =
  { type: "self" } | { type: "child"; childId: string } | { type: "parent" };
```

The effectful layer resolves this target to a Restate object key from the
current handler identity and durable child map. A target that no longer exists
is dropped rather than sent to the wrong object.

## Promise actor execution

`fromPromise` and `fromHandler` return real XState promise actor logic so that
XState emits its normal spawn action. They also attach a tag (a `restate.actor`
sentinel plus a `kind` discriminant and the real creator) that lives in the
Restate layer, not the pure core. The placeholder XState promise must never be
started in the inert transition scope.

The pure layer emits `runPromise`, and the Restate layer dispatches the
ingress-private `executeActor` handler. `runActor` resolves named actor sources
from machine implementations, then dispatches by kind — one runner per kind:

- `promise`: a ctx-less `fromPromise`. Without a `retry` policy it shares a
  `runOnce` wrapper with ordinary XState actors — the body runs once inside
  `ctx.run` and a rejection is captured as the run's result (not rethrown), so
  `ctx.run` never retries an application error, while a genuine infrastructure
  crash is still retried. (`createAsyncLogic` and other ordinary actors reach
  `runOnce` the same way, differing only in the body: they go through XState
  `createActor`/`toPromise`, whereas a `fromPromise` calls its creator directly.)
  With a `retry` policy the body instead runs inside `ctx.run` under that
  `RetryPolicy`: a non-terminal rejection is retried; a `TerminalError` or an
  exhausted policy fails terminally.
- `handler`: run the creator directly with `{ input, ctx }` (no `ctx.run`
  wrapper — that would be illegal nested journaling); convert `TerminalError` to
  an error outcome and rethrow anything else so Restate retries the invocation.

All paths normalize errors to plain `{ name, message }` data before that error is
persisted or crosses an object boundary. A completed `ctx.run` outcome is
journaled and reused on replay; `handler` actors instead own the context and
journal their operations individually. Retry attempts and failures between an
external side effect and recording its outcome still require the usual
idempotency discipline.

Every promise start gets a durable random execution ID. The shared actor handler
returns its result to the same keyed object through one of two explicit,
ingress-private protocols:

```text
actorDone({ actorId, executionId, output })
actorError({ actorId, executionId, error })
```

The exclusive result handler consumes the ID only when it matches the current
generation, then constructs the corresponding XState lifecycle event inside the
integration. A result from a stopped, reset, or re-entered actor is stale and is
ignored. Public callers cannot inject these lifecycle events through `send`.

## Child-machine execution

At object-definition time, `buildRegistry` recursively visits:

- the root machine;
- machines in each machine's `sources.actors`; and
- machine objects referenced directly by `invoke.src`.

It indexes them by machine ID and rejects ambiguous duplicate IDs.

Starting a machine child:

1. derives `${parentKey}::${childId}`;
2. generates and records a new execution ID for the child ID;
3. records `{ key, machineId }` in the parent's child map;
4. sends `initChild` with that execution ID to the derived object key; and
5. records the child's `parentKey`, `invokeId`, and execution ID with its own
   state.

Updating the effect executor's working child map before later effects is
important: a subsequent effect in the same step can already route a message to
that child. The changed routing and generation maps are written to Restate state
before the handler completes.

On a terminal child snapshot, `reportTerminal` calls the parent's `actorDone` or
`actorError` handler with the child's execution ID. A durable `reported` flag
prevents duplicate terminal reports; the parent generation check rejects a late
report from a replaced child. Stopping a child removes its parent record and
sends the child an internal cleanup call.

## Delayed delivery and cancellation

A delayed send cannot be physically withdrawn from Restate's queue. The
integration therefore uses logical cancellation:

```text
scheduled[sendId] = { uuid, event }
```

Every delayed effect (`after`, state/actor timeouts, delayed `raise` and
`sendTo`) is a pending timer in XState's snapshot, identified by a timer key: its
explicit ID, else the sequence number XState assigns to an unnamed delay, else
its built-in timer event (such as `xstate.after` with its `stateId` and
`delay`). The `sendId` is that key in string form, and the scheduled event is an
`xstate.timer` event carrying the key, which is always delivered back to the
instance that scheduled it.

It schedules an internal `deliverScheduled({ sendId, uuid })` call. On delivery,
the handler reloads the record and proceeds only if both IDs still match. It
deletes the record and applies the `xstate.timer` event. XState then removes the
timer and either raises its event or emits an immediate `sendTo`, which is
routed like any other send. A timer to a child that has since stopped is
dropped at that point.

`cancel(sendId)` deletes the record. Scheduling a timer under the same key
replaces its UUID, making older deliveries stale. Even a delivery that slips
past the token check is harmless: XState ignores an `xstate.timer` event whose
timer is no longer pending.

This pattern makes cancellation deterministic without requiring an unsupported
queue-removal primitive.

## Waiting and subscriptions

`waitFor` is a shared handler so it can remain suspended without blocking the
object's exclusive event handlers. It:

1. validates `done` or a context-relative RFC 6901 path;
2. creates a Restate awakeable;
3. calls the exclusive `subscribe` handler to evaluate or store it; and
4. awaits the result, optionally with a timeout.

`subscribe` first checks the current snapshot. It immediately resolves a done
machine or an existing context marker, and rejects a condition that can no
longer be met. Otherwise it stores the awakeable ID under the condition.

Every committed step calls `settleSubscriptions`. It evaluates each distinct
condition once, settles all awakeables registered for a decided condition, and
removes that condition from durable state.

An awakeable rejection arrives as a Restate error with code 500. `waitFor`
translates that specific case to terminal status 412 so callers can distinguish
a condition that became impossible from a transient service failure.

On timeout, the shared handler calls an ingress-private exclusive `unsubscribe`
handler before returning the timeout. Reset and disposal reject every waiter
from the old machine incarnation before clearing its state.

## Replay and determinism

Restate may replay a handler after suspension or recovery. The integration
wraps transition computation in:

```ts
ctx.run("create", () => initialStep(...));
ctx.run("event", () => resumeStep(...));
```

The journal records the resulting `Step`, so replay uses the recorded value
instead of rerunning synchronous machine code for that journal entry. Restate
also journals state operations, sends, random UUID generation, awakeables, and
delays.

This is a safety boundary, not a reason to hide effects inside guards or
assignments. Keeping machine evaluation pure avoids surprising behavior during
fresh execution, test probes, migrations, and version upgrades.

The parent-aware inert XState scope and action decoding currently depend on
XState internal shapes. In particular, the integration recognizes XState's
internal action type strings and fabricates inert actor references for routing.
That is why XState is pinned to `6.0.0-beta.12` and each new prerelease is
validated before the lockfile advances.

For an XState upgrade:

1. inspect emitted action types and parameter shapes;
2. verify initial and transition scope behavior;
3. verify invoke/spawn behavior, including spawn inside `assign`;
4. verify actor-ref routing after snapshot rehydration;
5. run snapshot/history round-trip probes;
6. run all unit tests; and
7. run the E2E suite in both normal and forced-replay modes.

## Source map

| Module                                                 | Responsibility                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| [`src/index.ts`](src/index.ts)                         | Public exports                                                               |
| [`src/xstate/types.ts`](src/xstate/types.ts)           | Persisted, returned, step, target, and effect types                          |
| [`src/xstate/interpret.ts`](src/xstate/interpret.ts)   | Pure initial/resume steps and XState-action translation                      |
| [`src/xstate/scope.ts`](src/xstate/scope.ts)           | Inert and parent-aware XState execution scope                                |
| [`src/xstate/snapshot.ts`](src/xstate/snapshot.ts)     | Snapshot serialization, history rehydration, public projection               |
| [`src/xstate/registry.ts`](src/xstate/registry.ts)     | Reachable child-machine discovery and ID validation                          |
| [`src/xstate/conditions.ts`](src/xstate/conditions.ts) | Pure wait-path validation and existence evaluation                           |
| [`src/xstate/actors.ts`](src/xstate/actors.ts)         | Actor-source resolution and error/event helpers (pure)                       |
| [`src/restate/schemas.ts`](src/restate/schemas.ts)     | Derives ingress serdes (input + discriminated events) from `machine.schemas` |
| [`src/restate/contracts.ts`](src/restate/contracts.ts) | Pure Standard Schema parsing and public-event classification                 |
| [`src/restate/object.ts`](src/restate/object.ts)       | Virtual-object composition, handler/runtime classes, and transition pipeline |
| [`src/restate/effects.ts`](src/restate/effects.ts)     | Abstract-effect execution, waiter settlement, terminal reporting             |
| [`src/restate/state.ts`](src/restate/state.ts)         | Named accessors for all durable KV state                                     |
| [`src/restate/promise.ts`](src/restate/promise.ts)     | `fromPromise`/`fromHandler` factories, the actor tag, and `isRestateActor`   |
| [`src/restate/run-actor.ts`](src/restate/run-actor.ts) | Per-kind out-of-band actor execution and error/retry semantics               |
| [`src/restate/types.ts`](src/restate/types.ts)         | Restate handler, request, option, and child-record types                     |

## Contributor test strategy

The repository uses four confidence layers:

1. **Pure behavior tests** cover snapshots, wait conditions, registry discovery,
   action translation, routing, and exact `Step`/`Effect` values.
2. **Adapter unit tests** use narrow fake contexts to cover state-independent
   Restate dispatch, cancellation tokens, child maps, actor errors, and terminal
   reporting.
3. **E2E tests** run real virtual objects against Restate testcontainers.
4. **Forced-replay E2E tests** repeat every E2E scenario with
   `alwaysReplay: true`.

When implementing a feature, keep the same dependency direction:

- add or refine a discriminated pure type;
- compute it without Restate dependencies;
- execute it in the Restate shell;
- exhaustively handle the new union member;
- test the pure decision table;
- test the adapter call/state changes; and
- add E2E coverage for the durable behavior.

High-value invariants to preserve include:

- JSON round-trip does not change future transitions;
- deep history survives persistence;
- two unnamed delayed sends cannot collide;
- cancellation makes stale deliveries harmless;
- invalid input or events fail before state mutation;
- public callers cannot forge `xstate.*` lifecycle events;
- stale promise/child generations cannot complete a replacement actor;
- child start/stop/re-entry does not retain old state;
- a child terminal event is reported once;
- concurrent invokes cannot overwrite each other's context updates;
- subscription is established before an optional triggering event;
- a `fromPromise` with `{ retry }` and `fromHandler` actor errors retry, while a
  `fromPromise` without `{ retry }` and ordinary XState actor errors reach
  `onError`;
- terminal actor errors always reach `onError`; and
- every durable scenario behaves the same under forced replay.

# Appendix A: API reference

## Exports

| Export                 | Kind     | Purpose                                                                     |
| ---------------------- | -------- | --------------------------------------------------------------------------- |
| `createMachineObject`  | Function | Convert a root XState machine into a Restate object definition              |
| `fromPromise`          | Function | Ctx-less durable promise actor; fail-fast, or retryable via `{ retry }`     |
| `fromHandler`          | Function | Ctx-aware durable actor; creator receives `{ input, ctx }`                  |
| `PromiseCreator`       | Type     | `fromPromise` creator signature receiving `{ input }`                       |
| `HandlerCreator`       | Type     | `fromHandler` creator signature receiving `{ input, ctx }`                  |
| `FromPromiseOptions`   | Type     | `fromPromise` options (`retry?: boolean \| RetryPolicy`)                    |
| `RetryPolicy`          | Type     | `ctx.run` retry tuning (attempts, intervals, backoff)                       |
| `MachineObjectOptions` | Type     | Restate object options plus `finalStateTTL`                                 |
| `StandardSchema`       | Type     | Library-neutral runtime-schema interface (the shape `schemas` entries take) |
| `MachineVirtualObject` | Type     | Typed handler surface for SDK clients                                       |
| `WaitForRequest`       | Type     | `done`/RFC 6901 path condition and optional timeout                         |
| `Condition`            | Type     | `done` or a context-relative path beginning with `/`                        |
| `StoredState`          | Type     | Internal serializable snapshot representation                               |
| `ReturnedSnapshot`     | Type     | Public serializable snapshot projection                                     |
| `MachineDescription`   | Type     | `describe` result: XState JSON definition plus `ReturnedSnapshot`           |

## Public handlers

| Handler    | Request          | Result               | Notes                                                  |
| ---------- | ---------------- | -------------------- | ------------------------------------------------------ |
| `create`   | `InputFrom<M>`   | `void`               | Creates or resets the root instance                    |
| `send`     | `EventFrom<M>`   | `void`               | Commits one settled macrostep                          |
| `snapshot` | `{}`             | `ReturnedSnapshot`   | Requires an existing, non-disposed instance            |
| `describe` | `{}`             | `MachineDescription` | Definition + snapshot; same requirements as `snapshot` |
| `waitFor`  | `WaitForRequest` | `ReturnedSnapshot`   | Shared long-poll for completion or context existence   |

The object also contains ingress-private handlers named `deliverEvent`,
`actorDone`, `actorError`, `executeActor`, `deliverScheduled`, `initChild`,
`subscribe`, `unsubscribe`, `cleanupState`, and `cleanupFinalState`.
`deliverEvent` carries internally routed domain events;
`actorDone` and `actorError` are the finite actor lifecycle protocols. They are
implementation details and should not be called by application clients.

# Appendix B: Durable state keys

All KV access is centralized in [`src/restate/state.ts`](src/restate/state.ts).

| Key               | Value                           | Purpose                                                       |
| ----------------- | ------------------------------- | ------------------------------------------------------------- |
| `state`           | `StoredState`                   | Current serialized XState snapshot                            |
| `disposed`        | `boolean`                       | Marks an instance cleaned after final-state TTL or child stop |
| `subscriptions`   | condition → awakeable IDs       | Pending `waitFor`/`subscribe` registrations                   |
| `scheduled`       | send ID → delivery record       | Cancellation and stale-delivery guard                         |
| `children`        | child ID → `{ key, machineId }` | Durable child routing and lifecycle                           |
| `actorExecutions` | actor ID → execution ID         | Rejects stale promise and child completion reports            |
| `cleanupToken`    | cleanup execution ID            | Rejects final-state cleanup from an older instance            |
| `reported`        | `boolean`                       | Prevents duplicate terminal reports from a child              |
| `machineId`       | `string`                        | Selects child machine logic from the registry                 |
| `parentKey`       | `string`                        | Routes `enq.sendTo(parent, …)` and terminal reports           |
| `invokeId`        | `string`                        | Builds the parent's XState actor result event                 |
| `executionId`     | `string`                        | Identifies the current generation of a child instance         |

# Appendix C: Error reference

| Status/code | Meaning                                                                                        | Typical fix                                                       |
| ----------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 400         | Invalid input, event, or wait condition                                                        | Use `done` or a valid RFC 6901 path beginning with `/`            |
| 404         | No machine at this object key                                                                  | Call `create` before `send`, `snapshot`, `describe`, or `waitFor` |
| 410         | Instance was disposed                                                                          | Use a new key or explicitly call `create` to start fresh          |
| 412         | Wait condition became impossible                                                               | Handle completed/error outcome instead of retrying the condition  |
| 500         | Unknown persisted child machine ID, a machine `describe` cannot serialize, or internal failure | Check unique stable machine IDs and deployment compatibility      |

Configuration errors such as a negative, infinite, or `NaN`
`finalStateTTL` throw synchronously while creating the object definition.
