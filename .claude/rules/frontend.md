# 前端慣例

## 檔案放哪

目錄結構自己 `ls`，這裡只列看不出來的規矩。

- 頁面元件（`SOPPage`、`FixturePage`、`SchedulePage`、`MaintenancePage`、`UsersPage`、`ErrorLog`、`ExecutionList`）放 `src/` 根目錄，**不放 `components/`**；`api.js`、`useDeviceWebSocket.js`、`constants.js`、`errorMessages.js` 也在根目錄
- `ControlCenter.jsx` 只負責全局 state + `CenterPanel` + `BannerConfirmBtn` + Modal 組裝，不放頁面／面板元件定義
- AI 相關元件在 `src/ai/`，不在 `components/ai/`
- 純邏輯共用函式放 `src/utils/`，新增前先看有沒有現成的

## 時區陷阱（踩過，不要再踩）

- 送「到期日」這種以天為單位的期限用 `endOfLocalDay`，它給的是本地當天 23:59。送午夜會讓台北早上 8 點就判逾期
- 要後端照「本地的今天」查（如今日到期）就用 `localDayWindow` 把日界算好再傳，後端只認 UTC
- 取日期用 `localDateStamp`，**不要寫 `toISOString().slice(0,10)`**——那是 UTC，台北凌晨會少一天
- 判斷一支 utility 有沒有人用，不能只 grep 原名：`constants.js` 會把 `parseUTC` 改名成 `parseUtcDate` 再轉出去，要連別名一起找

## 後端代碼不要直接顯示給使用者

畫面上不得出現後端的內部代碼（設備狀態、`sim_phase`、異常類型這一類），一律經對照表翻成中文。
這條擋的是「使用者得先看懂英文 enum 才知道現在怎麼了」。

- **對照表放哪**：設備狀態與相位在 `constants.js`（它已經有 `SIM_PHASE_LABEL`、`deviceStatusZh`、
  `deviceStatusBadge`；狀態那張 `STATUS_CONFIG` 只給同檔案那兩支包裝函式用，不對外。相位名稱一律走
  `simPhaseLabel`，不要直接查 `SIM_PHASE_LABEL`：只有低溫的測試，保持階段也叫 `dwell_high`，照表翻
  會在 -25°C 時寫「高溫保持」，那支函式用目前溫度改說「低溫保持」）；其他領域
  的放 `utils/`，`utils/maintenance.js` 與 `utils/errorTypes.js` 是範本。同一份代碼不要在兩個
  地方各翻一次——畫面一律走包裝函式，不要自己查表
- **沒收錄的值要看得出來**，不能變空白、也不能只把原碼丟出去：寫成「其他異常（原碼）」「未知類型（原碼）」
  這種形式。空白比顯示英文更糟——使用者看到的是「這裡本來就沒東西」，不是「有東西我看不懂」
- **名稱要去查資料、不是查對照表的，同樣不准把代碼丟出去**：測試條件的名稱來自法規資料
  （開放、會增減，沒有 enum 可列），查不到時一律走 `utils/conditionName.js` 寫成
  「未知條件（原碼）」。這種函式對任何輸入都有答案，不存在「漏收一項」，所以不需要
  上面那種前後端同步測試，用單元測試釘住每個分支就夠。**注意後端查不到時回的是 sop_id
  本身**（`schedule_service._get_condition_names`），所以「名稱剛好等於代碼」要當成沒查到
- **API 只回代碼、不回名稱時，由畫面自己對出名稱**：條件銜接那支（`POST /confirm-condition`）
  只回 sop_id，但按下去的畫面手上本來就有整筆排程，用 `conditionNameFromSchedule` 對位置。
  成功的 toast 是使用者唯一會看到的說明，寫代碼等於沒說
- **需要原碼除錯就放 `title`**，不要放進可見文字
- **判斷仍然用代碼**，不要拿中文字串當條件。顯示走對照表、邏輯走 enum，兩件事分開
- **排程狀態是例外**：後端 `ScheduleStatus` 的值本來就是中文（待審核／已確認／進行中……），直接渲染即可
- 漏收一個不會有任何錯誤訊息，只會安靜地少一塊。相位那份由
  `backend/tests/test_sim_phase_labels.py` 擋著，校驗狀態那份由
  `backend/tests/test_calibration_status_labels.py` 擋著；新增對照表時想一下同樣的漏法要怎麼擋。
  **擋法是後端先有一份可以列舉的權威**（`SimPhase` 那種 `Literal`、`CalibrationStatus` 那種
  `StrEnum`），測試再拿它比對前端的表。值散在 `if/elif` 裡的字串就沒有東西可以比，
  只釘死字串的前端測試擋不住後端新增一個值

## 可點的東西一律用 `<button>`

普通方框綁 `onClick` 不算入口：Tab 停不上去、Enter 按不動，螢幕閱讀器也不會說那是按鈕，
而用滑鼠測完全看不出來。`client/eslint.config.js` 的 `no-restricted-syntax` 會擋
（用 ESLint 內建規則，不裝 a11y 外掛），CI 的 lint 就會紅。

- **按鈕不能包按鈕**（瀏覽器與螢幕閱讀器會分不清按的是哪一顆），所以卡片或列裡已經有別的按鈕時，
  不得把整塊改成 `<button>`。這種情況整塊的 `onClick` 保留當滑鼠便利，列內放一顆真的按鈕當鍵盤入口，
  並在 `onClick` 那行加 `eslint-disable-next-line` 寫出入口在哪，不要只是關掉。
  範例：`SchedulePage.jsx` 的專案號碼、`DeviceCard.jsx` 的設備編號、`FixturePage.jsx` 的批次時間
- **每加一個 `eslint-disable`，就要在 `tests/e2e/specs/keyboard-navigation.spec.js` 補一條走那個入口的
  測試**：disable 註解是宣告，不是保證。lint 只看得到語法，「那一列裡真的有一顆能用的鍵盤入口」只有
  瀏覽器驗得到
- **按鈕的名稱要說得出按下去會發生什麼**。只有欄位值（例如一串專案號碼）聽的人不知道那是入口，
  用 `aria-label` 補成「開啟 X 的排程詳情」。名稱也要含得住畫面上看得到的字
- **焦點外框由 `index.css` 的全域 `:focus-visible` 提供，元件不得自己寫 `outline: "none"`**：
  inline style 蓋得過樣式表，寫了那個欄位就再也沒有焦點指示，而畫面上完全看不出來
- **表達「目前選中哪一個」用 `aria-current`，不要用 `aria-pressed`**：後者是開關按鈕（按第二次會
  彈起來），單選清單用它會被念成「已按下」卻取消不掉，未選中的每一個還會多念一次「未按下」
- **展開／收合要給 `aria-expanded`，排序表頭要給 `aria-sort`**；純裝飾的箭頭與圖示標 `aria-hidden="true"`，
  否則螢幕閱讀器會把方向唸兩次
- **`title` 不能當名稱用**：它只在滑鼠 hover 時出現，鍵盤聚焦不會觸發，輔助技術也常常整段跳過。
  要給名稱就用 `aria-label`，`title` 留給滑鼠（`GanttChart.jsx` 兩個都給）
- **表格列裡的動作鈕吃 `common.js` 的 `btnRowAction`（刪除用 `btnRowDanger`），最小點擊高度 32px**，
  呼叫點只覆蓋顏色，不要自己寫 `padding` 與 `fontSize`。以前每一頁各寫一種尺寸，最小的一種只有
  10px 字、上下 1px 內距。`btnRowDanger` 的外框刻意是中性色、只有文字是紅的——紅框配紅字在一排
  小按鈕裡會變成最顯眼的一顆，等於把視線引去點最不該點的。名字帶 `Row` 是因為這兩件事都只在
  「一排小按鈕之中」才成立，頁面層級的危險按鈕不要拿它去用。
- **那一組按鈕要包在 `rowActions` 容器裡，刪除排最後並多給 `marginLeft: 8`**：誤觸最常落在相鄰的
  那一顆，而刪除不能是那一顆。間距是容器的 `gap` 加上這個 `marginLeft`，只釘按鈕那一半的話，
  同一條規則在不同頁會算出不同距離（改成共用容器之前是 16／14／8px 三種）。整格只有刪除一顆時
  沒有前一顆可以拉開，就不加 `marginLeft`，也不需要容器。
- **列動作放不下要改的是欄寬，不是讓它換行**：`rowActions` 是 `flexWrap: "nowrap"`，因為換行會把
  刪除甩到第二行的最前面、正好落在第一顆正下方，拉開的距離等於沒有。治具總表一開始是 auto layout，
  欄寬由內容撐開，`ResizableTh` 的 `defaultWidth` 只是空間夠時的建議值；使用者開始拖欄線才切成
  fixed。**不要讓初始版面回到 `tableLayout: "fixed"`**：沒給寬度的數字欄會被寬欄擠到剩半個字。它的左右內距比其他表格窄
  （`mainTh`／`mainTd`），1280 寬才放得下整列；加欄位或加動作後跑
  `tests/e2e/specs/fixture-table-width.spec.js`。
- 治具總表、維護頁的兩張表、人員、訪客 Token、採購單、維護時段，由
  `tests/e2e/specs/row-action-hit-area.spec.js` 量實際幾何守著：點擊高度、有沒有被擠到第二列、
  刪除跟前一顆隔多遠。lint 看不出「按鈕被改小」，畫面上也只是小一點、擠一點，沒有東西會紅。
  **新增用到列動作的頁面時，一併把它加進那支測試**，不然那一頁沒有任何東西擋著——後面三處
  就是這樣漏掉的，補進去之前它們的間距沒有任何東西在看（BUG-016）。

- **div 改成 button 版面會變**：按鈕預設置中、寬度縮到內容大小。滿版的清單項要自己補
  `display: "block"`、`width: "100%"`、`textAlign: "left"`，不然文字會忽然跑到中間

## 佈局上不可改的決定

畫面現在長什麼樣，打開 `ControlCenter.jsx` 就看得到；這裡只列改動前要先知道的決定。
新增決定時放進下面對應的小節，不要接在整段最後——同一類的規則散開之後就沒人找得到。

### 版面本身

- **版面只支援電腦寬度，不做手機版**：寬度 767px 以下開站時由 `components/MobileNotice.jsx` 先顯示「建議用電腦開啟」，按「仍要繼續」照樣能進。只在開站時判斷一次，之後把視窗拉窄不會蓋掉畫面（`tests/e2e/specs/mobile-notice.spec.js`）
- **不用這幾種純裝飾**：卡片左側的粗色條（要表示「這張要注意」就給整圈淡色外框加底色，SOP 頁用 `SOPPage.css` 的 `.operation-box.warn`）、每一列都掛同一個徽章（全部一樣時在標題講一次，有差異時才逐列標，見 `StepList.jsx`）、字距拉開的大寫英文小標、無限循環的脈動動畫。這些不帶資訊，只讓畫面看起來像範本生成的，而且會稀釋真正需要注意的地方。顏色或閃爍真的在傳達狀態的不算（頂部橫幅等待確認時的閃爍框線）
- FixturePage 固定**只有 2 個 tab**（治具總表／記錄）。**不**另設借出中、逾期、採購、損壞等獨立 tab——借出資訊整合在總表展開列，採購整合在記錄 tab
- SchedulePage 的甘特圖是 `flexShrink:0` 固定區塊（308px），永遠可見，**不可改為可捲動**
- 「紀錄」與「感測器 QC 控制圖」是 Modal，不是 tab；state 放在 ControlCenter 主元件
- SchedulePage **不另設狀態圖例列，也不另設待審核隊列區塊**：狀態顏色由篩選鈕在選中時呈現（與甘特圖共用 `STATUS_COLOR`），待審核那筆在下方表格本來就有，上面再列一次是同一份資料出現兩次
- 設備卡的**校驗徽章自己占一行，不得放回頭部那一列**（`DeviceCard.jsx` 的 `CalibBadge`）：它的字數會變（「校驗即將到期」比「校驗逾期」多兩個字）又不能斷字，擠在編號那一列時會把右邊的 QC 圖與狀態推出卡片外框，或反過來壓在按鈕底下。那一行連同間距由 `CalibBadge` 自己出，**呼叫點不要再包一層**——狀態是 `ok` 時它回 null，外面包的話會留下一個看不見卻占 3px 的空行。`tests/e2e/specs/device-card-layout.spec.js` 量實際幾何守著
- **左欄寬 180px，是照最長的狀態字「收尾降溫中」算的**（`LeftPanel.jsx`）：155px 時那個狀態一出現，同一列的設備編號就被擠成「CH-」「01」兩行；只禁止編號換行的話，換成整列被撐出卡片 6px。要縮回去或加長狀態名稱，先看 `device-card-layout.spec.js` 那條收尾降溫的測試
- **設備卡不重複講標題列已經講過的事**：狀態（收尾降溫中、緊急停止中）在標題列、溫度與相位在第二行、收尾時測試名稱那行換成後端寫的收尾說明（「排程取消，降溫收尾中...」才多帶了原因，其餘一律是「系統自動降溫收尾中...」）、等待確認時只留「⚠ 等待確認」與按鈕，不再多一行「排程尚未結案」。以前收尾時底下還多兩行「目前溫度」「正在自動降溫到 25°C」、緊急時多一行「⚠ 緊急停止」，一張卡擠到七行

### 彈出視窗

- **一律用 `components/ModalFrame.jsx` 當外框，不要自己寫「背景 div + 擋冒泡」**。以前九個視窗各寫一份，於是三件事沒人做：Esc 關不掉、開啟時焦點還留在已經被蓋住的那顆按鈕上、關掉之後焦點也回不去。外框負責遮罩、`role="dialog"`、Esc、焦點進出，以及「標題不動、內容捲、底部操作區不動」三段結構。治具頁與排程頁各有一支外殼（`fixture/ModalShell.jsx`、`schedule/ScheduleModalShell.jsx`）包在上面給外觀，同頁新增視窗沿用那兩支。唯一不套外框的是 SOP 的「🚀 確認啟動」（`SafetyChecklist.jsx`）：它的遮罩只蓋住 SOP 操作區、不是整頁，所以只接 `useEscapeToClose`，其餘三件事沒有——要動它的話是把遮罩定位開成 prop，不是再手寫一份
- **`title` 是必填的**：它同時是螢幕閱讀器唸出來的視窗名稱與 E2E 的定位依據。標題寫在內容第一行的普通文字不算，輔助技術認不出那是一個視窗
- **取消／送出那一排放 `footer`，不要留在內容裡**：留在內容裡表單一長就跟著捲出畫面，使用者得先捲到底才找得到主要動作。內嵌在內容中的表單按鈕不算（`ManageBlockedPeriodsModal` 的新增時段就留在原位）
- **高度上限交給外框，不要不設**：沒有上限的話內容一高就往視窗上下溢出，而且不會有捲軸，等於按鈕根本到不了——比捲走更糟
- **不做完整的焦點鎖**（Tab 到最後一顆繞回第一顆）。焦點移進去、Esc、關掉還回去已經解掉絕大部分，焦點鎖要處理的邊界情況多、收益低
- **原本不能點背景關閉的視窗，換外框時要傳 `closeOnBackdrop={false}`**（目前只有 `UsersPage` 的人員視窗）：不要因為換外框就多一條「按到空白處把填到一半的東西丟掉」的路

### 確認視窗

- **站內只有一支確認視窗**：`components/ConfirmModal.jsx`。**不要在頁面檔案裡自己再寫一支**，也不要用瀏覽器原生的 `window.confirm`。以前 UsersPage 自己有一支同名的，結果人員管理頁的兩個確認視窗跟站內其他九個長得不一樣、能力還互補（一邊有標題與危險分級，一邊有送出中停用），而同名也會讓人誤以為在讀共用元件。呼叫時**一定要給 `title`**，那個字同時是視窗標題與 `aria-label`；送出中要擋重複送出就給 `confirmDisabled`，但**取消鈕不跟著停用**——送出沒有逾時可靠，卡住時至少還有路可以離開
- **刪除的確認訊息要寫出刪的是哪一筆**：確認視窗蓋住的正是操作人員要核對的那一列，只寫「確定刪除？」的話，點錯列時最後一關也救不回來。採購單寫治具與數量、排程寫專案與樣品、維護紀錄寫設備與類型與日期（`FixturePage.jsx` 的 `PurchaseTab`、`ScheduleDetailModal.jsx`、`MaintenancePage.jsx`）
- **失敗不要把確認視窗關掉**：只有成功才收掉視窗並講出動到的是誰，失敗留在原地並寫出具體錯誤（`UsersPage.jsx` 的刪除人員與撤銷 Token 是範本）。失敗還收掉視窗的話，畫面會回到一個看起來已經處理完的列表，但那筆其實還在
- 「⏹ 正常停止」一律先開確認視窗（`SOPPage.jsx` 的 `handleAction`）：它會跳過剩餘步驟、立刻降溫，沒有復原鍵。**緊急停止、以及緊急後的「確認安全，開始降溫」維持單擊立即生效**——後者送出的動作也叫 `normal`，所以判斷要看 `isEmergency`，不能看動作名稱
- 治具歸還一律開 `ReturnModal`（選正常／損壞／遺失、填備註、改實際歸還日，損壞與遺失要二次確認），不在列上直接送出
- 刪除設備不可用時段一律開 `ConfirmModal`（`ManageBlockedPeriodsModal.jsx`），訊息要列出設備、起訖與原因：那一列同時擋著排程排入與現場啟動測試，刪掉等於把鎖拿掉，而畫面上只會看到一句「已刪除」
- 採購「確認到貨」一律開 `ConfirmModal`（`FixturePage.jsx` 的 `PurchaseTab`），列出治具、到貨數量與「庫存 X → Y」：一按同時改採購狀態與治具庫存，而 `arrived` 是終態，畫面上沒有回到待採購的路

### 畫面要說出實話

- 寫入成功後**必須呼叫對應的資源 callback 立即失效**（`fixtureSummary`、`scheduleCounts`、`calibrationStatusMap`、`usersSummary` 都由 ControlCenter 持有）。30／60 秒 polling 只是背景與跨瀏覽器變更的 fallback，不能拿它當主要更新手段。**左欄的摘要面板一律只負責顯示，不自己抓資料**：面板自己抓的話，寫入的那一頁沒有管道通知它，畫面上就會變成「表格更新了、toast 也說成功了，左欄的數字要等下一次輪詢才跟上」
- **列表讀不到資料時不得顯示成「尚無○○」**：載入中、讀取失敗、真的沒有資料是三種情況，共用同一句話會讓後端斷線看起來像資料本來就是空的。訪客 Token 那張最嚴重——讀取失敗會顯示「點擊「+ 生成」建立第一個」，等於在系統故障時請管理者再發一把憑證。三態一律用 `components/ListState.jsx`：`ListState` 放一般容器、`ListStateRow` 放表格（欄數要跟表頭一致）、`StaleBanner` 用在「手上有舊資料但這次更新失敗」。**失敗不要清空既有資料**，留著並在上方標明那是上一次讀到的，清掉會像資料被刪光了。錯誤區塊的按鈕叫「重試」不叫「重新整理」：稽核面板工具列本來就有一顆「重新整理」，讀取失敗時兩顆會同時出現在畫面上
- **摘要數字讀不到時要換掉整個值，用 `ListState.jsx` 的 `UnknownStat`**：數字比清單更會騙人——它永遠顯示得出來，而「0」跟「真的是 0」長得一樣。異常看板的「緊急停止次數 0」在後端掛掉時就是這樣，等於在故障當下說系統沒有異常。`aria-label` 的「X：讀取失敗」是 E2E 的定位依據，改文案要一起改測試。目前的呼叫點是 `ErrorLog.jsx` 的三張統計卡加標題旁的筆數徽章，與 `UsersSummaryPanel.jsx` 的兩個數字
- **選單的選項來源讀不到，也算「說出實話」的範圍**：一個零筆的下拉看起來像系統沒建過那種資料，所以**選單絕不可以安靜地變空**。選單就是該區塊主體時整段換成 `ListState`（`SOPPage.jsx` 的法規、`NewScheduleModal.jsx` 的治具）；選單只是表單裡的一格時用 `ListState.jsx` 的 `FieldLoadError` 掛在它下面（`LoanModal.jsx` 的借用人、`SetKeeperModal.jsx` 的保管人），不要自己寫那一行——它要負責的三件事手寫很容易漏：訊息走 `describeLoadError`、`role="alert"`（這行是非同步冒出來的，沒有它，Tab 到空選單只會聽到一個選項卻不知道為什麼），以及**一定要有重試**。借用人是必填欄位，讀不到又沒有重試，整個視窗就變成只能關掉重開的死路
- **失敗原因要講得出來，一律用 `utils/loadError.js` 的 `describeLoadError`**：它會避開 `api.js` 攔截器在翻不出來時塞回去的籠統句子（「操作失敗，請稍後重試」），改用狀態碼講具體，所以真的 500 會顯示「伺服器錯誤（500）」而不是那句廢話。下載也走同一支：呼叫 `utils/download.js` 的 `downloadOrFail`，訊息要送 toast 還是寫在畫面上由呼叫點決定。`downloadBlob` 刻意不對外公開，就是為了不要再長出一個失敗時什麼都不說的下載。走原生 fetch 的呼叫（AI 串流要邊收邊顯示，用不了 axios）沒有攔截器幫忙翻 detail，改用同一支檔案的 `describeResponseError`：它把 `Response` 的 body 取出來之後接回同一套狀態碼對照，不要再抄一份。那條路的 401 也得自己接——呼叫 `api.js` 的 `handleUnauthorized`（清掉登入痕跡並回登入頁，要清哪幾個鍵列在 `utils/session.js`），否則 Token 過期只會在畫面上留一句話，人還留在已經失效的畫面上
- **複製到剪貼簿一律走 `utils/clipboard.js` 的 `copyText`**：它先試 clipboard API、失敗再退回 `execCommand`，回傳有沒有成功。以前訪客 Token 與 AI 訊息各寫一份，AI 那份有退路、Token 那份沒有——偏偏 Token 才是提示一關就再也看不到的那一份，而 clipboard API 在非安全來源（拿區網 IP 開前端）根本不存在。**失敗一定要說出來**：兩條路都不通時按鈕完全沒反應，跟按到壞掉的鈕分不出來。要不要再把文字選起來讓人自己按 Ctrl/Cmd + C，由呼叫點決定（訪客 Token 有，因為那一串關掉就沒了）。
- **寫入成功一定要說出來**：操作結果一律走 `useToast` 的 `showToast`。同一個畫面有的成功分支有、有的沒有，等於在告訴人「這次沒成功」——排程的「儲存備註」就漏過，只有失敗會講話，成功是沉默的，使用者只能再按一次。`ToastContainer` 是站內唯一的 live region（`role="status"`），走 toast 才唸得出來；**不要另外做通知元件**，那會繞過這件事
- **成功之後要讓按鈕反映新的狀態**：例如「儲存備註」在內容跟存進去的那份一樣時就停用，否則同一份內容按第二次，畫面給的回饋跟第一次一模一樣，人分不出到底存到沒有
- **必填欄位要在填之前就看得出來，缺欄位時要說出缺的是哪一欄**：標籤補 `*`（`UsersPage.jsx` 的「姓名 *」「角色 *」、`NewScheduleModal.jsx`、`MaintenancePage.jsx`、`CreatePurchaseModal.jsx` 都有）。送出時缺欄位就寫出訊息，**不得靜靜地 `return`**——按了完全沒反應的畫面，使用者分不出是按鈕壞了、系統卡住還是自己少填，登入頁（`App.jsx`）以前正是這樣。**也不要改用停用主要按鈕代替**：那顆通常已經用 `disabled` 表示「送出中」，兩種意思疊在同一個灰色外觀上，而且灰掉的按鈕仍然沒說出缺哪一欄。**把焦點移回缺的那一欄目前只有登入頁在做**，因為它的欄位沒有標籤、訊息又在卡片最底下，不移焦點使用者得自己找回去；其他表單只有 `setError`（`MaintenancePage.jsx` 走 toast），不要為了這條回頭去改它們。登入頁不加星號——那裡只有 placeholder，沒有標籤可標——訊息掛在共用的 `role="alert"` 區塊上，因為登入前沒有 toast 可用。
- 月盤點**不得靜默排除品項**（`StocktakeModal.jsx`）：有借出或預約在外的品項現場數不到完整數量、不能盤，但要列成「未納入」並寫明原因，且「涵蓋數 + 未納入數 = 治具總數」；完全沒有可盤項目時停用「完成盤點」，不能讓人按下去得到「正常 0、差異 0」的假成功。「能不能盤」一律用 `utils/fixtureStatus.js` 的 `isStocktakeCountable`，治具列的快速盤點與盤點批次的新增選單也用它；**不要拿徽章那個字判斷**（`fixtureBadgeStatus` 只挑一個字，「即將不足」會蓋掉借出）
- **盤點存檔失敗時要說清楚算存了還是沒存**，一律用 `utils/stocktakeCorrection.js` 的 `stocktakeFailureHint`：伺服器有回錯誤就是整批退回，可以直接再送；沒收到回應時可能已經存好了，不能說「沒有生效」，要請人重新整理頁面再看（畫面上那份紀錄是舊的）。失敗後要留著填好的數字並重抓治具清單，途中被借走的那種才會移到「未納入」，不然照原樣再送還是被擋
- 排程詳情的「▶ 立即開始」與「開始第 N 條件」，在設備非待機、正落在維護時段，或同台還有另一筆排程沒結案時**一律停用並就地寫出原因**（`ScheduleDetailModal.jsx` 的 `describeDeviceReadiness`）：畫面手上已經有設備現況，還讓人按一次注定被後端拒絕的操作，只會讓人以為是排程壞了。**後端檢查不得因此移除**，那層擋的是競態

### 「維護中」和「身上有排程」是兩件事

設備清單送兩組欄位，不要把它們合起來看：**`maintenance_blocked` / `maintenance_reason` /
`maintenance_end_at` 是維護時段**，會擋住啟動；**`running_schedule_note` 是這台身上還有沒結案的
排程**，只是一句說明，不代表設備不可用。那筆沒結案時，後端的手動啟動與排程啟動都會等它結案
（`schedule_service.running_schedule_for_device`），但那是「要等別筆」，不是「設備壞了」。

- **要不要標成「不可用」，一律只看維護**。目前的呼叫點是設備卡的紅色徽章與 🔒 原因、
  SOP 面板的鎖定訊息與測試選擇區、頂部的「不可用」計數、排程詳情的指派下拉與兩顆開始鈕。
  兩顆開始鈕另外還會因為同台有另一筆進行中排程而停用，判斷用排程清單，不讀 `running_schedule_note`
- **「不可用」在每個地方都是紅色，「要等一下」用黃色**：頂部計數、設備卡、SOP 的鎖定訊息、排程詳情都一樣。排程詳情開始鈕下面那個提示框有三種原因共用，只有維護是紅色加 🔒（`describeDeviceReadiness` 回傳 `unavailable`），等別筆排程結案與等設備回到待機是黃色加 ⏳。以前頂部計數是橘色、提示框一律黃色、SOP 鎖定訊息是灰色，同一件事有四種說法
- **`running_schedule_note` 只能拿來顯示**，用中性樣式，不給鎖頭。SOP 面板是唯一的例外：那裡要
  把測試選擇整段收起來並寫出「請到排程頁面操作」，因為後端手動啟動會回 409（`sop.py`），
  留著等於邀請使用者走一條一定被擋回來的路
- **計數的「不可用」要兩個條件都成立：待機中，而且排了維護**，跟設備卡的紅色徽章同一條判準。
  只數旗標的話，正在跑又被排了維護的機器會同時進「執行中」和「不可用」，四個數字加起來比設備
  總數還多，而畫面上只看得到幾個各自合理的數字（`tests/e2e/specs/top-bar-counts.spec.js` 用
  「加總不超過設備總數」守著）
- **推導只做一次**：「有排程掛著、而且現在待機」這條判斷收在 `constants.js` 的 `deviceScheduleNote`，
  設備卡與 SOP 頁共用，`SOPPage` 再把結果傳給 `ControlPanel`；`ControlCenter` 只送設備真正的狀態，
  維護另外走 `liveDeviceMaintenance`。以前四個地方各自從一個混合旗標推導，同一台機器在設備卡、
  頂部計數、排程詳情上半與指派下拉得到四種說法

### 測試何時結束、跑到第幾圈，讀後端的答案

「這台設備幾點空出來」由後端算好放在設備清單的 `estimated_end_at`（後端那份的組成見
`state-machine.md`），**前端不得拿測試條件自己重算**。倒數一律用 `useCountdown.js`，
設備卡與 SOP 左側資訊面板共用它。

- **自己算會少兩段**：測試跑完要回常溫再穩定 30 分鐘，那段設備仍然占用；暫停的時間也要加回去。
  SOP 面板以前用 `generateSP` 的曲線長度自己算，於是暫停時設備卡的倒數停住、面板繼續減，
  穩定期間面板已經顯示 0、設備卡還剩半小時——同一台機器兩個畫面講出不同的結束時間
- **`generateSP` 只負責畫溫度曲線**，不要再拿它的長度當時間來源
- **`sim_cycle` 是「已經跑完幾圈」，不要加一當成「正在跑第幾圈」**：後端在最後一圈結束時就把它
  加到總圈數了，加一會讓三循環的測試跑完顯示 0004/0003，而且一路掛到降溫與常溫穩定結束。
  講法跟同一塊面板的 Step（做完幾步／共幾步）一致
- **步驟勾選與手動模式只顯示後端給的那份**（設備清單的 `completed_step_ids`、`manual_mode`），不要在瀏覽器裡
  自己推哪一步做到了。勾選要等後端存成功才改畫面，存失敗就用 toast 說出原因，不留下假的勾。
  手動模式是整台設備的狀態，訪客也看得到，所以能不能勾要另外看是不是管理者（`StepList.jsx` 的 `editable`）
- **正在跑哪個測試也只讀設備清單的 `active_sop_json`**，SOP 頁不留副本：以前留了一份，從別處停掉或換了測試時，
  畫面還停在舊的步驟清單。只在執行中與暫停時顯示步驟；收尾降溫時後端還留著這個欄位（算降溫速率要用），
  不能據此把步驟清單叫回來。執行紀錄的內容由後端存，畫面不送步驟、時間或操作人員
- **「💾 儲存並下載報告」留在設備頁，不要拿掉**：步驟全部勾完就出現，不用等測試跑完，開手動模式除錯時靠它馬上拿報告。
  按下去只是請後端先存結果；存過沒有看設備清單的 `saved_execution_id`，有值才顯示下載與補照片，畫面不自己記
- 這幾格的格式化收在 `utils/executionInfo.js`（`formatFreeTime` / `formatCycle` / `formatStep`），
  寫在 JSX 裡的話錯了不會有東西紅；`client/src/__tests__/executionInfo.test.js` 釘著那個加一

### 排程跑到第幾條件，只有一份解讀

`utils/scheduleProgress.js` 是唯一的來源，設備卡、頂部橫幅、SOP 頁的等待確認卡、排程詳情與
甘特圖都吃它，**不要在第六個地方自己讀 `current_condition_index`**。

- **設備停下來等人確認時，畫面不得宣稱誰完成了**。後端那個索引在測試自然跑完時加 1、被人按停時
  原地不動，排程資料分不出是哪一種，所以那個當下只說下一步能做什麼（`conditionProgress` 的
  `actionLabel` / `nextConditionName`）。以前各畫面自己加 1 再顯示，單條件測試跑完會寫成
  「第 2/1 條件」、三條件寫成「(4/3)」，被按停的還會寫「條件 1/1 已完成」——那時一條都沒完成
- **「這台是不是停著等人確認」用 `isWaitingForConfirm`，一定要連設備狀態一起看**。只看「有沒有
  排程掛著」的話，緊急停止中的機器也會冒出「開始第 N 條件」，而那個畫面正是不該有任何開始測試
  入口的時候（`tests/e2e/specs/emergency-screen.spec.js` 守著）
- 後端 `running_schedule_note` 同理不報進度（只在設備待機時顯示，那時沒有哪一條正在跑），
  進度與下一步一律由前端這份資料講

### 一件事只有一個入口

- 治具總表「借出」那格是**一顆有文字的按鈕**（`FixturePage.jsx`），不是可點的數字：它是借用明細與「歸還」的唯一入口，只放一個 9px 三角形的話，找不到的人會以為系統沒有歸還流程。數量 0 時不給按鈕。明細只列手動借出，按鈕上的數字還含排程借走的，差的那幾件要在明細下方講出來（`utils/fixtureStatus.js` 的 `scheduleLoanedQuantity`），不然看起來像少了資料
- 治具保管人一律從列上的「保管人」（`SetKeeperModal.jsx`）**選人員**設定；新增／編輯治具（`AddEditModal.jsx`）裡的保管人欄位是**唯讀**，且新增時不顯示（那時還沒有列可以按）。**不要把可輸入的保管人欄位加回去**：以前兩個入口寫到不同地方，在編輯治具改了保管人會存進 DB 卻不改變畫面。清除保管人一律開 `ConfirmModal` 並寫出清掉的是誰。名字存在但沒連到人員時（舊資料或匯入對不到人），列表與設定視窗都要標成「未連結人員」，不能跟正常設定過的長得一樣

## DateTimePicker / DatePicker

- 不使用 `type="datetime-local"` 或 `type="date"`，跨瀏覽器/裝置行為不一致
- `DateTimePicker`（SchedulePage）：兩行，上行年月日，下行時分；value 格式 `YYYY-MM-DDThh:mm`
- `DatePicker`（FixturePage）：單行年月日；value 格式 `YYYY-MM-DD`
- 月份變更時兩者皆自動 clamp 日期不超過當月最大值

## 色彩 Token 與共用 Style

- 色彩 token 集中在 `client/src/styles/theme.js`，export `C` 物件
- **一般文字最暗只能用到 `textMuted`（`#8b949e`）**：這幾種深色底上 WCAG 要求 4.5:1，它已經是最暗的合格值。以前有兩階更暗的灰（`#484f58` 只有 2:1 上下、`#6e7681` 只有 3.3～4.1:1），左欄 9～10px 的標籤用它們幾乎看不見，而畫面上只是「比較淡」，沒有東西會紅。`textDisabled` 只給停用中的文字（WCAG 不要求停用元件的對比度）與不是文字的細框線用。`client/src/__tests__/themeContrast.test.js` 驗的是 token；寫死在元件裡的色碼它看不到，那一半由 `client/eslint.config.js` 擋住把這兩個灰色直接寫成 `color`／`fill`（停用時的三元式不會被擋）。lint 只認得這兩個已知的灰色，所以新文字一律用 token
- **紅色只留給逾期、緊急、錯誤、不可用（維護中）與刪除**，下面這些不用紅色，以前都踩過：
  - 角色與一般計數：人員頁的「管理者」以前是紅標籤、左欄的管理者人數也是紅字，每一列都像在報警，真正的警示反而被稀釋。頂部列的「管理者」是綠色、「訪客模式」是橘色，那是在區分目前的登入模式，不是同一件事
  - 正常結案的狀態：排程「已取消」是人員選的結案，用中性灰（`scheduleUtils.js` 的 `STATUS_COLOR`），取消原因也不放進錯誤框；以前是紅色，看起來比真的出事的「異常」（洋紅）還嚴重
  - 為 0 的警示計數：異常看板的緊急停止次數與紀錄筆數，跟站內其他計數一樣大於 0 才紅
  - 管制圖的資料線：紅色只給超出管制的點與管制界限，溫度線在 QC 圖裡用橘色（`SensorQcChart.jsx`）。其他地方的溫度數值照慣例維持紅色（SOP 頁的溫度趨勢圖、異常紀錄表的溫度欄），那裡沒有要跟它區分的紅色警示點
- 共用 style 物件在 `client/src/styles/common.js`：`thStyle`、`tdStyle`、`btnPrimary`、`btnSecondary`（頁面上其餘的新增，見下一條）、`fontMono`（inline 樣式的等寬字；只寫 `"monospace"` 在 Mac 上會變成 Courier。沒寫樣式的 `code`／`pre`／`kbd` 由 `index.css` 的同一組字型接手）、`btnRowAction`（表格列裡的動作鈕）、`btnRowDanger`（列裡的刪除，由 `btnRowAction` 衍生）、`rowActions`（放那一組按鈕的容器）、`btnBare`（長得像純文字的按鈕用這支；以前各自 inline 寫，同一批改動裡四個呼叫點就出現三種寫法）
- **頁面工具列上的「新增」類按鈕分兩級**：工具列上只放一顆實心的主要動作，用 `btnPrimary`（治具頁的「借出登記」、排程頁的「申請排程」），其餘新增一律用 `btnSecondary`（藍框）。以前同樣是新增有五種樣式（實心綠、實心藍、藍框、綠框、灰框），看不出哪一顆才是這一頁最主要的事。視窗內的按鈕（排程類視窗照用 `scheduleUtils.js` 的 `primaryBtn`）與表格編輯模式裡跟「取消／儲存」排成一組的按鈕（如批次盤點的「＋ 新增一筆」）不在這條範圍
- schedule/ 元件的 modal 共用 style（`inputStyle`、`labelStyle`、`primaryBtn`、`cancelBtn`、`STATUS_COLOR` 等）在 `scheduleUtils.js`，已引用 `C`
- 停用外觀（`opacity: 0.5` + `cursor: not-allowed`）在 schedule/ 元件用 `scheduleUtils.js` 的 `disabledStyle`。站內其他地方目前各寫各的（`ConfirmModal` 用 0.6、`FixturePage` 用 0.7），沒有統一，不要以為有一份全站共用的
- 新增元件：用 `C.token` 取代 hex literal；用 `common.js` export 取代重複的 button/input style 定義

## 注意事項

- 不在 ControlCenter 以外新增全局狀態
- 新增頁面要加入 Tab bar，並在 LeftPanel 加對應的側欄內容
