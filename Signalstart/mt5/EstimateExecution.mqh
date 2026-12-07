#include "DirectionEstimator.mqh"

#define DIRECTION_QUOTE_SECONDS 3905
const int DirectionSampleLimit=1000;
struct DirectionQuote { long at; double bid,ask; };
struct DirectionSample { long at,source_at,trade_index; int count; double pl; string key,symbol; };

DirectionQuote direction_quotes[DIRECTION_QUOTE_SECONDS];
PaperDirectionCycle direction_cycle;
long direction_last_at=0;
long direction_trade_index=0;
string direction_revision="",direction_key="",direction_symbol="",chart_mismatch="";
string estimate_status="Unknown",estimate_details="Waiting for the extension’s selected signal.";

long estimate_enabled_at=0;
CopyOrder estimated_order;

string EstimateTradingBlock()
{
   if(!estimate_auto_trade) return "Turn on Estimate Trade to accept estimated orders.";
   if(!MathIsValidNumber(EstimateLots) || EstimateLots<=0 || EstimateStopLossPoints<=0 ||
      EstimateTakeProfitPoints<0) return "Set EstimateLots and EstimateStopLossPoints in the EA inputs.";
   return TradingBlockReason();
}

void SyncEstimateArming(const string reason)
{
   if(reason!="")
   {
      if(estimate_enabled_at>0) { direction_cycle.Reset(); direction_key=""; }
      estimate_enabled_at=0;
      estimated_order.active_until=0;
   }
   else if(estimate_enabled_at==0)
   {
      estimate_enabled_at=NowMs()+1000;
      direction_cycle.Reset();
      direction_key="";
   }
}

void RecordDirectionQuote()
{
   if(!estimate_auto_trade) return;
   const long at=NowMs()/1000;
   if(at<=0) return;
   const int slot=(int)(at%DIRECTION_QUOTE_SECONDS);
   if(direction_quotes[slot].at==at) return;
   direction_quotes[slot].at=at;
   direction_quotes[slot].bid=0;
   direction_quotes[slot].ask=0;
   SyncEstimateArming(EstimateTradingBlock());
   MqlTick tick;
   if(estimate_enabled_at==0 || !SymbolInfoTick(_Symbol,tick) || tick.bid<=0 || tick.ask<tick.bid) return;
   direction_quotes[slot].bid=tick.bid;
   direction_quotes[slot].ask=tick.ask;
}

void FindDirectionQuote(const long source_at,double &bid,double &ask)
{
   const long seconds=source_at/1000;
   for(int age=1;age<=3;age++)
   {
      const long at=seconds-age;
      if(at<=0) break;
      const int slot=(int)(at%DIRECTION_QUOTE_SECONDS);
      if(direction_quotes[slot].at!=at || direction_quotes[slot].bid<=0) continue;
      bid=direction_quotes[slot].bid;
      ask=direction_quotes[slot].ask;
      return;
   }
}

// Returns zero for an unchanged file, one for a complete new batch, and -1 for a missing or invalid file.
int ReadDirectionSamples(DirectionSample &samples[],string &signal_id)
{
   const string path=WriterSnapshot("direction");
   if(path=="") return -1;
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return -1;
   string fields[];
   const string header=FileReadString(file);
   const int header_count=StringSplit(header,'\t',fields);
   const string identity="SSD1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   if(FileSize(file)>192000 || header_count!=6 || StringFind(header,identity)!=0 ||
      StringLen(fields[3])!=36 || !CopyNumberField(fields[4]) ||
      (fields[5]!="-" && (StringLen(fields[5])>19 || !CopyNumberField(fields[5]))))
   { FileClose(file); return -1; }
   const string revision=path+fields[3],end="END\t"+fields[3];
   const long expected=StringToInteger(fields[4]);
   if(expected<0 || expected>DirectionSampleLimit || (fields[5]=="-" && expected!=0)) { FileClose(file); return -1; }
   const string source=fields[5]=="-" ? "" : fields[5];
   if(revision==direction_revision) { signal_id=source; FileClose(file); return 0; }
   ArrayResize(samples,(int)expected);
   long last=0;
   for(int i=0;i<expected;i++)
   {
      const string line=FileReadString(file);
      const int columns=StringSplit(line,'\t',fields);
      if((columns!=6 && columns!=7) || !CopyNumberField(fields[0]) || !CopyNumberField(fields[1]) ||
         (fields[2]!="-1" && !CopyNumberField(fields[2])) ||
         !CopyNumberField(StringGetCharacter(fields[3],0)=='-' ? StringSubstr(fields[3],1) : fields[3],true) ||
         (columns==7 && (!CopyNumberField(fields[6]) || StringLen(fields[6])>16)) ||
         fields[4]=="" || StringLen(fields[4])>35 || fields[5]=="" || StringLen(fields[5])>40)
      { FileClose(file); return -1; }
      const long at=StringToInteger(fields[0]),source_at=StringToInteger(fields[1]);
      const long count=StringToInteger(fields[2]);
      if(at<=last || at>NowMs()+5000 || count< -1 || count>1000 ||
         (count==-1 ? source_at!=0 : (source_at<=0 || source_at>at || at-source_at>=30000)) ||
         (count==1 ? (fields[4]=="-" || fields[5]=="-") : fields[5]!="-"))
      { FileClose(file); return -1; }
      samples[i].at=at; samples[i].source_at=source_at; samples[i].count=(int)count;
      samples[i].pl=StringToDouble(fields[3]); samples[i].key=fields[4]; samples[i].symbol=fields[5];
      samples[i].trade_index=columns==7 ? StringToInteger(fields[6]) : 0;
      last=at;
   }
   const bool complete=FileReadString(file)==end && FileIsEnding(file);
   FileClose(file);
   if(!complete) return -1;
   direction_revision=revision;
   signal_id=source;
   return 1;
}

string DirectionTime(const long at) { return TimeToString((datetime)(at/1000),TIME_DATE|TIME_SECONDS)+" UTC"; }
string EstimateText(const int side) { return side>0 ? "Likely Buy" : side<0 ? "Likely Sell" : "Unknown"; }

void LogEstimateEnd(const long opened,const int side,const long ended,const string reason)
{
   if(opened>0)
      Print("SignalStart direction | signal ",estimate_signal_id," | ",EstimateText(side)," | first seen ",DirectionTime(opened),
            " | last event ",DirectionTime(ended)," | ",reason);
}

void BuildEstimatedOrder(const long now,const int side)
{
   const long opened=direction_cycle.OpenedAt();
   const long confirmed=direction_cycle.ConfirmedAt();
   const long last_source=direction_cycle.LastSourceAt();
   if((side!=1 && side!=-1) || (trade_index>0 && direction_trade_index==0) ||
      !EstimateOrderFresh(estimate_enabled_at,opened,confirmed,last_source,now)) return;

   if(estimated_order.at!=opened || estimated_order.signal_id!=estimate_signal_id)
   {
      uchar data[],key[],digest[];
      StringToCharArray("estimated|"+estimate_signal_id+"|"+direction_symbol+"|"+(string)opened+"|"+direction_key,data,0,WHOLE_ARRAY,CP_UTF8);
      if(CryptEncode(CRYPT_HASH_SHA256,data,key,digest)!=32) return;
      estimated_order.id="";
      for(int i=0;i<14;i++) estimated_order.id+=StringFormat("%02x",digest[i]);
      estimated_order.signal_id=estimate_signal_id;
      estimated_order.signal_name=current.name;
      estimated_order.symbol=_Symbol;
      estimated_order.at=opened;
      estimated_order.side=side;
      estimated_order.estimated=true;
      estimated_order.lots=EstimateLots;
      estimated_order.sl=0;
      estimated_order.tp=0;
   }
   estimated_order.trade_index=direction_trade_index;
   // An opposing estimate in the same opening can never submit a second order.
   if(estimated_order.side==side) estimated_order.active_until=confirmed+30000;
}

void CheckEstimatedDirection(const bool bridge_available)
{
   estimated_order.active_until=0;
   const string blocked=EstimateTradingBlock();
   SyncEstimateArming(blocked);
   if(blocked!="" || !bridge_available)
   {
      estimate_status=estimate_auto_trade ? "Waiting" : "Off";
      estimate_details=blocked!="" ? blocked : "Waiting for the extension's shared folder.";
      if(!bridge_available) { direction_cycle.Reset(); direction_key=""; }
      return;
   }
   DirectionSample samples[];
   string source_id="";
   const int result=ReadDirectionSamples(samples,source_id);
   const long now=NowMs();
   // Match the feed against the current browser snapshot before any estimate can reach the order queue.
   const bool matches_selection=selected && source_id!="" && current.id==source_id;
   if(!matches_selection) source_id="";
   if(source_id!=estimate_signal_id)
   {
      previous_estimate_signal_id=estimate_signal_id;
      estimate_mode_changed_at=now+1000;
      estimate_signal_id=source_id;
      direction_cycle.Reset();
      direction_last_at=0;
      direction_key="";
      direction_symbol="";
      direction_trade_index=0;
      chart_mismatch="";
   }
   if(!matches_selection)
   {
      estimate_status="Waiting";
      estimate_details="Waiting for the extension’s first selected signal and a fresh update.";
      return;
   }
   const double tick_size=SymbolInfoDouble(_Symbol,SYMBOL_TRADE_TICK_SIZE);
   for(int i=0;result==1 && i<ArraySize(samples);i++)
   {
      const DirectionSample sample=samples[i];
      if(sample.at<=direction_last_at || sample.at<estimate_enabled_at ||
         (sample.source_at>0 && sample.source_at<estimate_enabled_at)) continue;
      direction_last_at=sample.at;
      double bid=0,ask=0;
      const bool matches=sample.count!=1 || _Symbol==PreviewBrokerSymbol(sample.symbol);
      chart_mismatch=matches ? "" : sample.symbol;
      if(sample.count==1 && matches) FindDirectionQuote(sample.source_at,bid,ask);
      const long opened=direction_cycle.OpenedAt();
      const int previous_side=direction_cycle.Direction();
      const bool same_trade=sample.key==direction_key && sample.symbol==direction_symbol &&
         (sample.trade_index==0 || direction_trade_index==0 || sample.trade_index==direction_trade_index);
      if(sample.count!=1 || !same_trade) direction_trade_index=0;
      if(sample.count==1 && sample.trade_index>0) direction_trade_index=sample.trade_index;
      const PaperDirectionEvent event=direction_cycle.Observe(matches ? sample.count : -1,sample.source_at,
         same_trade,sample.pl,bid,ask,tick_size);
      direction_key=sample.key;
      direction_symbol=sample.symbol;
      if(event==PAPER_ESTIMATED)
      {
         const long delay=(direction_cycle.EstimatedAt()-opened)/1000;
         Print("SignalStart direction | signal ",estimate_signal_id," | ",EstimateText(direction_cycle.Direction())," | first seen ",
               DirectionTime(opened)," | estimate at ",DirectionTime(direction_cycle.EstimatedAt()),
               " | Open Trades date ",sample.key," | evidence took ",(string)delay," s | votes ",(string)direction_cycle.Votes());
      }
      else if(event==PAPER_OPENED)
         Print("SignalStart direction | signal ",estimate_signal_id," | single position first seen ",DirectionTime(sample.source_at),
               " | Open Trades date ",sample.key);
      else if(event==PAPER_CLOSED)
         LogEstimateEnd(opened,previous_side,sample.at,"Flat observed. Compare with the selected signal’s History.");
      else if(event==PAPER_INTERRUPTED)
         LogEstimateEnd(opened,previous_side,sample.at,"Observation interrupted. Verify the position in the selected signal’s History.");
   }
   if(chart_mismatch!="")
   {
      estimate_status="Wrong chart";
      const string broker=PreviewBrokerSymbol(chart_mismatch);
      estimate_details="The selected signal trades "+chart_mismatch+
         (broker!="" ? ". Use the "+broker+" chart." : ". Set its broker symbol in Symbol Map.");
      return;
   }
   if(result<0 || source_id=="" || (result==1 && ArraySize(samples)==0) || now-direction_cycle.LastSourceAt()>30000)
   {
      LogEstimateEnd(direction_cycle.OpenedAt(),direction_cycle.Direction(),now,"Source samples became unavailable or stale.");
      direction_cycle.Reset();
      direction_key="";
      estimate_status="Unknown";
      estimate_details="Waiting for fresh observations from the extension’s selected SignalStart tab.";
      return;
   }
   const int side=direction_cycle.Direction();
   BuildEstimatedOrder(now,side);
   estimate_status=EstimateText(side);
   if(side!=0)
      estimate_details=trade_index>0 && direction_trade_index==0 ? "Waiting for the observed source trade index before submitting."
         : "Estimate from "+(string)direction_cycle.Votes()+" matching moves. First seen "+DirectionTime(direction_cycle.OpenedAt())+".";
   else if(direction_cycle.OpenedAt()>0)
      estimate_details="Collecting fresh P/L and chart price moves in both directions.";
   else if(direction_cycle.Armed())
      estimate_details="The selected signal is flat. Waiting for one new position.";
   else
      estimate_details="Waiting for a fresh flat baseline followed by one open position.";
}
