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
