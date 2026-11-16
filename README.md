# 客服助理 Robot 移植版

這是依原專案的公開功能描述獨立重做的模板，包含 LINE 後端、管理後台、資料來源對照與虛構資料。適合一家公司一個環境。使用 Node.js 24 及內建 SQLite，免安裝套件。

## 先在自己的電腦試跑

1. 解壓縮，確認 `node -v` 顯示 v24 或更新。
2. 在含有 `package.json` 的資料夾開啟終端機，執行 `npm run demo`。
3. 瀏覽器打開 [http://127.0.0.1:3000](http://127.0.0.1:3000)，點「進入後台」。本機示範會在記憶體裡存資料，關掉程式後重置。
4. 到「指令試跑」，用客服小安輸入 `我的案件`。切換到未綁定身分，測同一個指令。
5. 到「出貨公告」，輸入日期及兩行虛構進度，先存草稿，再回試跑輸入 `最近出貨`。回後台發布，重查一次。
6. 輸入 `雙週報 2026-11-01 2026-11-14` 可以看到本期處理 3 件、新增 2 件。用主管身分輸入 `全體雙週報 2026-11-01 2026-11-14` 查看團隊總計。

Windows 和 macOS 使用相同指令。測試指令為 `npm test`。

## 功能與角色

| 角色 | LINE 可用功能 |
|---|---|
| 未綁定 | 取得自己的 LINE ID |
| 一般同事 | 場次出貨、已發布出貨公告 |
| 客服 | 加上工單搜尋、自己的案件與雙週報 |
| 主管／管理員 | 跨人員搜尋工單、查全體雙週報 |

後台使用另一組管理密碼，可新增、停用、移除綁定，存草稿、發布公告、查報表、儲存人工補充與檢查工單異動。LINE 的個人報表與後台共用四個人工欄位，依同一人員名稱與日期區間讀取。正式 LINE 指令限一對一聊天室。客服跨人員查案預設關閉，可用環境變數明確開啟。

| 指令 | 例子 |
|---|---|
| 我的 ID、幫助 | `我的 ID` |
| 我的案件、查工單、搜尋案件 | `查工單 DEMO-001` |
| 場次出貨、最近出貨 | `出貨 1105`、`最近出貨 1105` |
| 雙週報、全體雙週報 | `雙週報 2026-11-01 2026-11-14` |

## 換一家公司的步驟

1. 複製 `.env.example` 成 `.env`。為新公司建立專用的持久化目錄和空白 SQLite 路徑 `DB_PATH`。正式環境由 `npm start` 啟動，第一次會建立表結構。
2. 複製 `examples/company-source.example.json` 成根目錄的 `company-source.json`。檢查 `SOURCE_CONFIG` 指向這份檔案。使用 `kind: "file"` 時指定 JSON 檔路徑。使用 `kind: "https"` 時指定 HTTPS URL，可用 `tokenEnv` 指定 Bearer Token 的環境變數名稱。伺服器只用 GET。
3. 讓資料輸出符合 `examples/source.json` 的結構，或在 `company-source.json` 設定欄位對照。中文欄名的範例如下，值是新公司來源的欄位名字，未列的欄位沿用預設名稱。

```json
{
  "kind": "https",
  "url": "https://data.example.com/robot-feed",
  "tokenEnv": "COMPANY_SOURCE_TOKEN",
  "fields": {
    "cases": "工單",
    "shipments": "出貨",
    "case": {
      "id": "案件編號",
      "assignee": "負責客服",
      "type": "工單分類",
      "status": "處理進度"
    },
    "shipment": {
      "session": "出貨場次"
    }
  },
  "typeMap": {
    "客服案件": "general",
    "問題事件": "incident"
  }
}
```

來源需有兩個陣列，沒有出貨資料時使用空陣列。工單必填 `id`、`assignee`、`type`、`status`、`createdAt`、`updatedAt`，選填 `closedAt`、`activityDates`、`issue`、`session`。同類別的 ID 須唯一。出貨必填 `session`、`status`、`updatedAt`。日期用 `YYYY-MM-DD`。若更新時間需要保留時分秒，請用含時區的 ISO 日期時間，日期部分應是公司報表採用的本地日期。

4. 設定新公司專用的 `ADMIN_PASSWORD`、`LINE_CHANNEL_SECRET` 和 `LINE_CHANNEL_ACCESS_TOKEN`。將程式跑在有持久化磁碟的 Node 主機，由 HTTPS 反向代理對外服務。正式後台的登入 Cookie 需要 HTTPS。此版以單一 Node 程序運行，程序重啟後需重新登入。
5. 在 LINE Developers 後台把 Webhook URL 指到 `https://你的網域/webhook/line`，使用 Verify，並開啟 Use webhook。若官方帳號另有自動回覆，依上線需求調整。請同事先私訊機器人輸入「我的 ID」，由管理端綁定該 ID，姓名要和資料來源的 `assignee` 一致。
6. 先做一次「檢查異動」建立基準。確認通知對象後，才在使用者綁定中開啟推播。要自動檢查可設 `ALERT_INTERVAL_SECONDS`，最短 60 秒，預設只手動檢查。失敗時下一次檢查會重試符合條件的待送通知。

實際來源建議提供完整可查詢範圍，尤其不要用部分頁面代替完整工單列表。報表依來源提供的目前負責人歸屬，結案依 `closedAt` 判斷。新增工單或期間內有更新、處理歷程或結案的工單計入本期處理。舊案跨人員交接或重開工單若需重建完整歷史，要擴充來源欄位與報表規則。

### 這版的整合範圍

原版 Ragic、KDocs 專用連接器需按授權與新版欄位另接。若公司使用 Ragic、KDocs、Excel 或 ERP，先透過公司授權的唯讀 API 或匯出流程產生上述 JSON。出貨公告以每行文字整理與場次搜尋，提供草稿和發布紀錄。原專案的自由文字分類、高階主管儀表板、報表封存與 Excel 匯出尚未移植。

公司資料與 key 應獨立管理。建立下一家公司的版本時，從模板與空白儲存開始。舊公司環境的匯出、交接及清除範圍由公司授權方確認。

LINE 官方文件 [接收 Webhook](https://developers.line.biz/en/docs/messaging-api/receiving-messages/) · [驗證簽章](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/) · [重試推播 API](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)
