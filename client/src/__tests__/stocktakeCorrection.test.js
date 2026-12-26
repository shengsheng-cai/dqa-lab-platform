import { describe, it, expect } from "vitest";
import { describeStocktakeCorrection, invalidCountMessage, missingReasonMessage, stocktakeFailureHint } from "../utils/stocktakeCorrection";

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

describe("invalidCountMessage", () => {
  it("每一種沒填好的都寫出來", () => {
    expect(invalidCountMessage(["HDMI 2.1", "USB Desktop"]))
      .toBe("盤點數量必須是 0 以上的整數：HDMI 2.1、USB Desktop");
  });
});

describe("missingReasonMessage", () => {
  it("每一種缺原因的都寫出來", () => {
    expect(missingReasonMessage(["HDMI 2.1", "USB Desktop"]))
      .toBe("還沒填修改或刪除的原因：HDMI 2.1、USB Desktop");
  });
});

describe("stocktakeFailureHint", () => {
  it("伺服器有回錯誤：整批已退回，可以直接再送", () => {
    expect(stocktakeFailureHint({ response: { status: 409 } })).toBe("這次的變更全部沒有生效，修正後可以直接再送");
  });

  it("沒收到回應：可能已經存好了，不能說沒生效", () => {
    expect(stocktakeFailureHint(new Error("Network Error")))
      .toBe("沒有收到伺服器回應，可能已經存好了；請重新整理頁面，看盤點紀錄再決定要不要重送");
  });
});
