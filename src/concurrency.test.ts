import { describe, expect, it } from "vitest";
import { ConcurrencyPool } from "./concurrency.js";

describe("ConcurrencyPool", () => {
  it("runs tasks up to the concurrency limit", async () => {
    const pool = new ConcurrencyPool(2);
    const running: number[] = [];
    const maxConcurrent: number[] = [];

    const task = async (id: number) => {
      running.push(id);
      maxConcurrent.push(running.length);
      // Simulate async work
      await new Promise((r) => setTimeout(r, 20));
      running.splice(running.indexOf(id), 1);
      return id;
    };

    const results = await Promise.all([
      pool.submit(() => task(1)),
      pool.submit(() => task(2)),
      pool.submit(() => task(3)),
      pool.submit(() => task(4)),
    ]);

    expect(results).toEqual([1, 2, 3, 4]);
    // Should never have more than 2 running at once
    expect(Math.max(...maxConcurrent)).toBeLessThanOrEqual(2);
  });

  it("handles a pool of 1 (serial execution)", async () => {
    const pool = new ConcurrencyPool(1);
    const order: number[] = [];

    await Promise.all([
      pool.submit(async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 10));
      }),
      pool.submit(async () => {
        order.push(2);
        await new Promise((r) => setTimeout(r, 10));
      }),
      pool.submit(async () => {
        order.push(3);
      }),
    ]);

    expect(order).toEqual([1, 2, 3]);
  });

  it("propagates errors without blocking other tasks", async () => {
    const pool = new ConcurrencyPool(2);
    const results: Array<string | Error> = [];

    await Promise.all([
      pool
        .submit(async () => "ok-1")
        .then((r) => results.push(r))
        .catch((e) => results.push(e)),
      pool
        .submit(async () => {
          throw new Error("boom");
        })
        .catch((e: Error) => results.push(e)),
      pool
        .submit(async () => "ok-3")
        .then((r) => results.push(r))
        .catch((e) => results.push(e)),
    ]);

    expect(results).toHaveLength(3);
    expect(results.filter((r) => r === "ok-1" || r === "ok-3")).toHaveLength(2);
    expect(results.filter((r) => r instanceof Error)).toHaveLength(1);
  });
});
