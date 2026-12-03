/**
 * 中途打開頁面時，哪些自動步驟已經發生過（純邏輯，不碰 DOM）。
 *
 * 只看「現在在哪個相位」不夠：多循環測試會繞回升降溫，相位看起來像還沒停留過，
 * 其實前幾圈早就做完了。以前就是這樣，跑完三圈的測試在降溫途中打開，低溫停留
 * 沒打勾，後面的中期循環檢查卻打勾了。所以做完一圈以上，停留那幾步一律算發生過。
 *
 * 低溫停留與循環過半只認圈數，不從「已經在回常溫」推論：提前結束測試也會直接跳到
 * 回常溫，那時可能一圈都沒做完。這兩步只出現在雙溫測試，自然跑完時圈數一定是滿的。
 */

const AFTER_HIGH_DWELL = ["ramp_to_low2", "dwell_low"];
// 溫度曲線已經走完：回常溫途中，以及之後的常溫穩定 30 分鐘
const CURVE_FINISHED = ["ramp_to_ambient", "stabilize"];

/**
 * @param {object} p
 * @param {string} [p.phase]  設備的 sim_phase
 * @param {number} [p.cycle]  已經跑完幾圈（後端的 sim_cycle，不是正在跑第幾圈）
 * @param {number} [p.totalCycles]  總圈數
 * @param {boolean} [p.dwellHalfFired]  這一段停留過半了沒；停留一結束後端就會清掉
 * @returns {Set<string>} 已經發生過的 auto_trigger
 */
export function reachedTriggers({ phase, cycle = 0, totalCycles = 1, dwellHalfFired = false }) {
  const reached = new Set();
  if (!phase || phase === "idle") return reached;

  const finished = CURVE_FINISHED.includes(phase);
  const cycleDone = cycle >= 1;
  const highDwellDone = finished || cycleDone || AFTER_HIGH_DWELL.includes(phase);

  reached.add("first_ramp");
  if (highDwellDone || phase === "dwell_high") reached.add("first_dwell");
  if (cycleDone || phase === "dwell_low") reached.add("second_dwell");
  if (highDwellDone || dwellHalfFired) reached.add("dwell_half");
  if (cycle >= Math.ceil(totalCycles / 2)) reached.add("cycle_half");
  if (finished) reached.add("complete");
  return reached;
}
