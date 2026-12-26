# 狀態機規則

## 設備狀態

```
IDLE → RUNNING ↔ PAUSED → FINISHING → IDLE
  │       └───────────────→ IDLE  （自然完成：回常溫後再穩定 30 分鐘）
  └──────────────→ EMERGENCY → FINISHING → IDLE
```

- 只有 IDLE 狀態的設備才能啟動新的 SOP
- FINISHING 完成後自動回到 IDLE
- 緊急停止（emergency_stop）可從任何非 EMERGENCY 狀態進入 EMERGENCY，觸發 LINE 推播
- EMERGENCY 需經正常停止進入 FINISHING，降回常溫後才回 IDLE
- **測試結束時，執行紀錄由後端存**（`device_state.end_execution`），跟狀態同一筆交易：啟動列寫上結束時間，
  再存一筆含步驟的結果，案件與開始時間抄啟動列。自然跑完、正常停止、取消／刪除／完成排程、
  緊急停止都走這一支，沒做到的步驟照實存成未完成。瀏覽器不送紀錄內容，也沒有新增紀錄的 API，不要加回去：
  以前由瀏覽器存，幾個人看著就存幾筆、沒人看就沒有，中途停止還會存成全部完成
- **測試還在跑也能先存結果拿報告**（`POST /api/devices/{id}/save-result`，設備頁的「儲存並下載報告」）：
  走 `advance(save_result=True)`，內容一樣由後端照自己記的寫，測試照常進行。步驟都做到、開始回常溫時會自己存一次，
  設備頁不用按就有下載可用。測試真的結束時更新同一筆，不多存
- **結果的操作人員印啟動測試時填過的人名**：在設備頁啟動的，那次填什麼就是什麼。由排程啟動時沒有地方填，啟動列記的是登入帳號（自動啟動的是「排程系統」），
  結果改用那個人最近一次填過的名字，自動啟動的看是誰確認那筆排程；沒填過就跟啟動列一樣（`_operator_name`）
- 停止的結束時間是按下的那一刻，降溫不算在內。啟動列已經有結束時間就代表結束過了，不會再動結果。
  要結束哪一筆一律看 `active_execution_id`，不得用「這台設備沒結束的那筆」去找
- RUNNING 的測試自然完成時，simulator 走完 `ramp_to_ambient` 回常溫、再經 `stabilize` 穩定 30 分鐘到 `done`，此時已在常溫，由 `advance(complete=True)` 原子清回 IDLE（期間全程維持 RUNNING、設備仍占用）
- **屬於排程的測試，「進度加一」跟回待機同一筆交易**（`advance_running_condition` 由 `advance` 的 `on_complete` 帶進去，自己不 commit）。
  存不進去就兩件都不算：設備維持 RUNNING，每輪最多試三次，下一輪再試，所以不會出現設備已經待機、排程卻以為這條還沒跑，
  人員一按確認就重跑同一個條件。不要拆回兩次存。條件完成的推播在存成功之後才發。
  重試不會多加，靠的是存檔失敗會真的退回（見 `api-conventions.md` 的「存檔失敗」）
- 所有狀態轉換只走 `DeviceStateManager` 的五個動詞：`start`、`finish`、`pause`、`emergency`、`advance`
- 排程啟動一律走 `schedule_service.start_schedule`；不得由 route 先改排程狀態再另外啟動設備

## 模擬相位（sim_phase）

主線（雙溫度、多循環的完整路徑）：

```
idle → ramp_to_low → ramp_to_high → dwell_high → ramp_to_low2 → dwell_low → ramp_to_ambient → stabilize → done
                          ↑                                         │
                          └────────── 還有 cycle 就繞回 ─────────────┘
```

**這不是一條直線，有三個分岔和一個迴圈**（`simulator.py`）：

- 起點看低溫設定：`low_temp` 有設且低於常溫才進 `ramp_to_low`，否則直接 `ramp_to_high`
- `ramp_to_low` 有可能直接跳到 `dwell_high`，不一定經過 `ramp_to_high`：只有低溫的測試，唯一那段保持也叫 `dwell_high`。相位名稱不等於高低溫，畫面上的名稱由前端 `constants.js` 的 `simPhaseLabel` 依溫度改說「低溫保持」；不要為了名稱改模擬器——`dwell_low` 結束後會檢查循環數跳回升溫，那是雙溫度的流程
- `dwell_high` 之後只有雙溫度才進 `ramp_to_low2`；單溫度直接進 `ramp_to_ambient` 收尾
- **迴圈**：`dwell_low` 結束時若 `sim_cycle < cycles`，回到 `ramp_to_high` 重跑下一個循環，跑完才進 `ramp_to_ambient`

其餘規則：

- RUNNING 內自然完成：`ramp_to_ambient` 回到常溫後，再經 `stabilize`（常溫穩定 30 分鐘，`STABILIZATION_MINUTES`，期間設備仍占用）才回 IDLE，不在回常溫瞬間就 IDLE
- 常溫穩定時間三處共用：設備卡 estimated_end、排程器占用表、模擬器 `stabilize` 相位一律以「曲線 + 30 分鐘」為真正可再用時間
- 「設備何時空出來」只有 `device_free_at`（`utils.py`）這一份對應表：RUNNING/PAUSED 走 `occupied_end`（曲線 + 常溫穩定 + 暫停），FINISHING 走 `finishing_end`（從當前溫度降回常溫，不是整條曲線重跑）。設備卡、排程器與 SOP 左側資訊面板共用它，不得各自再依 status 分支。前端一律讀設備清單送的 `estimated_end_at`，不要拿測試條件自己重算——自己算會少掉常溫穩定與暫停那兩段（見 `frontend.md`）
- 降溫速率只有 `ramp_rate_from_sop`（`utils.py`）一份：模擬器實際降溫與「還要降多久」的估算讀同一個來源
- FINISHING 內手動停止（取消／緊急收尾）的 `ramp_to_ambient` 結束後直接回 IDLE，不走 `stabilize`（中止非完成，不需穩定）
- 同理，**中止不動排程**：手動停止或緊急收尾降完溫後，排程維持「進行中」、治具不歸還，由人員在排程頁面接續條件或取消排程來結案（中止後 `current_condition_index` 沒動，所以那條還要重跑，按鈕是「開始第 N 條件」而不是「確認完成」；
  畫面不會寫「第 N 條已完成」——索引在這裡跟自然跑完長得一樣，分不出來，說法一律走
  `client/src/utils/scheduleProgress.js`，見 `frontend.md`）。模擬器只發一則「測試已中止」通知，不得自己標完成——那會留下跑到一半卻記成完成的排程，還會把還在人手上的治具提前記成已還
- 重啟後自動從 device_states 恢復 sim_phase（含 `stab_start`），不從頭開始。
  **測試沒在跑的時間（暫停、後端關掉、電腦睡眠）不算進保持，預計結束時間跟著往後移**。三種情況都走
  `device_state.py` 的 `_exclude_idle_time`，不要只改其中一半。後端關了多久看最後一次存檔的時間（`updated_at`），
  睡眠看模擬器兩輪隔了多久。由 `backend/tests/test_pause_restart.py` 守著
- 管理者可以手動跳相位（`POST /api/devices/{id}/set-phase`，Demo 與手動接管用），只收 RUNNING／PAUSED 的設備。
  也只能跳到這個測試條件真的會經過的相位（`simulator.py` 的 `phases_of_condition`），其他回 400：跳到沒有的相位，
  模擬器會拿不存在的溫度去算而停掉，所有設備跟著停

## 步驟勾選與手動模式

兩個都由後端記在設備狀態裡（`completed_step_ids`、`manual_mode`），**每台各記各的，只管這一次測試**，
回待機就清掉；瀏覽器只負責顯示。以前放在瀏覽器裡：沒有人開著設備頁就沒有步驟紀錄，手動模式還是五台共用一個。

- **自動步驟由 `advance` 照相位變化補上**，規則只有 `auto_steps.py` 一份，前端不得自己再推一次
- 只看「這一刻剛發生什麼」，不從目前相位回推以前做過什麼：人取消的勾不會每秒又被勾回來。多循環測試下一圈
  再做到同一件事時會重新勾上，那是真的又做到了一次
- **手動跳相位要傳 `jumped=True`**：提前結束會直接跳到 `ramp_to_ambient`，被跳過的停留與「測試完成」不算做到
- **寫步驟只能說「勾哪幾步、取消哪幾步」**（`check_steps`／`uncheck_steps`），不要送整份清單：模擬器和幾個
  瀏覽器會同時寫，送整份的話，晚到的那份會蓋掉別人剛勾的
- 取消一步會連後面的一起清掉。`completed_steps` 是步驟編號的個數，不要另外寫入
- 78 個測試條件裡有 4 個的步驟全部要人工勾，其餘全自動；人工步驟沒勾就是沒做，不得代勾
- 手動模式中按正常停止，「測試已中止」不推播，由 `finish` 自己看 `manual_mode` 決定；緊急停止後再降溫也一樣

## 排程狀態

```
待審核 → 已確認 → 進行中 → 已完成
待審核／已確認／進行中／異常 → 已取消
已確認／進行中 → 異常
```

- 待審核 → 已確認：指派設備與時段，治具同時變成「預約」
- 已確認 → 進行中：只走 `schedule_service.start_schedule`，治具同時由「預約」轉「借出」
- 進行中時逐條跑條件，每條跑完停下來等人員確認；最後一條確認後才轉已完成
- 測試被中止不改排程狀態，仍是進行中，由人員接續條件或取消
- 異常：啟動時發現缺設備、缺條件或條件查不到。治具釋放、不再重試；沒有修復功能，只能取消後重新申請
- 已完成與已取消是終態（`schedule_service.CLOSED_STATUSES`），用 `PATCH` 再改狀態一律回 409 並說出
  目前是什麼狀態，備註仍可修改。詳情視窗打開後不會自己更新，所以確認或取消收到 409 時要重抓那一筆，換成最新狀態
- 「立即開始」與條件確認走各自的端點，對已結案的排程回 400，視窗不會跟著更新
- 設備緊急停止中，不能把進行中的排程改成已完成（409）：完成會讓設備直接降溫，等於跳過「確認安全」。取消可以，設備會留在緊急停止。
  離開緊急停止只有設備頁的正常停止一個入口：`finish` 要帶 `safety_confirmed=True` 才收緊急停止中的設備，其他呼叫不要帶
- `PATCH` 只收人能決定的四種狀態：已確認、進行中、已完成、已取消（`schedules.py` 的 `SETTABLE_STATUSES`）。
  「待審核」「異常」和不認得的字一律回 400，不能回成功卻什麼都沒改

## 治具借用狀態

```
預約（reserved）──→ 借出（loaned）──→ 已歸還（returned）
                        ├──────────→ 損壞（damaged）
                        └──────────→ 遺失（lost）
```

- 手動借出直接從「借出」開始；「預約」只由排程產生，排程終止時刪除，不留紀錄
- 已歸還、損壞、遺失是終態。損壞仍算在總數裡但不能借；遺失會從總數扣掉
- 排程的借用只能由排程取消或結案來歸還，不能從治具頁單獨歸還

## 採購單狀態

```
pending ──→ arrived
   │
   └────→ cancelled
```

- `arrived` 與 `cancelled` 都是終態，不可重新切回 `pending` 或改成另一個終態。
- 只有 `pending` 採購單可以刪除；取消單保留作結案與稽核紀錄。
- 第一次轉為 `arrived` 時才把到貨數量加入治具庫存；重複送出 `arrived` 不得再次入庫。
- 治具已刪除的採購單不能轉為 `arrived`（409），只能刪除或取消。
- 指定 `arrived_quantity` 時必須大於 0；未指定時使用採購單原始數量。
