import { describe, expect, it } from "vitest";

import { parseMarkdownLine } from "../ai/markdownUtils";

describe("parseMarkdownLine", () => {
  it("認得出標題，行內記號留給畫面那一層處理", () => {
    expect(parseMarkdownLine("### **溫度**條件")).toEqual({ type: "h3", text: "**溫度**條件" });
    expect(parseMarkdownLine("## 摘要")).toEqual({ type: "h2", text: "摘要" });
  });

  it("第四層以下的標題照第三層畫，不會整串井號印出來", () => {
    expect(parseMarkdownLine("#### 備註")).toEqual({ type: "h3", text: "備註" });
  });

  it("縮排的清單認得出來，不會連星號一起印", () => {
    expect(parseMarkdownLine("   * 高溫 85°C")).toEqual({ type: "bullet", text: "高溫 85°C", nested: true });
    expect(parseMarkdownLine("*   低溫 -40°C")).toEqual({ type: "bullet", text: "低溫 -40°C", nested: false });
    expect(parseMarkdownLine("  - 濕度")).toEqual({ type: "bullet", text: "濕度", nested: true });
  });

  it("縮排的編號清單保留編號", () => {
    expect(parseMarkdownLine("  2. 保持 16 小時")).toEqual({ type: "number", num: "2", text: "保持 16 小時", nested: true });
  });

  it("小數開頭的行不是編號清單", () => {
    expect(parseMarkdownLine("85.0°C 保持 16 小時")).toEqual({ type: "p", text: "85.0°C 保持 16 小時" });
    expect(parseMarkdownLine("1.高溫測試")).toEqual({ type: "number", num: "1", text: "高溫測試", nested: false });
    expect(parseMarkdownLine("2、低溫測試")).toEqual({ type: "number", num: "2", text: "低溫測試", nested: false });
  });

  it("粗體開頭的行是一般段落，記號留給行內處理", () => {
    expect(parseMarkdownLine("**注意**：先預熱")).toEqual({ type: "p", text: "**注意**：先預熱" });
  });

  it("空行", () => {
    expect(parseMarkdownLine("   ")).toEqual({ type: "blank" });
  });
});
