"use strict";

// 1.3.104: stage-edge trims of V8's freed-page pool on a small host.
const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const trim = require("../netlify/lib/heap-trim");
const stageClock = require("../netlify/lib/stage-clock");

const MB = 1024 * 1024;

function fake(rssMb) {
  const st = { calls: [], rss: rssMb * MB, t: 10000 };
  st.deps = {
    rss: () => st.rss,
    now: () => st.t,
    gc: (opts) => {
      st.calls.push(opts);
      st.rss -= 100 * MB;
    },
  };
  return st;
}

describe("heap pool trim (1.3.104)", () => {
  afterEach(() => {
    trim.setDepsForTests(null);
    delete process.env.OPENCLUTTER_LOW_MEMORY;
    delete process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE;
  });

  it("never trims on a roomy host (Fly, benches)", async () => {
    process.env.OPENCLUTTER_LOW_MEMORY = "0";
    const st = fake(900);
    trim.setDepsForTests(st.deps);
    await trim.withHeapTrim(async () => {
      assert.equal(trim.trimHeapPool(), 0);
      assert.equal(trim.trimHeapPool(true), 0);
    });
    assert.equal(st.calls.length, 0);
  });

  it("never trims outside a background export, even on a small host", () => {
    process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE = "1024";
    const st = fake(900);
    trim.setDepsForTests(st.deps);
    assert.equal(trim.trimHeapPool(), 0);
    assert.equal(st.calls.length, 0);
  });

  it("trims with a memory-reducing GC inside a background export on a small host", async () => {
    process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE = "1024";
    const st = fake(900);
    trim.setDepsForTests(st.deps);
    const out = await trim.withHeapTrim(async () => trim.trimHeapPool());
    assert.equal(out, 100);
    assert.deepEqual(st.calls, [{ type: "major", execution: "sync", flavor: "last-resort" }]);
    assert.deepEqual(trim.trimStats(), { trims: 1, trimMs: 0, freedMb: 100 });
  });

  it("waits MIN_GAP_MS between trims and skips a small process", async () => {
    process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE = "1024";
    const st = fake(900);
    trim.setDepsForTests(st.deps);
    await trim.withHeapTrim(async () => {
      trim.trimHeapPool();
      st.t += trim.MIN_GAP_MS - 1;
      assert.equal(trim.trimHeapPool(), 0);
      st.t += 1;
      assert.equal(trim.trimHeapPool(), 100);
      st.t += trim.MIN_GAP_MS;
      st.rss = 200 * MB;
      assert.equal(trim.trimHeapPool(), 0);
    });
    assert.equal(st.calls.length, 2);
  });

  it("stage-clock source and substage lines trim at their edges", async () => {
    process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE = "1024";
    const st = fake(900);
    trim.setDepsForTests(st.deps);
    const write = process.stderr.write;
    process.stderr.write = () => true;
    try {
      await trim.withHeapTrim(async () => {
        await stageClock.timeSource("probe", async () => {
          st.t += trim.MIN_GAP_MS;
        });
      });
    } finally {
      process.stderr.write = write;
    }
    assert.equal(st.calls.length, 2);
  });

  it("the real process GC is reachable without --expose-gc", () => {
    process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE = "1024";
    return trim.withHeapTrim(async () => {
      assert.ok(trim.trimHeapPool(true) >= 0);
      assert.equal(trim.trimStats().trims, 1);
    });
  });
});
