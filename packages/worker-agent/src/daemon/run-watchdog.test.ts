import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { RunWatchdog, type RunWatchdogOptions } from "./run-watchdog.js";

describe("RunWatchdog", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 }));
  afterEach(() => mock.timers.reset());

  function setup(overrides: Partial<RunWatchdogOptions> = {}): { watchdog: RunWatchdog; events: string[] } {
    const events: string[] = [];
    const watchdog = new RunWatchdog({
      budgetMs: 120_000,
      graceMs: 5_000,
      startedAt: Date.now(),
      isActive: () => true,
      isPaused: () => false,
      getTotalPausedMs: () => 0,
      onExpire: (reason) => events.push(`expire: ${reason}`),
      onEvict: (reason) => events.push(`evict: ${reason}`),
      ...overrides,
    });
    watchdog.start();
    return { watchdog, events };
  }

  it("expires at the budget, then evicts a run that is still active after the grace period", () => {
    const { watchdog, events } = setup();
    mock.timers.tick(119_999);
    assert.deepEqual(events, []);
    mock.timers.tick(1);
    assert.deepEqual(events, ["expire: Run exceeded its 2 minute watchdog limit"]);
    assert.equal(watchdog.evicted, false);
    mock.timers.tick(5_000);
    assert.equal(
      events[1],
      "evict: Run exceeded its 2 minute watchdog limit and did not stop within 5s of being aborted",
    );
    assert.equal(watchdog.evicted, true);
    assert.equal(watchdog.reason, "Run exceeded its 2 minute watchdog limit");
  });

  it("does not evict once cleared or once the run released its slot", () => {
    const cleared = setup();
    mock.timers.tick(120_000);
    cleared.watchdog.clear();
    mock.timers.tick(60_000);
    assert.equal(cleared.events.length, 1);
    assert.equal(cleared.watchdog.evicted, false);

    let active = true;
    const released = setup({ startedAt: Date.now(), isActive: () => active });
    mock.timers.tick(120_000);
    active = false;
    mock.timers.tick(60_000);
    assert.equal(released.events.length, 1);
    assert.equal(released.watchdog.evicted, false);
  });

  it("does not count paused time against the budget", () => {
    let paused = true;
    let pausedMs = 0;
    const { events } = setup({ isPaused: () => paused, getTotalPausedMs: () => pausedMs });
    mock.timers.tick(120_000);
    mock.timers.tick(30_000);
    assert.deepEqual(events, []);
    paused = false;
    pausedMs = 150_000;
    mock.timers.tick(30_000); // First check after resume: 30s of active time used so far.
    mock.timers.tick(89_999);
    assert.deepEqual(events, []);
    mock.timers.tick(1);
    assert.equal(events.length, 1);
  });
});
