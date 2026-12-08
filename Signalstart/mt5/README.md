# SignalStart browser to MT5

The SignalStart extension can copy new trades from multiple watched signals through one SignalStartBridge EA. It sends snapshots to a local folder that the extension and EA share. The chart panel shows up to 10 signals per page with the source and broker symbols, floating P/L, open-trade count and copying status. When the source symbol would be blank, the extension checks the signal's History and looks past deposits and withdrawals. An asterisk marks the symbol from the latest closed trade. Narrow charts stack the source symbol above the broker symbol. Use the page arrows to see more signals. Hover over a symbol, copying status or the last order for details.

## Connect the shared folder

1. In MT5, choose **File → Open Data Folder**. Copy [SignalStartBridge.ex5](SignalStartBridge.ex5) into **MQL5 → Experts**. Keep the EA detached while setting up the folder.
2. Each Windows PC and MT5 terminal needs its own folder link. Create an empty **SignalStart MT5 Cache** folder in **Documents**. Open it in File Explorer and copy its full path from the address bar. In the receiving terminal’s **MQL5 → Files** folder, type `cmd` into the Explorer address bar and press Enter. Paste the command below with the cache path from this PC between the quotes. Keep the name `SignalStartBridge` as written.

   ```cmd
   mklink /J SignalStartBridge "C:\Your\Actual\Path\SignalStart MT5 Cache"
   ```

   If `SignalStartBridge` already exists as a working junction for this terminal, choose its target folder in the browser. If it is an ordinary folder from a new setup and is empty or contains only `receiver.tsv`, detach the EA, rename the folder to an unused name such as `SignalStartBridge-backup`, and run the command again. For a folder already in use for trade copying, see [Upgrade or transfer a folder](#upgrade-or-transfer-a-folder). Keep the execution receipts under the MT5 **Common\Files** directory to retain the order history and prevent duplicate submissions.

3. Refresh the MT5 Navigator and attach the updated EA to a chart. The EA creates **receiver.tsv** in the trade folder. Keep one EA attached to the receiving account for this folder.
4. Reload the unpacked extension and your SignalStart analysis tabs. Under **MT5 connection**, click **Choose MT5 trade folder** and browse to or paste the linked folder path in the picker. Approve read and write access. If write approval is pending, use **Allow folder access**. A folder is connected only after the extension verifies `receiver.tsv` and writes a valid snapshot. If the default fails, select a folder again. If the picker is unavailable in Brave, enable **File System Access API** at `brave://flags/#file-system-access-api` and restart the browser.
5. Select your signals and set **Receiver check (minutes)**. **Trade folder writable** confirms the extension can write to the folder. Check the EA panel after its scheduled read or press **Refresh** on the chart. If browser permission expires, click **Restore folder access** to open a regular tab. In that tab, click **Restore folder access** again and choose **Allow on every visit** when the browser offers it. The grant applies to this extension installation in this browser profile. [Browser persistent permissions](https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api)

Existing signal selections carry forward. Legacy seconds are rounded up to whole minutes and trade copying requires rearming after upgrading. [MQL5 file access and Windows junctions](https://www.mql5.com/en/book/common/files) · [Browser folder access](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)

### Optional PowerShell helper

[Setup-MT5-Folder.ps1](Setup-MT5-Folder.ps1) can perform step 2. Leave MT5 open and detach the EA while connecting the folder. Open Windows PowerShell in the folder containing the script and run:

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File .\Setup-MT5-Folder.ps1
```

Add `-WhatIf` to preview folder creation. The script reports an existing working junction and stops if another item occupies the link path. It leaves existing files and folders in place. Use the path it prints when you choose the trade folder in step 4.

## Upgrade or transfer a folder

Update the EA and reload the extension and analysis tabs together. The updated EA reads the snapshot for the browser profile that owns the folder. The browser claims its existing saved folder after validating it and leaves the legacy `snapshot.tsv` in place. Open the popup to reconnect, and enable copying when ready.

One browser profile can own each folder at a time. For an intentional transfer, turn off copying in the old profile, detach the EA and close that profile. Move its `writer-<id>.claim`, matching `snapshot-<id>.tsv` and any matching `direction-<id>.tsv` and `signals-<id>.tsv` files to a backup outside the trade folder. Keep `receiver.tsv`, `results.tsv` and the MT5 Common Files receipts. Reattach the EA and choose the folder from the new profile. On a different PC the folder link and browser approval are local. When moving the same receiving account to another PC, retain its previous MT5 Common Files receipts as part of the transfer. [MQL5 common files](https://www.mql5.com/en/docs/files/fileopen)

## Copy new trades on a demo account

1. Keep an analysis tab open for each selected signal. Attach the EA to a demo terminal and allow **Algo Trading** in the MT5 toolbar and the EA’s **Common** settings. Leave **AllowLiveAccount** off for demo testing.
2. Turn on **Copy new trades to MT5**. Each signal establishes a baseline from its existing open trades. Unchecking, pausing or removing one signal stops forwarding its new trades while the other signals continue.
3. Watch for the signal name, trade and result in the popup. **Queued for MT5** means the trade is in the shared file. **Partially filled** shows the executed and remaining lots. **Review needed** means you should check MT5 order and deal history before placing another order for that entry.

The EA copies entries with visible Buy/Sell direction, symbol, volume and SL/TP. Hidden or ambiguous values cause the trade to be skipped. The EA includes the signal name in the order comment and shortens long names to fit. The EA validates the broker symbol, quote, volume step and stop distances before submitting. Hedging accounts support independent positions on the same symbol. On netting accounts, the EA skips an entry if that symbol already has a position or order. Broker-side SL/TP and manual exits manage copied positions.

## Trade Index and Symbol Map

Edit both fields on the chart panel and click **Apply**. The settings are saved for the receiving account and trade folder.

- **Trade Index** applies separately to each signal. `0` turns the filter off. `3` skips source trades 1 and 2 and allows trade 3 onward, subject to the usual copying checks. Numbering starts with newly observed, identifiable trades after the first baseline. Trades already open at the baseline and trades missed during a gap are excluded. The extension saves each signal’s count in the browser profile.
- **Symbol Map** applies to every signal. The EA tries an exact broker symbol and common broker prefixes and suffixes. If several broker symbols match, specify the exact symbol in the map. Enter mappings such as `XAUUSD=XAUUSD.a;EURUSD=EURUSDm` in the two rows and click **Apply**. Each row holds up to 62 characters. For a longer pair, end the first row with `source=` and enter the broker symbol on the second row. Mappings saved by an older version that exceed these two rows remain active. For estimated trades, attach the EA to the resolved broker chart.

## Take profit on the EA panel

Enter **TakeProfit (Points)** on the panel and click **Apply** to save the distance in broker points. A value of `0` uses the signal’s TP for verified orders or **EstimateTakeProfitPoints** for estimated orders.

The EA uses the fixed TP when **Calculate TP** is **Off**, or when fewer than two matching copied positions are already open at entry. With **Calculate TP** **On** and at least two matching copied positions already open, it calculates the new order’s TP from that basket. The **CalculateTakeProfit** EA input selects the initial button state on attachment.

Calculated TP uses the floating P/L plus swap and the total lot size of the EA’s copied positions on the incoming order’s symbol and side. For example, if three positions are down 5.00 in the account currency and a favorable tick is worth 0.30 for their combined volume, the target is nine ticks from the current exit quote. That is the first tradable price that would recover at least 2.50 at the current valuation. For a basket of two or more, the EA skips the entry if the basket is flat or profitable, the target is inside the spread, or the broker rejects the stop distance. An account that supports separate positions on the same symbol can use this calculation for additional entries. [MT5 profit calculation](https://www.mql5.com/en/docs/trading/ordercalcprofit)

## Estimated orders

The extension supplies the signal and instrument. The estimator follows the first signal selected under **MT5 connection**. If that signal is paused, the estimator waits. Keep its analysis tab open and attach the EA to the matching broker chart. Exact symbol names and common broker suffixes are supported. Verified copying can still monitor multiple selected signals.

Under **Estimated orders** in the EA inputs, set **EstimateLots** and a positive **EstimateStopLossPoints** using the current chart symbol’s broker points. Turn on Algo Trading in MT5 and in the EA’s **Common** settings, then click **Estimate Trade: Off** to arm the chart. The button starts off on attachment. Live accounts also require **AllowLiveAccount**.

The estimator waits for a fresh flat baseline followed by one new position on the matching symbol. Three agreeing P/L and quote moves, with price moving both up and down, can produce **Likely Buy** or **Likely Sell**. Changing the selected signal resets the observations. Stale data, a feed interruption, multiple positions, a visible replacement, or insufficient evidence block an estimated entry. The EA uses the configured receiver interval, broker validations, and durable execution receipts. **Toolbox → Experts** records the signal ID, estimate and order result.

## Receiver interval and order expiry

The extension accepts **1–60 whole minutes**. A setting of **5** schedules one EA check every **five minutes** for all signals. **Refresh** reads the latest files for the chart panel. Alerts and orders use the scheduled check. The EA reads the interval on attachment and picks up later changes at its next scheduled check. To apply a shorter interval immediately, reattach the EA after saving the new setting.

A new entry is eligible for one configured interval plus 15 seconds from detection. While it waits, the source needs a verified SignalStart update and the same identifiable order details. A frozen or offline source, hidden details, or a change in volume or SL/TP revokes the entry. After a continuity gap, the next valid sample establishes a fresh baseline. Some pages lack a usable update timestamp or age label. Copying pauses for those signals until a current update can be confirmed.

When the extension cannot write a disarm to the folder, it reports the error and the last file's authorization may still be valid for up to 30 seconds. The EA continues checking at the selected minute interval. It records submission attempts durably for the receiving account and server and reconciles broker outcomes, including partial fills, from history. Keep both the original and account-scoped receipt folders across upgrades and restarts.

## Monitoring, alerts and performance

The EA reads the snapshot header at the configured interval and parses the body only when it changes. Multiple orders share one snapshot. The extension commits whole files, skips identical writes and refreshes live authorization only while an entry can still be submitted. When a background tab throttles its timers, the extension requests a fresh read for pending entries. MT5 writes results when they change, and the popup reads them alongside source updates or at the selected receipt check interval.

MT5 mirrors eligible alerts from watched signals while the folder is connected. Attach the EA before clicking **Test MT5 alert**. The popup confirms when the extension writes the alert. Look for **MT5 test alert** under **Toolbox → Experts** after the EA's next scheduled check. To use iPhone push, set the MetaQuotes ID in MT5 under **Tools → Options → Notifications**, enable **PhonePush** in the EA and allow MT5 notifications in iOS. [MetaTrader push notifications](https://www.metatrader5.com/en/mobile-trading/iphone/help/push)

To rebuild the EA, keep the `.mq5` and all `.mqh` files together and compile in MetaEditor.
