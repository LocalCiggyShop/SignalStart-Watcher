import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import "../trade-reader.js";
import { newCopyRows, validateCopyRows } from "../trade-copy.js";

const reader=globalThis.SignalStartTradeReader;
const fixture=JSON.parse((await readFile(new URL("fixtures/signalstart-locked-row.json",import.meta.url),"utf8")).replace(/^\uFEFF/,""));
function documentFor(cells, tablePresent=true) {
  const cell=value=>({textContent:value.text??value,querySelector(){return value.locked ? {} : null;}});
  const row={querySelectorAll(){return cells.map(cell);}};
  const table={querySelectorAll(selector){return selector==="thead th" ? fixture.headers.map(cell) : [row];}};
  return {getElementById(id){assert.equal(id,"openTradesListData");return {querySelector(selector){assert.equal(selector,"#openTradesTable");return tablePresent ? table : null;}};}};
}
function readyRow(overrides={}) {
  const fields={"Open Date":"16/10/2026","Symbol":"US30","Action":"Buy","Lots":"0.10","Open Price":"50000","SL":"-","TP":"-",...overrides};
  return fixture.headers.map(header=>({text:fields[header]??"0",locked:false}));
}

test("the real public Open Trades table cannot leak locked lots as a zero or default",()=>{
  const result=reader.read(documentFor(fixture.cells),1);
  assert.equal(result.status,"unavailable");
  assert.match(result.reason,/hidden the lot size/);
});
test("reads actual table columns, source side, lots and explicitly absent stops",()=>{
  const result=reader.read(documentFor(readyRow()),1);
  assert.equal(result.status,"ready");assert.equal(result.symbol,"US30");assert.equal(result.lots,.1);
  assert.equal(result.sl,0);assert.equal(result.tp,0);assert.equal(result.side,1);
  const sell=reader.read(documentFor(readyRow({Action:"Sell",SL:"51,000.50",TP:"49000.25"})),1);
  assert.equal(sell.side,-1);assert.equal(sell.sl,51000.5);assert.equal(sell.tp,49000.25);
});
test("never borrows History values and distinguishes hidden stops from absent stops",()=>{
  assert.equal(reader.read(documentFor(readyRow(),false),1).status,"unavailable");
  const cells=readyRow();cells[fixture.headers.indexOf("SL")].locked=true;
  assert.equal(reader.read(documentFor(cells),1).status,"unavailable");
  assert.equal(reader.read(documentFor(readyRow({Lots:"0,10"})),1).status,"unavailable");
  assert.equal(reader.read(documentFor(readyRow({SL:"N/A"})),1).status,"unavailable");
  assert.equal(reader.read(documentFor(readyRow()),2).status,"multiple");
  assert.equal(reader.read(documentFor(readyRow()),0).status,"flat");
});
test("validates untrusted forwarded values before the native boundary",()=>{
  const valid=reader.read(documentFor(readyRow()),1);
  assert.equal(reader.validate({...valid,lots:Infinity},1).status,"unavailable");
  assert.equal(reader.validate({...valid,sl:null},1).status,"unavailable");
  assert.equal(reader.validate({...valid,symbol:"../../other"},1).status,"unavailable");
});

test("new-trade alerts can identify public rows when private trade fields are locked", () => {
  assert.deepEqual(reader.readOpenTradeDetails(documentFor(fixture.cells), 1), {
    openTradeKeys: ['["15/10/2026","CHFJPY"]'], openTradeSymbols: ["CHFJPY"]
  });
  assert.equal(reader.readOpenTradeDetails(documentFor(fixture.cells), 2).openTradeKeys, null);
  assert.equal(reader.readOpenTradeDetails(documentFor(fixture.cells, false), 1).openTradeKeys, null);
  assert.deepEqual(reader.readOpenTradeDetails(documentFor(fixture.cells, false), 0).openTradeSymbols, []);
  assert.deepEqual(reader.openTradeDetailsFromRows(["Symbol", "Lots"], [["XAUUSD", "-"]], 1), {
    openTradeKeys: null, openTradeSymbols: ["XAUUSD"]
  });
});

test("uses immutable visible row details and skips ambiguous or locked copy entries", () => {
  const rows = doc => validateCopyRows(reader.readCopyRows(doc, 1), 1);
  const first = rows(documentFor(readyRow()));
  const existing = rows(documentFor(readyRow({ Lots: "0.05", SL: "49000" })));
  assert.deepEqual(newCopyRows(first, existing), [], "volume and stop adjustments do not change row identity");
  const second = rows(documentFor(readyRow({ "Open Price": "50010" })));
  assert.equal(newCopyRows(first, [...first, ...second])[0].reason, "");
  assert.match(newCopyRows(first, [...first, ...first.map(row => ({ ...row }))])[0].reason, /unique trades/);
  assert.match(rows(documentFor(fixture.cells))[0].reason, /hidden/);
  assert.equal(reader.readCopyRows(documentFor(readyRow()), 0), null);
});
test("an unchanged or aging source caption never renews its timestamp", () => {
  const readSample = globalThis.SignalStartTradeReader.sourceSample;
  const caption = value => ({ textContent: value, querySelector: () => null });
  const first = readSample(caption("8 Seconds ago"), 100_000);
  assert.equal(first.at, 91_000);
  assert.equal(readSample(caption("8 Seconds ago"), 125_000, first).at, first.at);
  const older = readSample(caption("20 Seconds ago"), 130_000, first);
  assert.equal(older.at, first.at);
  assert.equal(readSample(caption("1 Second ago"), 135_000, older).at, 133_000);
  const stale = readSample(caption("1 minute ago"), 135_000, older);
  assert.ok(135_000 - stale.at >= 60_000);
  assert.equal(readSample(caption("23 Seconds ago"), 155_000, stale).at, 131_000);
  assert.ok(135_000 - readSample(caption("40 Seconds ago"), 135_000, first).at >= 40_000);
  const absolute = { querySelector: () => ({ getAttribute: () => "2026-12-07T01:00:00Z" }) };
  assert.equal(readSample(absolute, Date.parse("2026-12-07T01:00:01Z")).at, Date.parse("2026-12-07T01:00:00Z"));
});
