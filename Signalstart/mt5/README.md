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
5. Select your signals. The extension’s **Background check interval** also applies to MT5. **Trade folder writable** confirms the extension can write to the folder. Check the EA panel after its scheduled read or press **Refresh** on the chart. If browser permission expires, click **Restore folder access** to open a regular tab. In that tab, click **Restore folder access** again and choose **Allow on every visit** when the browser offers it. The grant applies to this extension installation in this browser profile. [Browser persistent permissions](https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api)

The extension protects its saved folder selection from browser storage eviction. If the browser loses that selection, choose the same folder again from the same extension installation. The saved ownership ID lets it reconnect to its existing files after you approve folder access. [Chrome extension storage](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies#persistence)

Existing signal selections carry forward. Legacy seconds are rounded up to whole minutes and trade copying requires rearming after upgrading. [MQL5 file access and Windows junctions](https://www.mql5.com/en/book/common/files) · [Browser folder access](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)

### Optional PowerShell helper

[Setup-MT5-Folder.ps1](Setup-MT5-Folder.ps1) can perform step 2. Leave MT5 open and detach the EA while connecting the folder. Open Windows PowerShell in the folder containing the script and run:

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File .\Setup-MT5-Folder.ps1
```

Add `-WhatIf` to preview folder creation. The script reports an existing working junction and stops if another item occupies the link path. It leaves existing files and folders in place. Use the path it prints when you choose the trade folder in step 4.

## Upgrade or transfer a folder

Update the EA and reload the extension and analysis tabs together. The updated EA reads the snapshot for the browser profile that owns the folder. The browser claims its existing saved folder after validating it and leaves the legacy `snapshot.tsv` in place. Open the popup to reconnect, and enable copying when ready.

One browser profile can own each folder at a time. For an intentional transfer, turn off copying in the old profile, detach the EA and close that profile. Move its `writer-<id>.claim`, matching `snapshot-<id>.tsv` and any matching `schedule-<id>.tsv`, `closes-<id>.tsv`, `direction-<signal>-<id>.tsv` (or legacy `direction-<id>.tsv`), `mixed-direction-<signal>-<id>.tsv`, `indices-<id>.tsv`, `signals-<id>.tsv` and `panel-direction-<id>.tsv` files to a backup outside the trade folder. Keep `receiver.tsv`, `results.tsv` and the MT5 Common Files receipts. Reattach the EA and choose the folder from the new profile. On a different PC the folder link and browser approval are local. When moving the same receiving account to another PC, retain its previous MT5 Common Files receipts as part of the transfer. [MQL5 common files](https://www.mql5.com/en/docs/files/fileopen)

## Copy new trades on a demo account

1. Keep an analysis tab open for each selected signal. Attach the EA to a demo terminal and allow **Algo Trading** in the MT5 toolbar and the EA’s **Common** settings. Leave **AllowLiveAccount** off for demo testing.
2. Turn on **Copy new trades to MT5**. Each signal establishes a baseline from its existing open trades. Unchecking, pausing or removing one signal stops forwarding its new trades while the other signals continue.
3. Watch for the signal name, trade and result in the popup. **Queued for MT5** means the trade is in the shared file. **Partially filled** shows the executed and remaining lots. **Review needed** means you should check MT5 order and deal history before placing another order for that entry.

The EA skips new verified and estimated entries when the signal's latest floating P/L is positive or unavailable. For a signal with multiple open trades, this check uses their combined floating P/L. **Toolbox → Experts** shows the rejection reason.

The EA copies entries with visible Buy/Sell direction, symbol, volume and SL/TP. Hidden or ambiguous values cause the trade to be skipped. When one update contains several eligible openings, the newest opening is queued first. The EA includes the signal name in the order comment and shortens long names to fit. The EA validates the broker symbol, quote, volume step and stop distances before submitting. Hedging accounts support independent positions on the same symbol. On netting accounts, the EA skips an entry if that symbol already has a position or order.

## Copying closes

The first fresh Open Trades update that identifies a removed trade queues its close, even if another trade from the same signal stays open. A background refresh can recover verified closes after the browser worker restarts when the saved opening date and symbol are no longer present. The EA uses the entry receipt to find the exact MT5 position as soon as it reads the extension’s close update. Each close request remains eligible for one background check interval plus 15 seconds from detection. The position's opening deals must belong to that copy. Broker-side SL/TP and manual closes can also exit a copied position.

For estimated copies opened with EA v1.02 or later, the EA records the source symbol and opening date shown by SignalStart. The first fresh update where every row with that date and symbol has disappeared queues the close. Keep the signal selected and MT5 Algo Trading enabled. Background refreshes and live analysis tabs can detect the removal. The EA applies these closes to existing copies even when **Copy Estimates** is off. A change in row order, a temporary feed interruption or the disappearance of one indistinguishable row is insufficient to identify a close.

## Trade Index and Symbol Map

The panel saves these settings for the receiving account and trade folder.

- **Trade Index** sits beside **Copied Symbols**. Edit the box for a signal and press **Enter** to save. A blank box uses **Default Trade Index** from the panel controls. Use **Apply** to save changes to the default. The selected threshold applies separately to each symbol within that signal and covers verified and estimated entries. `0` turns the filter off. `3` skips the first two observed trades on each symbol and allows its third trade onward, subject to the usual copying checks. Numbering starts with newly observed, identifiable trades after the first baseline. Trades already open at the baseline and trades missed during a gap are excluded. The extension saves each symbol's count in the browser profile. Upgrading from signal-wide numbering starts fresh per-symbol counters.
- **Open** shows the open-position count. Its color reflects the most advanced index among the symbols shown for that signal. White is below the threshold, dark orange is one counted trade away, and green is at or above the threshold. Hover over the number to see the symbol and index behind the color.
- **Symbol Map** applies to every signal. The EA tries an exact broker symbol and common broker prefixes and suffixes. If several broker symbols match, specify the exact symbol in the map. Enter mappings such as `XAUUSD=XAUUSD.a;EURUSD=EURUSDm` in the four rows. Use the arrows to edit more rows and click **Apply** to save all pages together. The map accepts up to 64 unique pairs and 2,048 characters in total. Each row holds up to 62 characters. For a longer pair, end a row with `source=` and enter the broker symbol on the next row. Estimated orders use the resolved broker symbol on any host chart.

## Take profit on the EA panel

Enter a value in a signal's **TP Points** column and press **Enter** to save it. A value of `200` sets take profit 200 broker points from entry for that signal's new verified and estimated copies, subject to the broker's tick size and stop rules. A blank box uses **TakeProfit (Points)** from the panel controls. Click **Apply** to save changes there. A value of `0` leaves TP unset.

## Estimated orders

In the extension under **Monitoring settings**, **Maximum Age of Previous Trade Count (minutes)** defaults to 10 and can be set higher. If the background interval plus 15 seconds is longer, the estimator allows that interval so it can still use the preceding scheduled check. The setting applies to the count before the opening.

The estimator follows every enabled signal selected under **MT5 connection** independently. An open analysis tab supplies live updates. When a background refresh identifies a new trade with a hidden side, it starts an estimate and checks the open trades for changes in floating P/L every eight seconds. Under **Estimated orders** in the EA inputs, **EstimateFollowUpSeconds** sets how long the extension samples and the EA waits for direction confirmation. It accepts 1–3600 seconds and defaults to 800 seconds (13 minutes 20 seconds). Repeated P/L values keep the observation current without contributing a direction comparison. Every live count increase triggers a refresh to confirm the openings. When several trades open together on the same symbol, the EA uses one direction check for that group and prepares a separate copy for each identifiable trade with a hidden side. Those trades need separate opening dates or times in the source table so the EA can match their eventual closes. If a background poll detects one new trade but lacks the details needed to estimate it, the extension makes one follow-up refresh while the opening is still fresh. Those samples use the times of the HTTP checks. A single EA can run on any chart. It resolves each source instrument through **Symbol Map** and uses that broker symbol for tick history, execution and stops. When **Copy new trades to MT5** is enabled, visible, complete orders use verified copying. An identifiable row with a hidden Buy/Sell side can use **Copy Estimates**.

Enter **Fixed Lots** on the chart panel and click **Apply**. The EA uses this amount for estimated entries and saves it for the receiving account and folder. A value of `0` pauses new estimated entries. If your lot size was previously set only in the EA inputs, enter it on the panel. Under **Estimated orders** in the EA inputs, set **EstimateStopLossPoints** to `0` for no stop loss, or enter a fixed distance in broker points. The EA prices that distance from the entry quote and rounds outward to the broker tick size. Set **EstimateUpdateSeconds** to `1–30` seconds. The default is `30` seconds. Copy Estimates starts on when the EA attaches. Use the chart button to toggle it for the current session or set **CopyEstimatesOnStartup** to false in the EA inputs to start off. Estimated entries require Algo Trading in MT5 and in the EA’s **Common** settings. Live accounts also require **AllowLiveAccount**.

The estimator can start when a signal adds one trade to an existing set of trades on the same symbol. It assumes the signal’s trades share a direction. On a hedging account, registered copies from different signals can hold separate positions on the same symbol in either direction. The estimated-entry position check uses the EA’s magic number and SignalStart copy comment to identify open copies from the same signal and check their direction.

The new-trade alert uses the normal notification settings. The EA records floating P/L and the midpoint of the mapped instrument’s bid and ask. If the first read is delayed, the opening can still start an estimate within **EstimateFollowUpSeconds** using subsequent fresh readings for the same open trades. The **Direction** column can show **Calculating** while the EA compares consecutive fresh P/L and price observations. A comparison votes Buy if both move in the same direction and Sell if they move in opposite directions. If either value is unchanged, the EA waits and starts the next comparison from the latest sample.

If the EA has a confirmed **Buying** or **Selling** and a fresh observation of the signal’s existing trades on the same symbol, it uses that direction for the new opening. Otherwise two consecutive comparisons must agree before the EA estimates a direction. A conflicting result starts a new streak. A flat move or a missing quote clears the streak. The EA attempts each eligible entry once after the standard trade checks. A change in the set of trades, a newly visible side for the opening, stale data or a feed interruption ends the current opening comparison. A direction change applies to future openings and leaves earlier copies linked to their original source trades. **Toolbox → Experts** records the comparison and order result.

The **Direction** column updates as soon as an estimated opening has a confirmed direction and matches the current panel observation. The panel also observes trades that were already open when the bridge started. It compares floating P/L and a nearby quote for the mapped broker symbol across browser refreshes when the same trades are open on that symbol. It shows **Buying** or **Selling** after two consecutive comparisons agree. This takes at least three observations. After confirmation, the EA keeps the direction through inconclusive comparisons. Two agreeing comparisons in the opposite direction switch it. A confirmed zero open-trade count clears the direction. When the EA detaches, it saves fresh directions when it can identify the matching open trades. The EA can restore a saved direction for the same open trades if it restarts within half the **Background check interval**, rounded down to whole minutes. A 5-minute interval gives a 2-minute window, and a 15-minute interval gives a 7-minute window. A 1-minute interval gives no restore window. If the interval changes while the EA is detached, the shorter restore window applies.

Direction estimation requires all open trades on the signal to share one symbol.

## Background check interval and order expiry

The EA follows the extension’s **Background check interval** and gives each scheduled refresh 30 seconds to arrive before reporting it overdue. It reads a small schedule file every five seconds to detect a completed refresh or a new opening, close, or alert between scheduled refreshes. While **Copy Estimates** is on, it reads a newly opened trade’s direction feed immediately and checks for new P/L samples at **EstimateUpdateSeconds** while monitoring the opening. For a background estimate, it caps that check interval at eight seconds. The confirming comparison must be fresh before the EA can submit an order. The same background interval determines fallback checks and the alert and order delivery windows. **Refresh** reads the latest files for the chart panel.

A new entry is eligible for one configured interval plus 15 seconds from detection. While it waits, the source needs a verified SignalStart update and the same identifiable order details. A frozen or offline source, hidden details, or a change in volume or SL/TP revokes the entry. After a continuity gap, the next valid sample establishes a fresh baseline. Some pages lack a usable update timestamp or age label. Copying pauses for those signals until a current update can be confirmed.

When the extension cannot write a disarm to the folder, it reports the error and the last entry authorization may still be valid for up to 30 seconds. Published close requests can remain valid until their delivery deadline. The EA continues checking at the background interval. It records submission attempts durably for the receiving account and server and reconciles broker outcomes, including partial fills, from history. Keep both the original and account-scoped receipt folders across upgrades and restarts.

## Monitoring, alerts and performance

The EA reads the snapshot when the extension signals an update or during a fallback check. It parses the snapshot body when its revision changes. Multiple orders share one snapshot. The extension commits whole files, skips identical writes and refreshes live authorization only while an entry can still be submitted. When a background tab throttles its timers, the extension requests a fresh read for pending entries. MT5 writes results when they change, and the popup reads them alongside source updates or at the background check interval.

MT5 mirrors eligible alerts from watched signals while the folder is connected. Attach the EA before clicking **Test MT5 alert**. The popup confirms when the extension writes the alert. Look for **MT5 test alert** under **Toolbox → Experts** after the EA's next scheduled check. To use iPhone push, set the MetaQuotes ID in MT5 under **Tools → Options → Notifications**, enable **PhonePush** in the EA and allow MT5 notifications in iOS. [MetaTrader push notifications](https://www.metatrader5.com/en/mobile-trading/iphone/help/push)

To rebuild the EA, keep the `.mq5` and all `.mqh` files together and compile in MetaEditor.

## Diagnosing bridge and trade issues

Open **Toolbox → Experts** in MT5 and look for `SignalStart issue` or the order ID. The EA logs bridge file failures, setup and symbol problems, skipped entries, broker results and problems recording entry or close receipts. It includes MT5 error numbers and broker return codes when available. Identical recurring issues are limited to one message per minute while they remain in the recent log history. These messages are independent of the **TerminalAlerts** and **PhonePush** inputs. The extension's MT5 section shows the latest estimate decision for each signal, including why an opening was skipped. Browser connection errors also appear there. A signal can wait for its first estimate without a direction file. An unreadable file or a feed that disappears during an active estimate produces a diagnostic.
