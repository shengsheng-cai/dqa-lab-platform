export function cleanText(text) {
  return text
    .replace(/```[\w]*\n?/g, "")
    .replace(/```/g, "")
    .trim();
}

/**
 * 判斷一行 Markdown 是哪一種區塊，並把區塊記號從文字裡拿掉。
 * 記號沒被認出來的行會當成一般段落原樣印出，使用者看到的就是一串星號。
 */
export function parseMarkdownLine(line) {
  const heading = line.match(/^(#{1,6}) (.*)$/);
  // 樣式只做到三層，更深的標題照第三層畫
  if (heading) return { type: `h${Math.min(heading[1].length, 3)}`, text: heading[2] };
  // 巢狀清單是縮排過的，所以記號前面允許空白；記號後面一定要有空白，才不會吃掉 **粗體** 開頭的行
  const bullet = line.match(/^(\s*)[-*]\s+(.*)$/);
  if (bullet) return { type: "bullet", text: bullet[2], nested: bullet[1].length > 0 };
  // 「.」後面緊接數字的是小數（85.0°C），不是編號
  const numbered = line.match(/^(\s*)(\d+)(?:\.(?!\d)|、)\s*(.*)$/);
  if (numbered) {
    return { type: "number", num: numbered[2], text: numbered[3], nested: numbered[1].length > 0 };
  }
  if (line.trim() === "") return { type: "blank" };
  return { type: "p", text: line };
}
