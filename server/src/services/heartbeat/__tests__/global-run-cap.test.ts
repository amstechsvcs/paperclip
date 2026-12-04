import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../../middleware/logger.js", () => ({ logger: { warn } }));

import { GLOBAL_MAX_CONCURRENT_RUNS_CEILING, GLOBAL_MAX_CONCURRENT_RUNS_ENV, readGlobalMaxConcurrentRuns } from "../global-run-cap.js";

const withValue = (value: string | undefined) => ({ [GLOBAL_MAX_CONCURRENT_RUNS_ENV]: value });

describe("instance-wide run cap from the environment", () => {
  beforeEach(() => warn.mockClear());

  it("is off when the variable is unset or empty, without warning", () => {
    expect(readGlobalMaxConcurrentRuns({})).toBeNull();
    expect(readGlobalMaxConcurrentRuns(withValue(""))).toBeNull();
    expect(readGlobalMaxConcurrentRuns(withValue("  "))).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["abc", "0", "-3", "12.5", "1e3"])("ignores the invalid value %j with a single warning per distinct value", raw => {
    expect(readGlobalMaxConcurrentRuns(withValue(raw))).toBeNull();
    expect(readGlobalMaxConcurrentRuns(withValue(raw))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({ [GLOBAL_MAX_CONCURRENT_RUNS_ENV]: raw });
  });

  it("accepts a positive integer, trimming surrounding whitespace", () => {
    expect(readGlobalMaxConcurrentRuns(withValue("12"))).toBe(12);
    expect(readGlobalMaxConcurrentRuns(withValue("1"))).toBe(1);
    expect(readGlobalMaxConcurrentRuns(withValue(" 12 "))).toBe(12);
    expect(warn).not.toHaveBeenCalled();
  });

  it("clamps an absurd value to the ceiling", () => {
    expect(readGlobalMaxConcurrentRuns(withValue(String(GLOBAL_MAX_CONCURRENT_RUNS_CEILING)))).toBe(GLOBAL_MAX_CONCURRENT_RUNS_CEILING);
    expect(readGlobalMaxConcurrentRuns(withValue("99999"))).toBe(GLOBAL_MAX_CONCURRENT_RUNS_CEILING);
  });
});
