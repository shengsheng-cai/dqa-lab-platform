/**
 * 更正一筆舊盤點之後，用一句話講出庫存有沒有動。
 * 更正只補差額，庫存不一定等於剛才填的數字；後來又盤過的更是完全不動。
 * 只說「已更新」的話，人會以為庫存就是剛才填的那個數字。
 *
 * @param {string} label 治具名稱
 * @param {{stock_before: number, stock_after: number, recounted_later: boolean}} result 後端回的更正結果
 */
export function describeStocktakeCorrection(label, result) {
  if (result.recounted_later) return `${label} 之後又盤過，只改紀錄，庫存維持 ${result.stock_after}`;
  return `${label} 庫存 ${result.stock_before} → ${result.stock_after}`;
}

/**
 * 盤點數量沒填好時，說出是哪幾種治具。月盤點與批次編輯共用。
 *
 * @param {string[]} labels 沒填好的治具名稱
 */
export function invalidCountMessage(labels) {
  return `盤點數量必須是 0 以上的整數：${labels.join("、")}`;
}

/**
 * 改了數字或要刪除卻沒填原因時，說出是哪幾種治具。
 * 篩選會把沒填的那一列藏起來，只說「有欄位沒填」的話找不到是哪一筆。
 *
 * @param {string[]} labels 缺原因的治具名稱
 */
export function missingReasonMessage(labels) {
  return `還沒填修改或刪除的原因：${labels.join("、")}`;
}

/**
 * 盤點整批存檔失敗時，講清楚現在算存了還是沒存。
 * 伺服器有回錯誤就是整批退回；沒收到回應時可能已經存好、只是回應沒傳回來，
 * 這時說「沒有生效」會讓人再送一次而重複。畫面上的盤點紀錄也還是舊的，所以要請人重新整理再看。
 */
export function stocktakeFailureHint(e) {
  return e.response
    ? "這次的變更全部沒有生效，修正後可以直接再送"
    : "沒有收到伺服器回應，可能已經存好了；請重新整理頁面，看盤點紀錄再決定要不要重送";
}
