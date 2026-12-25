import { describe, expect, it } from "vitest";

import { isNonnegativeInteger, isPositiveInteger } from "../utils/validation";

describe("isNonnegativeInteger", () => {
  it.each([0, 3, "0", "12"])("accepts %p", (value) => {
    expect(isNonnegativeInteger(value)).toBe(true);
  });

  it.each([-1, "-1", 1.5, "1.5", "abc", undefined])("rejects %p", (value) => {
    expect(isNonnegativeInteger(value)).toBe(false);
  });

  // Number() 會把這幾種都變成 0：數量格清空後按儲存，庫存就成了 0
  it.each(["", " ", "   ", "\t", null])("沒填的 %j 不算數字", (value) => {
    expect(isNonnegativeInteger(value)).toBe(false);
  });
});

describe("isPositiveInteger", () => {
  it.each([1, 365, "1", "365", " 30 "])("accepts %j", (value) => {
    expect(isPositiveInteger(value)).toBe(true);
  });

  // "30天" 是重點：parseInt 會把它讀成 30
  it.each([0, "0", -5, "-5", "1.5", "abc", "30天", "", "   ", null, undefined])("rejects %j", (value) => {
    expect(isPositiveInteger(value)).toBe(false);
  });
});
