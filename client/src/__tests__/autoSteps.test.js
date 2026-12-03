import { describe, expect, it } from "vitest";

import { reachedTriggers } from "../utils/autoSteps";

const reached = (p) => [...reachedTriggers(p)].sort();
const ALL = ["complete", "cycle_half", "dwell_half", "first_dwell", "first_ramp", "second_dwell"];

describe("reachedTriggers", () => {
  // 這支測試的主要目的：以前跑完三圈、正在降溫時打開頁面，低溫停留沒打勾，中期循環檢查卻有
  it("跑完三圈後在降溫途中，高低溫停留都算做過", () => {
    expect(reached({ phase: "ramp_to_low2", cycle: 3, totalCycles: 5 })).toEqual(
      ["cycle_half", "dwell_half", "first_dwell", "first_ramp", "second_dwell"],
    );
  });

  it.each(["ramp_to_high", "dwell_high", "ramp_to_low2", "dwell_low"])(
    "做完一圈之後不管在哪個相位（%s），高低溫停留都算做過，但還沒過半", (phase) => {
      expect(reached({ phase, cycle: 1, totalCycles: 5 })).toEqual(
        ["dwell_half", "first_dwell", "first_ramp", "second_dwell"],
      );
    });

  it.each([
    ["ramp_to_low", ["first_ramp"]],
    ["ramp_to_high", ["first_ramp"]],
    ["dwell_high", ["first_dwell", "first_ramp"]],
    ["ramp_to_low2", ["dwell_half", "first_dwell", "first_ramp"]],
    ["dwell_low", ["dwell_half", "first_dwell", "first_ramp", "second_dwell"]],
  ])("第一圈還沒做完時照相位算（%s），沒做到的不得先打勾", (phase, expected) => {
    expect(reached({ phase, cycle: 0, totalCycles: 5 })).toEqual(expected);
  });

  it("循環過半照圈數算，單數圈無條件進位", () => {
    const half = (cycle) => reachedTriggers({ phase: "dwell_high", cycle, totalCycles: 5 }).has("cycle_half");
    expect([half(2), half(3)]).toEqual([false, true]);
  });

  it("停留過半的旗標還亮著時算做過", () => {
    expect(reached({ phase: "dwell_high", dwellHalfFired: true })).toEqual(
      ["dwell_half", "first_dwell", "first_ramp"],
    );
  });

  // 常溫穩定有 30 分鐘，以前這段打開單溫測試只剩第一步有勾
  it.each(["ramp_to_ambient", "stabilize"])("單溫測試曲線走完之後（%s），停留與完成都算做過", (phase) => {
    expect(reached({ phase, cycle: 0, totalCycles: 1 })).toEqual(
      ["complete", "dwell_half", "first_dwell", "first_ramp"],
    );
  });

  it.each(["ramp_to_ambient", "stabilize"])("循環測試跑滿圈數之後（%s）全部算做過", (phase) => {
    expect(reached({ phase, cycle: 5, totalCycles: 5 })).toEqual(ALL);
  });

  // 提前結束測試會直接跳到回常溫；沒做的循環檢查不得跟著存成已完成
  it.each(["ramp_to_ambient", "stabilize"])("第一圈就提前結束（%s），低溫停留與循環過半不算做過", (phase) => {
    const triggers = reachedTriggers({ phase, cycle: 0, totalCycles: 5 });
    expect(triggers.has("second_dwell")).toBe(false);
    expect(triggers.has("cycle_half")).toBe(false);
  });

  it.each([undefined, "", "idle"])("還沒開始（%s）時什麼都不算", (phase) => {
    expect(reached({ phase, cycle: 0, totalCycles: 5 })).toEqual([]);
  });
});
