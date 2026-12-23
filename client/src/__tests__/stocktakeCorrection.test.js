import { describe, it, expect } from "vitest";
import { describeStocktakeCorrection } from "../utils/stocktakeCorrection";

describe("describeStocktakeCorrection", () => {
  it("寫出庫存從幾變幾", () => {
    expect(describeStocktakeCorrection("USB Desktop", {
      stock_before: 9, stock_after: 10, recounted_later: false,
    })).toBe("USB Desktop 庫存 9 → 10");
  });

  it("後來又盤過的，說明只改紀錄、庫存沒動", () => {
    expect(describeStocktakeCorrection("USB Desktop", {
      stock_before: 8, stock_after: 8, recounted_later: true,
    })).toBe("USB Desktop 之後又盤過，只改紀錄，庫存維持 8");
  });
});
