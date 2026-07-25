import { describe, it, beforeEach } from "node:test";
import assert from "node:assert";
import request from "supertest";
import { eventLog } from "./events.js";
import { createApp } from "./index.js";
import {
  pauseState,
  servicesDisabled,
  servicesStore,
  settlementCounters,
  usageKey,
  usageStore,
} from "./store/state.js";

const app = createApp();

beforeEach(() => {
  eventLog.length = 0;
  pauseState.paused = false;
  servicesDisabled.clear();
  servicesStore.clear();
  usageStore.clear();
  settlementCounters.settledStroopsTotal = 0;
  settlementCounters.settlementsTotal = 0;
});

void describe("POST /api/v1/settle/bulk", () => {
  /**
   * Core behavior: drains all services for one agent, emits one event per
   * drained pair, does not touch other agents' accumulators.
   */
  void it("drains every outstanding service for one agent and emits events", async () => {
    servicesStore.set("svc-a", { priceStroops: 2 });
    servicesStore.set("svc-b", { priceStroops: 3 });
    servicesDisabled.add("svc-b");
    usageStore.set(usageKey("agent-a", "svc-a"), 4);
    usageStore.set(usageKey("agent-a", "svc-b"), 5);
    usageStore.set(usageKey("agent-a", "svc-unregistered"), 7);
    usageStore.set(usageKey("agent-b", "svc-a"), 6);

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-a" });

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, {
      agent: "agent-a",
      items: [
        { serviceId: "svc-a", requests: 4, priceStroops: 2, billedStroops: 8 },
        { serviceId: "svc-b", requests: 5, priceStroops: 3, billedStroops: 15 },
        {
          serviceId: "svc-unregistered",
          requests: 7,
          priceStroops: 0,
          billedStroops: 0,
        },
      ],
      totalBilledStroops: 23,
    });

    // Only the target agent's accumulators are drained.
    assert.strictEqual(usageStore.get(usageKey("agent-a", "svc-a")), 0);
    assert.strictEqual(usageStore.get(usageKey("agent-a", "svc-b")), 0);
    assert.strictEqual(usageStore.get(usageKey("agent-a", "svc-unregistered")), 0);
    // Cross-agent isolation: agent-b's accumulator is untouched.
    assert.strictEqual(usageStore.get(usageKey("agent-b", "svc-a")), 6);

    const settledEvents = eventLog.filter((event) => event.type === "usage.settled");
    assert.strictEqual(settledEvents.length, 3);
    assert.deepStrictEqual(
      settledEvents.map((event) => event.payload.serviceId),
      ["svc-a", "svc-b", "svc-unregistered"]
    );
  });

  /**
   * Empty-agent idempotency: calling bulk-settle for an agent with no usage
   * must return empty items and zero total without emitting any events.
   */
  void it("returns an empty idempotent response for an agent with no usage", async () => {
    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-empty" });

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, {
      agent: "agent-empty",
      items: [],
      totalBilledStroops: 0,
    });
    assert.strictEqual(eventLog.length, 0);
  });

  /**
   * Standard 400 validation: missing or empty agent field.
   */
  void it("rejects an invalid agent field with the standard envelope", async () => {
    const res = await request(app).post("/api/v1/settle/bulk").send({ agent: "" });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, "invalid_request");
    assert.ok(res.body.requestId);
  });

  /**
   * Pause guard: bulk settlement is a write and must be blocked when paused.
   */
  void it("is blocked by the pause guard because it is a write", async () => {
    pauseState.paused = true;

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-a" });

    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.body.error, "service_paused");
  });

  /**
   * Single-service agent: verify the totals and event payload are correct for
   * the simplest non-empty case.
   */
  void it("settles an agent with exactly one service and returns correct totals", async () => {
    servicesStore.set("svc-solo", { priceStroops: 10 });
    usageStore.set(usageKey("agent-solo", "svc-solo"), 3);

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-solo" });

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, {
      agent: "agent-solo",
      items: [
        { serviceId: "svc-solo", requests: 3, priceStroops: 10, billedStroops: 30 },
      ],
      totalBilledStroops: 30,
    });
    assert.strictEqual(usageStore.get(usageKey("agent-solo", "svc-solo")), 0);

    const events = eventLog.filter((e) => e.type === "usage.settled");
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0]?.payload.agent, "agent-solo");
    assert.strictEqual(events[0]?.payload.serviceId, "svc-solo");
    assert.strictEqual(events[0]?.payload.requests, 3);
    assert.strictEqual(events[0]?.payload.billedStroops, 30);
    assert.strictEqual(events[0]?.payload.bulk, true);
  });

  /**
   * Multi-service agent: totalBilledStroops must be the sum of all items'
   * billedStroops.
   */
  void it("sums billed stroops correctly across multiple services", async () => {
    servicesStore.set("svc-x", { priceStroops: 5 });
    servicesStore.set("svc-y", { priceStroops: 7 });
    servicesStore.set("svc-z", { priceStroops: 11 });
    usageStore.set(usageKey("agent-multi", "svc-x"), 2);   // 10
    usageStore.set(usageKey("agent-multi", "svc-y"), 3);   // 21
    usageStore.set(usageKey("agent-multi", "svc-z"), 4);   // 44

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-multi" });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.totalBilledStroops, 75);
    assert.strictEqual(res.body.items.length, 3);
  });

  /**
   * Cross-agent isolation: settling one agent must not affect another agent's
   * accumulators even when they share the same services.
   */
  void it("does not drain accumulators belonging to a different agent", async () => {
    servicesStore.set("svc-shared", { priceStroops: 4 });
    usageStore.set(usageKey("agent-target", "svc-shared"), 5);
    usageStore.set(usageKey("agent-other", "svc-shared"), 9);

    await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-target" });

    assert.strictEqual(usageStore.get(usageKey("agent-target", "svc-shared")), 0);
    assert.strictEqual(usageStore.get(usageKey("agent-other", "svc-shared")), 9);
  });

  /**
   * Unregistered-service drain: bulk settlement must price unregistered
   * services at zero and still drain the counter (not 404 and strand it).
   */
  void it("prices unregistered services at zero and drains their counter", async () => {
    usageStore.set(usageKey("agent-orphan", "svc-never-registered"), 12);

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-orphan" });

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.items, [
      {
        serviceId: "svc-never-registered",
        requests: 12,
        priceStroops: 0,
        billedStroops: 0,
      },
    ]);
    assert.strictEqual(res.body.totalBilledStroops, 0);
    assert.strictEqual(
      usageStore.get(usageKey("agent-orphan", "svc-never-registered")),
      0
    );
  });

  /**
   * Disabled service: disabled flag must not prevent settlement — the counter
   * is still drained at the registered price.
   */
  void it("settles a disabled service at its registered price", async () => {
    servicesStore.set("svc-disabled", { priceStroops: 6 });
    servicesDisabled.add("svc-disabled");
    usageStore.set(usageKey("agent-dis", "svc-disabled"), 3);

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-dis" });

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.items, [
      { serviceId: "svc-disabled", requests: 3, priceStroops: 6, billedStroops: 18 },
    ]);
    assert.strictEqual(usageStore.get(usageKey("agent-dis", "svc-disabled")), 0);
  });

  /**
   * Already-zero accumulators: if an agent has a recorded key whose counter is
   * already zero, the entry is included in the drain but contributes 0 to the
   * total and emits an event (consistent with single-settle behavior).
   */
  void it("includes already-zero accumulators in the drain without adding to total", async () => {
    servicesStore.set("svc-zero", { priceStroops: 10 });
    usageStore.set(usageKey("agent-zero", "svc-zero"), 0);

    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-zero" });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.items.length, 1);
    assert.strictEqual(res.body.items[0].requests, 0);
    assert.strictEqual(res.body.items[0].billedStroops, 0);
    assert.strictEqual(res.body.totalBilledStroops, 0);
  });

  /**
   * Settlement counters: each drained service must increment the global
   * settlementsTotal by 1, and settledStroopsTotal must grow by the billed
   * amount.
   */
  void it("increments settlement counters for each drained service", async () => {
    servicesStore.set("svc-cnt", { priceStroops: 8 });
    usageStore.set(usageKey("agent-cnt", "svc-cnt"), 5); // 40 stroops

    await request(app).post("/api/v1/settle/bulk").send({ agent: "agent-cnt" });

    assert.strictEqual(settlementCounters.settlementsTotal, 1);
    assert.strictEqual(settlementCounters.settledStroopsTotal, 40);
  });

  /**
   * Schema validation: missing agent field should return 400 from the
   * validateBody middleware, not from the route handler.
   */
  void it("returns 400 when agent field is absent from the request body", async () => {
    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ unexpected: "field" });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, "invalid_request");
    assert.ok(res.body.requestId);
  });

  /**
   * Schema validation: unknown extra fields must be rejected.
   */
  void it("rejects unknown fields in the request body", async () => {
    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .send({ agent: "agent-a", extraField: true });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, "invalid_request");
    assert.match(
      (res.body as { message: string }).message,
      /unexpected field: extraField/
    );
  });

  /**
   * Second call idempotency (via key): repeating the same bulk settle with the
   * same idempotency key returns the same cached response.
   */
  void it("returns the cached response on a repeated idempotency key", async () => {
    servicesStore.set("svc-idem", { priceStroops: 5 });
    usageStore.set(usageKey("agent-idem", "svc-idem"), 4);

    const first = await request(app)
      .post("/api/v1/settle/bulk")
      .set("X-Request-Id", "bulk-settle-idem-key")
      .set("Idempotency-Key", "bulk-settle-unique-001")
      .send({ agent: "agent-idem" });

    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.body.items.length, 1);

    // Restore usage so a non-idempotent second call would return a different result.
    usageStore.set(usageKey("agent-idem", "svc-idem"), 99);

    const second = await request(app)
      .post("/api/v1/settle/bulk")
      .set("X-Request-Id", "bulk-settle-idem-key-2")
      .set("Idempotency-Key", "bulk-settle-unique-001")
      .send({ agent: "agent-idem" });

    // Idempotency cache returns first response unchanged.
    assert.strictEqual(second.status, 200);
    assert.deepStrictEqual(second.body, first.body);
  });

  /**
   * Content-Type enforcement: bodies without application/json must get 415.
   */
  void it("returns 415 when Content-Type is not application/json", async () => {
    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .set("Content-Type", "text/plain")
      .send('{"agent":"agent-a"}');

    assert.strictEqual(res.status, 415);
    assert.strictEqual(res.body.error, "unsupported_media_type");
  });

  /**
   * Response shape: the requestId field must be echoed in error responses.
   */
  void it("echoes the request id in 400 error envelopes", async () => {
    const res = await request(app)
      .post("/api/v1/settle/bulk")
      .set("X-Request-Id", "test-echo-id")
      .send({ agent: "" });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.requestId, "test-echo-id");
  });
});
