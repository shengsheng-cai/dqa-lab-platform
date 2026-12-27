# DQA Lab Platform — 風險導向測試計畫

[English](risk-based-test-plan.md) · 繁體中文

| 項目 | 內容 |
|---|---|
| **計畫類型** | 發布基準的回歸測試計畫 |
| **對象** | `main` 上的模擬設備 Demo |
| **對應策略** | [測試策略](test-strategy.zh-TW.md) |

## 1. 目標

依照業務與工程上的風險分配測試資源。這份計畫把優先權給三類失敗：造成未授權的
變更、在不可用的設備上啟動測試，或是把同一條流程拆成互相矛盾的排程、設備、
執行與治具狀態。

## 2. 評分方式

- **影響 Impact：** High＝存取控制、安全規則或持久資料的完整性；Medium＝流程失敗
  或狀態誤導但有替代做法；Low＝侷限於呈現層的問題。
- **可能性 Likelihood：** 依可達到的分支、非同步行為、共用狀態與過往缺陷判斷。
- **優先度 Priority：** P0 必須先通過，接著是 P1，P2 補足發布信心。

## 3. 風險清單與規劃涵蓋

| ID | 失效模式 | 影響 | 可能性 | 優先度 | 自動化證據 | 殘餘風險 |
|---|---|---:|---:|---:|---|---|
| **R-01** | 訪客進入僅限管理者的介面，或執行了管理者才能做的寫入 | High | Medium | P0 | `test_guest_authorization.py`、`test_blocked_period_audit.py`、`test_auth_guest_hint.py`、`test_login_rate_limit.py`、`test_ws_auth.py`、`guest-readonly.spec.js`、`guest-token-uses.spec.js` | 新頁面或路由可能漏掉前端或後端守衛；路由列舉與角色切換 E2E 是回歸防護網 |
| **R-02** | 設備忙碌中或維護中卻啟動了測試 | High | Medium | P0 | `test_schedule_start_consistency.py`、`maintenance-block.spec.js` | 真實硬體的連鎖保護不在範圍內 |
| **R-03** | 設備、排程、SOP 執行、治具、稽核或 cache 的狀態彼此分歧 | High | High | P0 | `test_device_state.py`、`test_schedule_start_consistency.py`、`test_blocked_period_audit.py`、`test_linkage.py`、`test_schedules_complete.py`、`test_simulator_schedule.py`、`test_execution_records.py`、`test_failed_commit.py`、`test_pause_restart.py`、`test_device_steps.py`、`test_state_walk.py`、`schedule-flow.spec.js`、`schedule-closed-elsewhere.spec.js`、`device-steps-manual.spec.js` | 在已測試的交易邊界之外，程序被中斷 |
| **R-04** | UI 顯示過期或誤導狀態，或成功寫入後沒有保存操作人員送出的值 | Medium | High | P1 | `schedule-flow.spec.js`、`fixture-loan.spec.js`、`stocktake-scope.spec.js`、`schedule-start-readiness.spec.js`、`fixture-keeper.spec.js`、`modal-layout.spec.js`、`login-required-fields.spec.js`、`login-failures.spec.js`、`session-switch.spec.js`、`list-load-errors.spec.js`、`maintenance-date-fields.spec.js`、`mobile-notice.spec.js`、`fixture-table-width.spec.js`、`fixture-import-file.spec.js`、`users-page-feedback.spec.js`、`maintenance-block.spec.js`、`blocked-period-feedback.spec.js`、`top-bar-counts.spec.js`、`connection-lost.spec.js`、`calibration-failed.spec.js`、`maintenance-device-switch.spec.js`、`maintenance-edit-after-save.spec.js`、`maintenance-lost-response.spec.js`、`maintenance-input-guards.spec.js`、`schedule-preview-order.spec.js`、`ai-disabled.spec.js`、`test_maintenance.py`、`test_calibration_status_labels.py`、`test_auth.py`、`test_login_rate_limit.py`、`test_observability.py`、`test_fixtures_api.py`、`test_fixture_excel.py`、`test_simulator_schedule.py`、`test_sim_phase_labels.py`、`test_runtime_info.py`、`client/src/__tests__/setpoints.test.js`、`client/src/__tests__/fixtureStatus.test.js`、`client/src/__tests__/markdownLine.test.js`、`client/src/__tests__/loadError.test.js`、`client/src/__tests__/deviceScheduleNote.test.js`、`client/src/__tests__/simPhaseLabel.test.js`、`client/src/__tests__/calibration.test.js` | 短暫的重新整理或網路失敗仍可能需要人工重試；新增可空欄位時仍要明確補上更新語意的回歸測試 |
| **R-05** | 重疊、延遲啟動、修改已確認時段、重啟或錯誤輸入，導致排程卡住或啟動了錯的工作 | High | Medium | P1 | `test_schedule_conflict.py`、`test_schedules_slot.py`、`test_simulator_schedule.py`、`test_schedule_start_consistency.py`（含精確日期 job 的取代）、`test_schedules_complete.py`（回常溫期間的設備可用性）、`test_utils.py`、`test_execution_records.py`、`test_datetime_normalization.py`、`schedule-start-readiness.spec.js` | 長時間的時鐘漂移與生產環境的排程器負載未涵蓋 |
| **R-06** | 治具庫存變成負數、被排程預約超額、重複歸還、到貨重複入庫、到貨加到已刪除的治具、已刪除的治具還能盤點、借出、採購或被排程預約、被更正舊盤點覆寫、盤點失敗時只存進一半、改過的盤點因為被篩選藏起來而沒存、沒填的數量被存成 0、盤點被改過或刪掉卻查不出原因、永久卡在預約，或連到錯誤的排程 | High | Medium | P1 | `test_fixture_lifecycle.py`、`test_fixtures_api.py`、`test_fixture_excel.py`、`test_purchase_orders.py`、`test_linkage.py`、`fixture-loan.spec.js`、`stocktake-atomic.spec.js`、`stocktake-filter.spec.js`、`stocktake-reason.spec.js`、`fixture-blank-quantity.spec.js`、`stocktake-scope.spec.js`、`client/src/__tests__/validation.test.js`、`client/src/__tests__/stocktakeCorrection.test.js`、`client/src/__tests__/timezone.test.js` | 多人同時借用未做負載測試 |
| **R-07** | 外部服務或報告讓核心操作失敗，或報告產出了但內容悄悄不完整、前後矛盾，或識別錯對象 | Medium | Medium | P2 | `test_line_resilience.py`（含推播的收件人與內容）、`test_line_webhook_signature.py`（對內 webhook 的 HMAC 簽章）、`test_reports_degradation.py`（降級、數據統計與不確定度分析的一致性契約、受測樣品識別契約、雙溫循環的分段統計，以及 CSV 與 PDF 的欄位同源）、`test_uncertainty.py`、`test_ai_observability.py`、`test_execution_records.py`（測試結束時由後端存的紀錄）、`tests/e2e/specs/execution-record.spec.js` | 供應商的實際行為與額度變動不涵蓋 |
| **R-08** | AI 的建議無法安全套用，或訪客走進無法完成的寫入流程 | Medium | Medium | P2 | `test_rag.py`、`ai-apply-schedule.spec.js`、`guest-readonly.spec.js` | 回答的語意品質未做完整評分 |
| **R-09** | 登入憑證跑到可以被撿去重放的地方——網址、access log，或任何在請求結束後還留著的紀錄 | High | Medium | P1 | `test_ws_auth.py`、`ws-auth.spec.js` | 涵蓋的是這個應用自己控制得到的憑證；部署平台的代理或日誌管線自己會記下什麼，不是測試套件觀察得到的範圍 |
| **R-10** | 核心背景工作停掉，服務對外卻仍宣稱自己正常 | Medium | Low | P2 | `test_health.py` | 涵蓋的是探測說不說實話；模擬器主迴圈本身仍然沒有外層防護，部署端要不要接監控也不在這裡 |
| **R-11** | 刪掉一筆資料後，其他資料仍指向已經不存在的東西，因為宣告的關聯根本沒有生效 | Medium | Medium | P2 | `test_foreign_key_enforcement.py`、`test_schema_migrations.py` | 涵蓋的是 schema 宣告了什麼、資料庫又照做了什麼；已經含有孤兒的資料庫會被 migration 擋下而不是自動修補，那仍然是人要決定的事 |
| **R-12** | 不可逆的操作單擊即生效，把正在進行中的工作直接毀掉 | Medium | Medium | P1 | `tests/e2e/specs/delete-confirm-identity.spec.js`、`tests/e2e/specs/device-stop-confirm.spec.js`、`tests/e2e/specs/emergency-screen.spec.js`、`tests/e2e/specs/fixture-loan.spec.js`、`tests/e2e/specs/maintenance-block.spec.js`、`tests/e2e/specs/purchase-arrival-confirm.spec.js`、`tests/e2e/specs/users-page-feedback.spec.js`、`tests/e2e/specs/row-action-hit-area.spec.js`、`backend/tests/test_user_management.py` | 管理者不能停用、刪除自己的帳號或改自己的角色。不可逆的刪除都會先問過，而且確認視窗會寫出它要動的是哪一筆；列上的刪除鈕也不再是又小又貼著一般操作的那一顆。治具列上的快速盤點仍是按一下就生效，這是刻意保留的快速入口，但它現在會寫出動到的數字（現有 X → 實際 Y），填錯也會被擋下並說明 |
| **R-13** | 主要入口只有滑鼠進得去，用鍵盤或輔助技術的人根本走不完流程——而畫面上完全看不出來 | Medium | Medium | P2 | `keyboard-navigation.spec.js`；`client/eslint.config.js`（`no-restricted-syntax` 擋下非互動標籤上的新滑鼠事件） | lint 只看得到語法；「那一列裡真的有一顆能用的鍵盤入口」由 E2E 一個入口一條測試釘住。視窗的焦點與 Esc 現在由同一支 spec 涵蓋四種情況（一般開關、視窗換視窗、視窗疊視窗、有預設游標的欄位）。沒有做焦點鎖：Tab 仍然走得到開著的視窗後面的頁面，這是刻意的取捨，不是沒測到的缺口 |
| **R-14** | 防暴力破解不是被程式碼、而是被部署設定弄失效：鎖定以來源位址計數，而一個伺服器並不信任的平台轉送層會把所有訪客收斂成同一個計數器，於是任何來源登入失敗五次，就有十分鐘所有人都不能用那種方式登入 | Medium | Medium | P1 | `test_deploy_config.py`、`test_login_rate_limit.py` | 測試釘住計數行為，也檢查啟動指令裡那個信任值實際上會信任誰、而不是它怎麼拼；平台的轉送層有沒有一直待在那個網段之內，測試看不到，它一搬家就會安靜地回到全站共用一個計數器。它確實在那個網段內、而且是把來源接在轉送標頭後面而非把呼叫端的原樣傳過來，已於 2026-09-08 對部署環境實際探測確認；平台有變動時值得重打一次 |
| **R-15** | 文字在深色底上淡到看不清楚，於是標籤、狀態或空狀態訊息等於不存在——而且不會有任何東西變紅，因為畫面看起來只是比較淡 | Medium | Medium | P2 | `client/src/__tests__/themeContrast.test.js`；`client/eslint.config.js`（`no-restricted-syntax` 擋下把兩個已知過淡的灰色直接寫成 `color` 或 `fill`） | 測試把主題的文字色釘在每一種中性底色上 4.5:1 以上；lint 只認得已經移除的那兩個灰色，新寫死的暗灰色兩邊都擋不到。彩色徽章上的文字沒有檢查，停用中的元件刻意留暗（WCAG 豁免） |

## 4. 執行順序

### P0 — 發布阻斷項

1. 訪客授權的路由防護網與 API 拒絕。
2. 維護中／忙碌設備的啟動守衛。
3. 啟動成功，以及啟動失敗時設備、執行、排程、治具與稽核狀態的回滾。

### P1 — 核心流程完整性

1. 排程重疊、自動選機、延遲啟動、重試、改期後的日期 job 取代，以及完成。
2. 治具「預約 → 借出 → 歸還」生命週期，含無效數量與重複操作。
3. 瀏覽器上的排程確認、可見狀態與設備可啟動狀態的一致性、治具保管人一致性，
   以及維護紀錄部分更新語意。
4. 登入失敗鎖定：封鎖本身、封鎖期間連正確密碼也拒絕、只有登入成功才讓計數歸零、
   已經登入的人照常使用、管理員與訪客登入分開計數、
   同時送出多次管理員登入也不超過上限，以及計數 key 所依賴的那個部署設定。

### P2 — 韌性與周邊流程

1. LINE、報告、AI 逾時與供應商降級時的行為。
2. AI 建議 → 套用成排程。
3. 冒煙測試與測試環境自我檢查。

## 5. 測試設計

- 對時間窗邊界、數量 `0`／負值與狀態轉換使用邊界值。
- 在「部分寫入會造成狀態不一致」的那個點注入資料庫／外部服務故障。
- 在 worker thread 的交易還在進行時取消非同步呼叫端，然後驗證資料庫與 cache
  最終收斂。
- 同時驗證 HTTP 結果與權威的資料庫／設備狀態。
- 跨模組流程要驗證每一個受影響的實體，而不是只看發起的那支 API 回應。
- E2E 的定位優先用使用者看得到的文字，並且每個 spec 檔都重置後端。
- 不得用重試去掩蓋不穩定的測試。

## 6. 進入條件

- 已辨識出對應的風險 ID 與預期的不變量。
- 需要的種子資料與故障控制是確定性的。
- 單元／整合測試不會碰到開發用資料庫。
- LINE 與 Gemini 的實際呼叫已停用或被攔截。

## 7. 結束條件

- 全部 P0 測試通過。
- 與本次變更相關的 P1 測試通過。
- P2 的失敗已修正，或明確接受且確認不影響 P0／P1 的不變量。
- Demo 路徑上沒有未解決的 Critical／High 缺陷。
- 被選為正式案例的缺陷能從[追溯表](traceability.zh-TW.md)連過去；其他修正由 commit 與回歸測試保留證據。

## 8. 已知缺口

- 不宣稱做過真實試驗箱或協定測試。
- 沒有手機版面；窄螢幕只會看到建議用電腦開啟的提示。
- 效能、瀏覽器矩陣、無障礙與資安滲透測試，若成為發布目標，需要另立計畫。
