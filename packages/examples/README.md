# examples

Runnable Restate services built on
[`@restatedev/xstate`](../xstate-transitions). Every example is an
XState **v6** pure-transition machine exposed as a durable Restate virtual
object, and all of them share one endpoint.

## Run

```sh
pnpm install
pnpm dev   # tsx watch ./src/index.ts — binds every example to one endpoint
docker run --net host --add-host=host.docker.internal:host-gateway restatedev/restate:latest
```

Register `http://localhost:9080` in the Restate UI (<http://localhost:9070>).
Ingress is at `http://localhost:8080`; each object is reachable at
`/{service}/{key}/{handler}` — `create`, `send`, `snapshot`, `describe`,
`waitFor`.

## The examples

Three are ports of upstream [XState examples](https://github.com/statelyai/xstate/tree/main/examples)
from v5 (`assign` / `actions` / named `delays`) to this integration's
pure-transition v6 style; the rest lean into `setup({ schemas })` typing.

| File          | Service    | Shows                                                                        |
| ------------- | ---------- | ---------------------------------------------------------------------------- |
| `greeting.ts` | `greeting` | Smallest shape: typed `input`, one async actor, `final` `output`.            |
| `auction.ts`  | `auction`  | Typed event payload + a durable `after` timer that closes bidding.           |
| `library.ts`  | `library`  | Typed events, `always` guards, nested compound state, a 2-week timer.        |
| `orders.ts`   | `orders`   | Schemas-first typing, `fromHandler`/`ctx.run`, `onError`, durable `waitFor`. |
| `example.ts`  | `payment`  | Payment confirmation: invoke → `always` branch → success/insufficient.       |

`src/index.ts` serves them all with `restate.serve({ services: [...] })`.
`src/visualize.ts` is not a service but a client of the `describe` handler; see
[Visualize a running machine](#visualize-a-running-machine).

## Try it

```sh
# Greeting: create runs the initial transition; snapshot reads the result.
curl http://localhost:8080/greeting/greet-1/create --json '{"person":{"name":"Jenny"}}'
curl http://localhost:8080/greeting/greet-1/snapshot --json '{}'

# Order: schemas give a typed event surface; wait for a durable context marker.
curl http://localhost:8080/orders/order-1/create --json '{"sku":"ABC-42","quantity":2}'
curl http://localhost:8080/orders/order-1/send   --json '{"type":"SUBMIT"}'
curl http://localhost:8080/orders/order-1/waitFor --json '{"condition":"/milestones/confirmed","timeout":30000}'

# Any instance: the machine's JSON definition together with its current snapshot.
curl http://localhost:8080/orders/order-1/describe --json '{}'

# Auction: bid, then read the winner after the bidding window closes.
curl http://localhost:8080/auction/car-1/create --json '{}'
curl http://localhost:8080/auction/car-1/send   --json '{"type":"CarBidEvent","bid":{"carId":"car-1","amount":4000,"bidder":{"id":"a","firstName":"Jane","lastName":"Doe"}}}'
```

## Visualize a running machine

The `describe` handler returns the machine's definition (XState's
`machineToJSON` format) together with the instance's current snapshot.
[`src/visualize.ts`](src/visualize.ts) fetches it through ingress and prints a
[Mermaid](https://mermaid.js.org) state diagram with the active state
highlighted:

```sh
curl http://localhost:8080/orders/order-2/create --json '{"sku":"ABC-42","quantity":2}'
pnpm --filter examples visualize orders order-2   # RESTATE_INGRESS overrides http://localhost:8080
```

```text
stateDiagram-v2
  [*] --> s1
  state "draft" as s1
  state "reserving" as s2
  state "confirmed" as s3
  s3 --> [*]
  state "cancelled" as s4
  s4 --> [*]
  state "failed" as s5
  s5 --> [*]
  s1 --> s2: SUBMIT
  s1 --> s4: CANCEL
  s2 --> s3: reserveInventory done
  s2 --> s5: reserveInventory error
  classDef active fill:#f4a261,stroke:#9c4f12,stroke-width:2px
  class s1 active
```

Paste the output into <https://mermaid.live> or a `mermaid` code block on GitHub.
Rendered, it looks like this:

```mermaid
stateDiagram-v2
  [*] --> s1
  state "draft" as s1
  state "reserving" as s2
  state "confirmed" as s3
  s3 --> [*]
  state "cancelled" as s4
  s4 --> [*]
  state "failed" as s5
  s5 --> [*]
  s1 --> s2: SUBMIT
  s1 --> s4: CANCEL
  s2 --> s3: reserveInventory done
  s2 --> s5: reserveInventory error
  classDef active fill:#f4a261,stroke:#9c4f12,stroke-width:2px
  class s1 active
```

`toMermaid(description)` is exported if you want to render elsewhere. Two things
to know when you build on `describe`:

- **Not every edge is in the definition.** A function transition
  (`on: { EV: ({ event }) => ({ target: "x" }) }`) is only source text; the
  script guesses its targets from `target: "..."` literals and labels those
  edges with `?` (try `payment` or `library`). An invoke of inline promise logic
  is left out with its `onDone`/`onError`; name the actor in `setup({ actors })`
  to keep it.
- **It exposes source.** Inline functions are returned as `@code` source text
  to anyone who can call the object through ingress.

A UI that redraws as the machine moves can call `describe` once and then poll
the cheaper `snapshot` handler. See "Describing a machine for visualization" in
the [MANUAL](../xstate-transitions/MANUAL.md).

## Schemas

Every example declares its `input`/`events` with [Zod](https://zod.dev) schemas,
so `create`/`send` are validated and their JSON Schemas appear in Restate
discovery. See the library [MANUAL](../xstate-transitions/MANUAL.md) for the full
authoring and runtime model, including how ingress validation is derived from a
machine's own `schemas`.
