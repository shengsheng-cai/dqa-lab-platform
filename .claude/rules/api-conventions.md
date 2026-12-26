# API 慣例

## 存取控制（2 層）

| 功能 | admin | guest |
|------|-------|-------|
| 所有寫入操作（治具/排程/SOP/採購/維護校驗） | ✅ | ❌ |
| 治具總表/甘特圖 | ✅ | ✅ 唯讀 |
| AI 諮詢/設備查看 | ✅ | ✅ |

新增 API 端點時，寫入操作一律使用 `Depends(require_admin)`；不要在路由內手動比較角色。
唯讀感測器端點（如 `GET /api/devices/{id}/sensor-stats`、`GET /api/devices/{id}/history`）不需 role 檢查，guest 可存取。

唯讀端點若夾帶部署細節，用**白名單裁掉回應內容**，不要整支擋掉：`GET /api/runtime-info` 訪客也讀得到，但只拿得到 `PUBLIC_CAPABILITIES` 裡的能力旗標（目前只有 `ai_enabled`——AI 面板要靠它才知道該不該停用輸入並就地寫出原因）；`warnings` 那幾句會寫出缺哪個環境變數，其餘旗標也是部署細節，一律不給訪客。新增 capability 時要在那份白名單決定放不放行，不填就是只有管理者看得到。`backend/tests/test_runtime_info.py` 用全等比對釘住訪客那份，多漏一個鍵就會紅。

### 訪客 Token 的次數只在登入時算

- `demo-login` 登入成功才扣一次，並發一張通行證（Token 加上只有後端算得出來的簽章）。之後的請求只認通行證，
  **不認 Token 本身**，否則次數用完的 Token 不登入也能直接打 API。簽章用 `DEMO_PASSWORD` 算，不存資料庫，後端重開不用重登；
  換掉 `DEMO_PASSWORD` 則所有訪客都要重新登入
- `DEMO_PASSWORD` **只是簽章密鑰，不能拿來登入**，不要把它加回去當萬用密碼：它沒有期限、不能單獨停用，
  還能放在標頭裡一直猜。訪客只有兩種進法：一鍵體驗、管理者發的 Token。部署時仍一定要設，沒設後端會跳過訪客驗證
- 畫面每次登入會帶一個編號（`attempt_id`）。沒收到回應再按一次時編號不變，後端 10 分鐘內不重複扣次數；
  不這樣做的話，只能用一次的 Token 會白白用掉，人卻沒進來
- 登入之後只看 Token 有沒有過期、停用或刪除，**不得再看次數**。
  以前每個請求都看，最後一個名額一用掉，所有正在用的人一起被踢
- 所以次數用完不等於失效：人員管理頁的「隱藏已失效」與左欄「有效 Token」都不看次數，不然還有人在用的 Token 會被藏起來，
  管理者找不到地方停用
- 前端也不得自己訂登入時效：滿 8 小時就登出的話，次數用完的人再也進不來，Token 卻還沒到期
- 判斷訪客憑證一律走 `is_guest_credential_valid`，HTTP 與即時連線共用
- **資料庫出錯不等於憑證無效**：查 Token 時出錯就讓它往外拋（500），不要接住再回「無效」。以前這樣做，訪客登入會看到
  「Token 無效」還被算一次打錯，已登入的人則被踢出去。即時連線的定期檢查出錯時不切斷，30 秒後再查一次
- 擋不住的：登入過的人把通行證留一份或複製給別人。同一張 Token 發出去的通行證都一樣，登出也只清掉瀏覽器裡那份，
  後端不會作廢，所以認不出是不是本人、也不能只踢其中一人；停用那張 Token 就會全部失效

### 登入連錯只鎖登入

- 同一個 IP 連錯 5 次鎖 10 分鐘，期間連正確密碼也不能登入。**只擋登入，已經登入的人照常使用**
- 管理員登入與訪客登入**各算各的、各鎖各的**，不要合成一份：一鍵訪客誰都能按，
  共用的話，每猜幾次管理員密碼按一次就永遠鎖不住
- 沒帶憑證就打 API 一律 401，不計次也不鎖：本來就進不來，鎖了沒有作用
- 管理員登入**先記一次、再比對密碼**，成功才清掉。反過來寫的話，同一瞬間送出的一大批請求都看到還沒滿 5 次，
  會一起放行（實測同時送 30 次，有 24 次真的比對了密碼）
- 登入次數**只在同一種登入成功時歸零**，一般請求不得去動它。以前每個成功的請求都歸零，同一個 IP 有人在用就鎖不住
- 由 `backend/tests/test_login_rate_limit.py` 守著

### 同一個帳號只能登入一處

後登入的會讓前一個 Token 作廢，前一處收到的 401 會多帶 `code: "signed_in_elsewhere"`，畫面才說得出原因。
換掉的 Token 只記在記憶體裡，後端重開後改說一般的「已過期」。

### 沒接住的例外在 `observability_middleware` 回 500

要在 `CORSMiddleware` 裡面就變成回應，才會帶跨來源標頭。放它往外拋的話，`make dev`（前後端不同網址）的瀏覽器
讀不到這個回應，畫面會說成後端沒開。錯在哪一行也由那裡記，拿掉就查不到。

### WebSocket 憑證不放網址

網址會被 Uvicorn 的 access log 原樣記下來，長效 token 進了日誌就能被撿去重放（BUG-011）。
瀏覽器又沒辦法在 WebSocket 握手時自訂 header，所以走這條路：

- 前端先打 `POST /api/auth/ws-ticket`（要通過一般認證），換一張 30 秒、用過即廢的 ticket
- 再把 ticket 放進握手的 `Sec-WebSocket-Protocol`，後端收下後原樣回送
- `consume_ws_ticket` 是先拿掉再檢查有效期，所以過期、重放、同時搶同一張都只會有一個贏家
- 訪客的 ticket 會記住是哪張通行證換來的，廣播迴圈每 30 秒回頭檢查一次（`drop_revoked_guests`），Token 失效就切斷。
  握手只驗一次，不檢查的話，自己寫程式接的人會一直收下去。已知缺口：管理者的連線沒有這道檢查

新增 WebSocket 端點沿用這套，不要為了方便把憑證接回 query string。

### 使用者身份取用

**新增**的管理者寫入端點從 `require_admin` dependency 取得已驗證的 actor；同一個
dependency 同時回答「可不可以寫」與「是誰在寫」，供業務資料與 audit 共用：

```python
from .auth import require_admin

def admin_write(body, actor=Depends(require_admin)):
    user_id, role = actor.user_id, actor.role
```

既有端點多數寫成 `_: None = Depends(require_admin)` 再 `current_user(request)` 取身分。
兩者結果相同（`require_admin` 內部就是呼叫 `current_user`），沒有使用者可見差異，
因此**不做機械式全面遷移**；改到哪個檔案就順著那個檔案原本的寫法，不要為了統一而動別的端點。

非管理者端點若只需要讀取目前身分，使用 `current_user(request)` helper（定義於
`auth.py`）：

```python
from .auth import current_user

u = current_user(request)
user_id, role = u.user_id, u.role
```

禁止在路由 handler 直接使用 `getattr(request.state, "user_id", None)` 等原始存取。

### 稽核寫入

稽核日誌一律走 `audit_log.py` 的共用 helper，不要各模組自己組 `AuditLog`；關鍵業務寫入都要埋點。

## LINE

LINE 有兩條方向相反的路，不要混用：主動推播用 `push_message`（PUSH_URL），
回覆使用者訊息用 `_send_to_line`（REPLY_URL，需要 `reply_token`）。

### Push（主動推播）

- 主動 push 時機（四個）：條件完成（等待人員確認）、測試完成、測試中止、緊急停止。
  - 條件完成推播：`simulator.py`（sim_phase → done 時）
  - 測試完成推播有**兩個**發送點，依「這次測試是不是排程開的」分流，不會同時發。看的是執行紀錄
    自己記的 `schedule_id`（`execution_belongs_to_schedule`），不是這台設備上有沒有排程：
    - 屬於排程：`schedules.py` `confirm_condition`（人員確認條件完成後）
    - 臨時測試：`simulator.py`（自然跑完、回到待機時）
  - 測試中止推播：`simulator.py`（FINISHING 降完溫回 IDLE 時）。中止不是完成，這則
    不得寫成「測試完成」，也不得順手把排程標成已完成（理由見 `state-machine.md`）。
    排程層已經自己處理完的路徑（人員確認完成、取消排程）一律用 `finish(notify=False)`
    讓這則不發，避免同一件事發兩次。設備在手動模式時，`finish` 自己就不發，呼叫點不用另外告知。
  - 緊急停止推播：`devices.py`
- 手動模式是除錯用，測試跑完或中止都不推播（條件完成、測試完成、測試中止），避免消耗免費額度
  （200 則／月）。看的是後端記在設備狀態裡的那份，不靠畫面告知（BUG-007 就是畫面漏送造成的），
  由 `backend/tests/test_execution_records.py` 守著。緊急停止不受影響，一律推播；
  人員在排程頁面確認後的「測試完成」也照推，那時設備已回待機、手動模式已經關掉。
- `push_message` 推播給 `LINE_USER_ID`（管理者個人）。

### Webhook（使用者查詢設備）

`POST /api/line/webhook`（`line.py`）是**全專案唯一不經 `require_admin`、由外部直接呼叫**的端點，
不出現在 `/docs`（`include_in_schema=False`）。改這段要注意四件事：

- **簽章驗證不能拿掉**：`_verify_signature` 用 `LINE_CHANNEL_SECRET` 做 HMAC-SHA256，
  比對 `X-Line-Signature` header，不符就 400。由
  `backend/tests/test_line_webhook_signature.py` 守著（正確、錯誤、缺少、內容被竄改四種）。
- **沒設 `LINE_CHANNEL_SECRET` 時會直接放行**（`return True`）。本機與 Demo 環境多半沒設，
  E2E（`tests/e2e/run-e2e.sh`）也是清空的，所以「本機測起來過」不代表驗證有效；要驗這段一定要
  先設 secret，否則測到的是放行分支。上面那支測試每一條都自己設 secret，就是為了不要測到那條
  死路——它曾經是全專案唯一沒有任何測試的對外端點（BUG-016）。
- **回覆一律丟 `background_tasks`**，webhook 本身立刻回 200——LINE 要求快速回應，
  在 handler 裡等 API 回來會逾時。
- **只讀 `app.state.AICM_CACHE`，不查 DB**。指令由 `_dispatch_command` 解析：
  「狀態／status／s」回設備概覽，輸入設備 ID 回該機的 flex 詳情卡。

## Async/Sync 慣例

- 路由 handler 若只做 sync DB 查詢，宣告為 `def`（非 `async def`），FastAPI 自動丟進 threadpool
- 路由 handler 若需要 `asyncio.create_task` / `async with lock` 等 async 原語，才宣告 `async def`
- `async def` 路由內部禁止直接呼叫 sync blocking I/O（SQLAlchemy session 等），需用 `asyncio.to_thread` 包裝

### 正確 pattern（`async def` + DB 寫入）

```python
# 1. 將 DB 邏輯提取到 sync helper，命名慣例 _<動詞>_db(...)
def _do_something_db(param1, param2):
    with SessionLocal() as db:
        ...
        db.commit()
        return result  # 可 raise HTTPException，會被 to_thread 正確傳播

# 2. async 路由用 asyncio.to_thread 呼叫
async def my_route(...):
    result = await asyncio.to_thread(_do_something_db, param1, param2)
    asyncio.create_task(push_message(...))  # async 原語留在路由
    return result
```

實作參考：`sop.py`、`schedules.py`（`_patch_schedule_db` 等）、`fixture_excel.py`（`_run_import_db`）。設備狀態寫入則一律呼叫 `DeviceStateManager` 的五個 async 動詞，由 manager 在內部持 lock 並用 `asyncio.to_thread` 落盤。

## 存檔失敗

送出（`db.commit()`）失敗時 SQLite 的交易仍然有效，SQLAlchemy 還連線時又會以為已經退回過。以前沒存成的內容
就留在連線上：畫面說失敗，資料之後卻被別的存檔一起存進去，重試的地方會存兩次，下一筆也被擋住。

- **退回統一在 `models.py` 做**（`configure_engine` 掛上），連線歸還時處理。用 `with SessionLocal() as db:`
  就有，各個存檔的地方不用自己補 `rollback()`
- **另外建 engine 時要呼叫 `configure_engine`**（測試的 `conftest.py` 有），外鍵檢查也在裡面。Alembic 自己建的除外，
  理由寫在那支函式裡。session 一律用 `make_session_factory` 建，正式與測試才會是同一份設定
- 由 `backend/tests/test_failed_commit.py` 守著，用真的檔案資料庫、真的占住來驗

## Datetime 慣例

- DB 寫入一律用 `_now_utc_naive()`（`utils.py`），保持與 SQLite naive datetime 欄位一致
- `_now_utc()` 只用於 HTTP response、推播文字等不寫入 DB 的場景
- `datetime.datetime.now(datetime.timezone.utc)` 禁止出現在 DB 寫入路徑
- **外部送進來的時間**（request body、query 參數）寫進 DB 前一律過 `_to_naive_utc()`
  （`utils.py`），不要直接寫。它把帶時區的換算成 UTC 再去掉時區，已經是 naive 的原樣
  放行。直接寫的話 SQLAlchemy 會無聲丟掉時區：目前前端送的都是 UTC，丟掉剛好等於正確
  答案，但哪天改送本地時間就會差幾小時，而且完全不會報錯。收外部時間的端點有
  封鎖時段、排程時段、治具借出與延期、設備校驗與維護，整類由
  `backend/tests/test_datetime_normalization.py` 釘住
- `_to_naive_utc()` 只救得了「有帶時區但不是 UTC」。**不帶時區的本地時間救不了**——
  伺服器無從得知客戶端在哪一時區，所以前端送時間一定要帶 `Z` 或 offset
- 唯一例外是 device state cache 的 `started_at`：cache 保留 aware UTC 供 API／排程計算，所有狀態動作都經 `DeviceStateManager._persist`，再由模組內的 `_save` 正規化成 naive UTC 後落盤。同 transaction 的 `SopExecution.test_started_at` 由**同一個瞬間**去掉時區得到（`started_at.replace(tzinfo=None)`），不另外呼叫 `_now_utc_naive()`，兩邊講的才是同一個開始時刻

## PATCH 的欄位語意：null 是「不要動」，不是「清空」

PATCH 端點一律用 `if body.欄位 is not None:` 判斷這次要不要改那個欄位，所以送 `null` 等於
「這欄跳過」。**前端要把欄位清掉就送空字串，不要送 `null`。**

排程備註踩過這個坑：前端送 `note: note || null`，使用者把文字框刪光按儲存，後端原封不動，
畫面卻跳出「備註已儲存」，重開視窗備註又回來了。`rejection_note` 是同一種寫法，同樣清不掉。

要真正支援「設成 null」得改用 pydantic 的 `model_fields_set` 區分「沒送這個欄位」與
「送了但值是 null」，那會動到每一支 PATCH 端點，目前不做。

## 自動排程邏輯

所有計算邏輯集中在 `schedule_service.py`（service layer），routes 只負責 HTTP 入出。

- 總時長 = 條件時長 + 0.5h 常溫穩定 + 0.5h 條件間緩衝（`_calc_total_hours`）
- 設備選擇：遍歷 CH-01~CH-05，取最早可用（`_auto_assign`）
- 排除超時卡機設備：`est_end` 超過 1h 仍未回 IDLE（`_get_stuck_devices`）；降溫收尾中的設備估算永遠落在未來，不會被判成卡機
- Fallback：若所有設備都超時，改取全部中最早可用（避免無法申請）
- 未來的已確認排程以 `sched_{id}` APScheduler date job 精確啟動；確認或修改設備／時段時都用 `replace_existing=True` 更新同一 job
- 每 5 分鐘 fallback 只補抓漏觸發或當時被暫時阻擋的排程；進行中不再自動完成
- 單一啟動入口：APScheduler、fallback、立即開始、PATCH→RUNNING、吻合的手動 SOP、條件銜接一律呼叫 `start_schedule(schedule_id, actor, states)`，caller 不得自行傳入設備或條件快照
- 啟動結果使用 `ScheduleStartResult`，由 `STARTED`、`DEVICE_BUSY`、`UNDER_MAINTENANCE`、`BROKEN` 等 code 表達原因；route 不得重新查 DB/cache 猜原因
- 原子啟動：DeviceState、SopExecution、Schedule、FixtureLoan、AuditLog 在同一 transaction 寫入，commit 成功後才發布 cache
- 壞排程收斂：排程若缺設備、條件或法規資料，`start_schedule` 轉「異常」、釋放治具並寫 audit、停止重試；設備忙碌與維護屬暫時性，維持原狀
- 同台另一筆排程還沒結案（條件之間、等人確認）時不啟動，回 `DEVICE_BUSY` 並寫出是哪一筆：那時設備是待機的，但那筆的樣品還在腔體裡、治具還借著，開始別筆等於拿它的腔體去跑別的測試。屬暫時性，那筆結案後由 fallback 重試；手動啟動用同一支 `running_schedule_for_device` 擋
- 手動 ad-hoc SOP 只可認領「已到開始時間且目前條件相同」的已確認排程；未來或條件不同的排程不得異動
- 條件銜接由人員在排程頁面確認後，再由同一個 `start_schedule(..., continuation=True)` 啟動下一條件

## 治具生命週期

- 治具庫存唯一 owner 是 `fixture_lifecycle.py`：可借量公式與借還狀態轉換只有這一份
- **盤點填的是架上數到的數量**，所以有借出或預約在外時 `record_inventory_count` 回 409（所有盤點 API 共用）：照架上數量覆寫總數，在外那幾件歸還後就回不來。要刻意改總數走編輯治具。有東西在外時仍可修改既有盤點紀錄，它是把被改小的總數修回來的管道
- **修改既有盤點紀錄只補差額**（`update_inventory_log_count`）：庫存加上「更正後 − 原本數到」，不直接設成更正後的數字，否則盤點之後的到貨與遺失會被蓋掉。同一種治具後來又盤過的只改紀錄、庫存不動；更正後庫存是負數、或比借出加預約還少時回 409。整批存檔時後端一律先更正再刪除：先刪掉後來那筆盤點，就認不出「又盤過」。已知缺口：後來那筆盤點早就被刪掉，或庫存已經另外用編輯治具、Excel 匯入改對，再更正舊盤點仍會補差額，所以畫面一定要寫出庫存從幾變幾
- **改盤點數字或刪除盤點紀錄一定要有原因**，沒填或只填空格回 400 並寫出是哪一種治具，整批的話全部不存；數字沒變不算修改，不用原因也不留紀錄。
  改數字的，每次在 `fixture_inventory_log_edits` 留一筆（原本幾、改成幾、誰、何時、為什麼），跟著盤點紀錄送給畫面。刪除的只留在稽核日誌，要寫出治具、盤到幾和原因；
  修改紀錄會跟著盤點紀錄一起刪掉，不能留：編號會發給下一筆，舊的修改紀錄會掛到別種治具上
- **一次盤點要嘛全部存、要嘛全部不存**：月盤點、批次編輯、刪除此批次都走 `POST /api/fixtures/inventory-logs/batch`，更正、刪除、新增在同一筆交易裡，畫面不要再一筆一筆送——壞一筆時其他筆已經存進去，再按一次就重複。被擋時訊息要寫出是哪一種治具。認紀錄要編號和治具都對得上：SQLite 會把刪掉的編號發給下一筆，只認編號會動到別人剛盤的。要刪的紀錄已經不在就略過，回應的 `deleted` 只列實際刪掉的；要更正的紀錄已經不在則回 404、整批不存
- **已刪除的治具不收盤點，也不收舊盤點的更正**：回 404 並寫出是哪一種治具，整批的話全部不存。治具刪除後資料列還在，只查編號找不找得到會漏掉。檢查放在 `record_inventory_count` 與 `update_inventory_log_count`，所有盤點 API 共用；刪除舊盤點紀錄不動庫存，照常可以刪
- **已刪除的治具不能借出或預約**：手動借出與確認排程都回 404 並寫出是哪一種治具，排程留在待審核、仍可取消。檢查放在 `assert_stock_available`，兩條路共用
- **已刪除的治具也不能開採購單、設定或清除保管人**：一樣回 404 並寫出是哪一種治具，用 `assert_fixture_not_deleted` 擋。編輯、刪除治具與採購到貨另外各自查 `is_active`，不走這一支
- **已歸還、損壞、遺失的借用不能延期**：回 400 並寫出它是哪一種結束（`assert_loan_open`）；借出中與預約中照常可以
- **刪除治具前要先收尾**：還有借出、預約、待到貨的採購單，或待審核的排程要用時回 400，並寫出還有幾筆。待審核的排程還沒預約，查借用紀錄看不到，要另外查。貨沒到就刪，到貨時數量會加到清單上看不到的治具
- 排程與治具靠 `schedule_fixtures` 中間表 + `fixture_loans.schedule_id` 外鍵串起來
- 狀態流：排程確認 → 預約（reserved）→ 測試開始 → 借出（loaned）→ 測試完成 → 歸還
- 排程走到終止狀態（取消／異常／刪除）一律走 `_release_schedule_fixtures`：預約的丟掉、借出中的歸還並記時間；測試完成時同樣自動歸還
- **手動中止不歸還治具**：測試被停掉時排程還沒結案、東西也還在人手上，預約與借出都原樣保留，等人員接續條件或取消排程時才由上面那條釋放
- **治具保管人的唯一寫入口是 `PATCH /api/fixtures/{id}/keeper`**（指定人員）。`FixtureUpsert`（新增／編輯治具）**不收 `keeper_name`**，而且 `extra="forbid"`：多送直接 422，不收下再忽略——忽略等於「回你成功、其實什麼都沒做」，那正是這個欄位原本的病（兩個寫入口、顯示優先用人員那邊的名字，於是在編輯治具改保管人會存進 DB 卻不改變畫面）。`Fixture.keeper_name` 降為顯示快照，只由 `set_keeper` 與 Excel 匯入寫入；人員被刪除時外鍵 `SET NULL`，留下這個名字當「未連結人員」的線索
- **Excel 匯入是唯一還會產生「未連結文字保管人」的入口**：名字剛好對到一位在職人員才連（顯示名稱沒有唯一限制，同名或查無此人一律留文字、不猜是哪一個）。匯出要寫那個人**現在**的顯示名稱而非快照——匯出的檔案會被改過再匯回來，那時是拿名字對人，寫舊名字會讓改過名的人對不回自己
- **匯入只覆蓋表格裡真的有的欄位**（含現有數量）：欄位不在表格上就不要動它。以前是整份覆蓋，拿一份只有數量的表格來更新庫存，會順手把備註、廠商、保管人清空，保管人那一項還等於繞過畫面上的清除確認
- **匯入的「現有數量」「缺貨數」留白等於沒填**：原本的數字不動，新治具才當 0。看不懂、不是整數或負數就回 400、整份不匯入，並寫出第幾列哪一欄，**不得給預設值繼續匯**——以前錯字一律當 0，畫面說匯入成功，庫存卻沒了
