#include "DirectionEstimator.mqh"
#include "MixedDirectionEstimator.mqh"

const int DirectionSampleLimit=1000;
struct DirectionSample
{
   long at,source_at,trade_index;
   int count,previous_count;
   double pl;
   string key,symbol,additional;
   bool polled_opening;
};

struct EstimatedEntry
{
   CopyOrder order;
   bool processed;
};
struct MixedDirectionState
{
   string revision;
   long opened,last_at,anchor_at,confirmed;
   int side,count,references;
   bool model_ready;
   string symbols,reference_brokers[MIXED_REFERENCE_LIMIT];
   double pl,target_price,reference_prices[MIXED_REFERENCE_LIMIT];
   MixedDirectionModel model;
   MixedDirectionEvidence evidence;
};
struct SignalEstimate
{
   string id,name,revision,key,source_symbol,broker,status,details,additional;
   long last_at,trade_index,armed_at,next_check,source_pl_at;
   double source_pl;
   PaperDirectionCycle cycle;
   MixedDirectionState mixed;
   bool mixed_mode;
   EstimatedEntry entries[];
};

SignalEstimate estimates[];
long estimate_enabled_at=0;
string estimate_status="Off",estimate_details="";

int EstimateIndex(const string id)
{
   for(int i=0;i<ArraySize(estimates);i++) if(estimates[i].id==id) return i;
   return -1;
}

long EstimateOpeningTime(SignalEstimate &state)
{
   return state.mixed_mode ? state.mixed.opened : state.cycle.OpenedAt();
}

string EstimateTradingBlock()
{
   if(!estimate_auto_trade) return "Turn on Copy Estimates to accept new estimated orders.";
   if(!EstimateUpdateSecondsValid(EstimateUpdateSeconds))
      return "Set EstimateUpdateSeconds to 1–"+(string)MAX_ESTIMATE_UPDATE_SECONDS+" in the EA inputs.";
   if(!EstimateFollowUpSecondsValid(EstimateFollowUpSeconds))
      return "Set EstimateFollowUpSeconds to 1–"+(string)MAX_ESTIMATE_FOLLOW_UP_SECONDS+" in the EA inputs.";
   if(!MathIsValidNumber(fixed_lots) || fixed_lots<=0)
      return "Enter a positive Fixed Lots value on the chart panel and click Apply.";
   if(EstimateStopLossPoints<0) return "EstimateStopLossPoints must be zero or a positive distance in broker points.";
   return TradingBlockReason();
}

void RevokeEstimatedEntries(SignalEstimate &state)
{
   for(int i=0;i<ArraySize(state.entries);i++) state.entries[i].order.active_until=0;
}

void ResetEstimate(SignalEstimate &state)
{
   state.cycle.Reset();
   state.mixed.opened=0;
   state.mixed.revision="";
   state.key="";
   state.source_symbol="";
   state.broker="";
   state.trade_index=0;
   state.next_check=0;
   state.additional="";
   state.source_pl_at=0;
   RevokeEstimatedEntries(state);
}

void SyncEstimateArming(const string reason)
{
   if(reason!="" && estimate_enabled_at>0)
   {
      for(int i=0;i<ArraySize(estimates);i++) ResetEstimate(estimates[i]);
      estimate_enabled_at=0;
   }
   else if(reason=="" && estimate_enabled_at==0) estimate_enabled_at=NowMs()+1000;
}

// The browser timestamps samples in UTC. MT5 ticks use the broker's clock.
bool DirectionBrokerOffset(long &offset)
{
   const long server=TimeTradeServer(),utc=TimeGMT();
   offset=(long)MathRound((double)(server-utc)/60.0)*60;
   return server>0 && utc>0 && MathAbs(offset)<=15*3600 && MathAbs(server-utc-offset)<=2;
}

double DirectionMidpoint(const string broker,const long source_at)
{
   if(broker=="") return 0;
   ResetLastError();
   if(!SymbolSelect(broker,true))
   {
      LogBridgeIssue(broker,"Could not select the broker symbol for the direction comparison.",GetLastError());
      return 0;
   }
   long offset=0;
   if(!DirectionBrokerOffset(offset))
   {
      LogBridgeIssue(broker,"Could not align broker ticks with the source update time.");
      return 0;
   }
   const long end=source_at+offset*1000;
   if(end<=DirectionQuoteMaxAgeMs) return 0;
   MqlTick ticks[];
   ResetLastError();
   const long preferred_from=end-DirectionQuotePreferredAgeMs;
   int count=CopyTicksRange(broker,ticks,COPY_TICKS_INFO,(ulong)preferred_from,(ulong)end);
   int error=GetLastError();
   if(count==0 && error==0)
   {
      count=CopyTicksRange(broker,ticks,COPY_TICKS_INFO,(ulong)(end-DirectionQuoteMaxAgeMs),(ulong)(preferred_from-1));
      error=GetLastError();
   }
   if(count<=0 || error!=0)
   {
      LogBridgeIssue(broker,"No usable broker ticks around the source update.",error);
      return 0;
   }
   const MqlTick tick=ticks[count-1];
   const long age=end-tick.time_msc;
   const double midpoint=DirectionQuoteMidpoint(age,tick.bid,tick.ask);
   if(midpoint>0 && age>DirectionQuotePreferredAgeMs)
      LogBridgeMessage("direction quote | "+broker+" | Used an earlier bid/ask tick",
                       " | Quote age "+(string)age+" ms");
   return midpoint;
}

bool ParseEstimateOpeningBatch(const string value,const int count,const string first,
                               int &previous_count,string &additional)
{
   string parts[],entries[],fields[],keys[];
   if(StringLen(value)>5200 || StringSplit(value,'|',parts)!=2 ||
      StringLen(parts[0])>4 || !CopyNumberField(parts[0])) return false;
   previous_count=(int)StringToInteger(parts[0]);
   if(previous_count>=count-1) return false;
   additional=parts[1]=="-" ? "" : parts[1];
   if(parts[1]=="-") return true;
   const int extra=StringSplit(additional,';',entries);
   if(extra<=0 || extra>=count-previous_count || extra>=100 || ArrayResize(keys,extra)!=extra) return false;
   for(int i=0;i<extra;i++)
   {
      if(StringSplit(entries[i],'=',fields)!=2 || StringLen(fields[0])<4 || StringLen(fields[0])>35 ||
         StringLen(fields[1])>16 || !CopyNumberField(fields[1]) || StringToInteger(fields[1])<=0 || fields[0]==first) return false;
      for(int j=0;j<StringLen(fields[0]);j++)
         if(StringFind("0123456789/:. -",StringSubstr(fields[0],j,1))<0) return false;
      for(int j=0;j<i;j++) if(keys[j]==fields[0]) return false;
      keys[i]=fields[0];
   }
   return true;
}

// Returns zero for an unchanged file, one for a complete new batch, and -1 for a missing or invalid file.
int ReadDirectionSamples(const string path,SignalEstimate &state,DirectionSample &samples[])
{
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return -1;
   const ulong size=FileSize(file);
   // The browser's first write creates an empty path before it commits the first revision.
   if(size==0 && state.revision=="") { FileClose(file); return 0; }
   string fields[];
   const string header=FileReadString(file);
   const int header_count=StringSplit(header,'\t',fields);
   const string identity="SSD1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   if(size>192000 || header_count!=6 || StringFind(header,identity)!=0 ||
      StringLen(fields[3])!=36 || !CopyNumberField(fields[4]) ||
      (fields[5]!="-" && (StringLen(fields[5])>19 || !CopyNumberField(fields[5]))))
   { FileClose(file); return -1; }
   const string revision=path+fields[3],end="END\t"+fields[3];
   const long expected=StringToInteger(fields[4]);
   if(expected<0 || expected>DirectionSampleLimit || (fields[5]=="-" && expected!=0)) { FileClose(file); return -1; }
   const string source=fields[5]=="-" ? "" : fields[5];
   if(source!=state.id) { FileClose(file); return -1; }
   if(revision==state.revision) { FileClose(file); return 0; }
   ArrayResize(samples,(int)expected);
   long last=0;
   for(int i=0;i<expected;i++)
   {
      const string line=FileReadString(file);
      const int columns=StringSplit(line,'\t',fields);
      if((columns<6 || columns>9) || !CopyNumberField(fields[0]) || !CopyNumberField(fields[1]) ||
         (fields[2]!="-1" && !CopyNumberField(fields[2])) ||
         !CopyNumberField(StringGetCharacter(fields[3],0)=='-' ? StringSubstr(fields[3],1) : fields[3],true) ||
         (columns>=7 && (!CopyNumberField(fields[6]) || StringLen(fields[6])>16)) ||
         (columns>=8 && (fields[7]!="1" || StringToInteger(fields[2])<1)) ||
         fields[4]=="" || StringLen(fields[4])>35 || fields[5]=="" || StringLen(fields[5])>40)
      { FileClose(file); return -1; }
      const long at=StringToInteger(fields[0]),source_at=StringToInteger(fields[1]);
      const long count=StringToInteger(fields[2]);
      const bool identified=fields[4]!="-" && fields[5]!="-";
      if(at<=last || at>NowMs()+5000 || count< -1 || count>1000 ||
         (count==-1 ? source_at!=0 : (source_at<=0 || source_at>at || at-source_at>=30000)) ||
         ((count==1 || columns>=8) && !identified) ||
         ((count<=0 || !identified) && (fields[4]!="-" || fields[5]!="-")))
      { FileClose(file); return -1; }
      samples[i].at=at; samples[i].source_at=source_at; samples[i].count=(int)count;
      samples[i].pl=StringToDouble(fields[3]); samples[i].key=fields[4]; samples[i].symbol=fields[5];
      samples[i].trade_index=columns>=7 ? StringToInteger(fields[6]) : 0;
      samples[i].polled_opening=columns>=8;
      samples[i].previous_count=-1;
      samples[i].additional="";
      if(columns==9 && (samples[i].trade_index<=0 ||
         !ParseEstimateOpeningBatch(fields[8],(int)count,fields[4],samples[i].previous_count,samples[i].additional)))
      { FileClose(file); return -1; }
      last=at;
   }
   const bool complete=FileReadString(file)==end && FileIsEnding(file);
   FileClose(file);
   if(!complete) return -1;
   state.revision=revision;
   return 1;
}

string DirectionTime(const long at) { return TimeToString((datetime)(at/1000),TIME_DATE|TIME_SECONDS)+" UTC"; }
string EstimateText(const int side) { return side>0 ? "Likely Buy" : side<0 ? "Likely Sell" : "Unknown"; }

void LogEstimateEnd(const string id,const long opened,const int side,const long ended,const string reason)
{
   if(opened>0)
      Print("SignalStart direction | signal ",id," | ",EstimateText(side)," | first seen ",DirectionTime(opened),
            " | last event ",DirectionTime(ended)," | ",reason);
}

void PrepareEstimatedEntry(CopyOrder &order,const SignalEstimate &state,const long opened,const int side,
                           const string opening_key,const long index)
{
   order.id="";
   order.at=opened;
   uchar data[],key[],digest[];
   StringToCharArray("estimated|"+state.id+"|"+state.source_symbol+"|"+(string)opened+"|"+opening_key,data,0,WHOLE_ARRAY,CP_UTF8);
   ResetLastError();
   if(CryptEncode(CRYPT_HASH_SHA256,data,key,digest)!=32)
   {
      LogBridgeIssue(state.name,"Could not generate an estimated order ID.",GetLastError());
      return;
   }
   for(int i=0;i<14;i++) order.id+=StringFormat("%02x",digest[i]);
   order.signal_id=state.id;
   order.signal_name=state.name;
   order.symbol=state.broker;
   order.side=side;
   order.estimated=true;
   order.sl=0;
   order.tp=0;
   order.trade_index=index;
   // Keep one source close link per identifiable opening.
   string source_symbol=state.source_symbol;
   StringToUpper(source_symbol);
   const string group="close|"+state.id+"|"+opening_key+"|"+source_symbol;
   uchar group_data[];
   StringToCharArray(group,group_data,0,StringLen(group),CP_UTF8);
   order.close_group="";
   ResetLastError();
   if(CryptEncode(CRYPT_HASH_SHA256,group_data,key,digest)==32)
      for(int i=0;i<14;i++) order.close_group+=StringFormat("%02x",digest[i]);
   else LogBridgeIssue(state.name,"Could not generate the source close link for the estimate.",GetLastError());
}

void BuildEstimatedOrders(SignalEstimate &state,const long now,const int side,const int threshold)
{
   const long opened=state.cycle.OpenedAt();
   const long confirmed=state.cycle.OrderConfirmedAt();
   if((side!=1 && side!=-1) || side!=state.cycle.OrderSide() || (threshold>0 && state.trade_index==0) ||
      !EstimateOrderFresh(estimate_enabled_at,opened,confirmed,state.cycle.LastSourceAt(),now)) return;
   if(ArraySize(state.entries)==0 || state.entries[0].order.at!=opened)
   {
      string additional[],parts[];
      const int extra=state.additional=="" ? 0 : StringSplit(state.additional,';',additional);
      if(extra<0 || ArrayResize(state.entries,extra+1)!=extra+1) return;
      for(int i=0;i<=extra;i++)
      {
         EstimatedEntry entry;
         ZeroMemory(entry);
         if(i>0) StringSplit(additional[i-1],'=',parts);
         PrepareEstimatedEntry(entry.order,state,opened,side,i==0 ? state.key : parts[0],
                               i==0 ? state.trade_index : StringToInteger(parts[1]));
         state.entries[i]=entry;
      }
   }
   state.entries[0].order.trade_index=state.trade_index;
   for(int i=0;i<ArraySize(state.entries);i++)
   {
      if(!state.entries[i].processed)
      {
         state.entries[i].order.lots=fixed_lots;
         state.entries[i].order.source_pl_at=state.source_pl_at;
         state.entries[i].order.source_pl=state.source_pl;
      }
      if(state.entries[i].order.side==side && state.entries[i].order.id!="")
         state.entries[i].order.active_until=confirmed+30000;
   }
}

void CheckSignalEstimate(SignalEstimate &state,const PanelSignal &row,const string writer)
{
   const string path="SignalStartBridge\\direction-"+row.id+"-"+writer+".tsv";
   RevokeEstimatedEntries(state);
   if(row.open_trades==0) ClearFlatPanelDirection(row.id,row.sample_at);
   DirectionSample samples[];
   if(state.revision!="" && StringFind(state.revision,path)!=0)
   {
      ResetEstimate(state);
      state.armed_at=NowMs()+1000;
   }
   ResetLastError();
   const int result=ReadDirectionSamples(path,state,samples);
   const long now=NowMs();
   const long follow_up_ms=(long)EstimateFollowUpSeconds*1000;
   if(result<0)
   {
      const int error=GetLastError();
      // A background refresh creates the first feed only when it observes an eligible opening.
      const bool missing=(error==ERR_CANNOT_OPEN_FILE || error==ERR_FILE_NOT_EXIST) && !FileIsExist(path);
      if(!missing || state.cycle.OpenedAt()>0)
         LogBridgeIssue(state.name+" (signal "+state.id+")",
            missing ? "The direction feed disappeared during an active estimate."
                    : "Could not read a complete direction feed. Check the shared folder.",error);
      ResetEstimate(state);
      if(!missing) state.armed_at=now+1000;
      state.status="Waiting";
      state.details=missing ? "A new position can be detected on a browser refresh or live source update."
                            : "A complete direction feed is needed for "+state.name+".";
      return;
   }
   for(int i=0;result==1 && i<ArraySize(samples);i++)
   {
      const DirectionSample sample=samples[i];
      const long armed_at=sample.polled_opening ? estimate_enabled_at : MathMax(state.armed_at,estimate_enabled_at);
      if(sample.at<=state.last_at) continue;
      if(sample.count==0 && sample.source_at>0) ClearFlatPanelDirection(row.id,sample.source_at);
      if(sample.at<armed_at || (sample.source_at>0 && sample.source_at<armed_at) ||
         (sample.count>0 && row.open_trades==0 && row.sample_at>=sample.source_at)) continue;
      state.last_at=sample.at;
      const bool tracking=sample.count>0 && sample.symbol!="-";
      const string broker=tracking ? PreviewBrokerSymbol(sample.symbol) : "";
      const long opened=state.cycle.OpenedAt();
      const int previous_side=state.cycle.Direction();
      const double previous_pl=state.cycle.LastPL(),previous_price=state.cycle.LastPrice();
      const bool same_trade=sample.key==state.key && sample.symbol==state.source_symbol && broker==state.broker &&
         (sample.trade_index==0 || state.trade_index==0 || sample.trade_index==state.trade_index);
      if(!tracking || !same_trade) state.trade_index=0;
      if(tracking && sample.trade_index>0) state.trade_index=sample.trade_index;
      const bool fresh=now-sample.source_at<DirectionSampleFreshMs;
      int panel_side=0;
      const bool observed_opening=sample.polled_opening && broker!="";
      if(observed_opening)
      {
         if(!PolledOpeningWithinFollowUp(sample.source_at,now,follow_up_ms))
         {
            LogEstimateEnd(state.id,sample.source_at,0,now,"The EA first read the opening after its follow-up window ended.");
            ResetEstimate(state);
            continue;
         }
         // The opening still identifies the trade during its window. A late quote or panel direction cannot confirm it.
         if(fresh) panel_side=PanelSideForOpening(row,sample,broker,writer);
         state.armed_at=sample.source_at;
         state.cycle.ArmObservedOpening(sample.count,follow_up_ms);
         state.additional=sample.additional;
      }
      const bool repeated_poll=state.cycle.PolledOpening() && same_trade && fresh &&
         sample.source_at-state.cycle.LastSourceAt()<=DirectionSampleFreshMs && previous_price>0 && sample.pl==previous_pl;
      const double price=!repeated_poll && panel_side==0 && state.cycle.Armed() && tracking && fresh
         ? DirectionMidpoint(broker,sample.source_at) : 0;
      const PaperDirectionEvent event=state.cycle.Observe(tracking && broker=="" ? -1 : sample.count,sample.source_at,
         same_trade,sample.pl,price,fresh,panel_side);
      if(sample.source_at>state.source_pl_at && state.cycle.OpenedAt()>0 && sample.source_at==state.cycle.LastSourceAt())
      {
         state.source_pl_at=sample.source_at;
         state.source_pl=sample.pl;
      }
      if(event==PAPER_OPENED && !observed_opening) state.additional="";
      state.key=sample.key;
      state.source_symbol=sample.symbol;
      state.broker=broker;
      if(event==PAPER_PANEL_DIRECTION)
         Print("SignalStart direction | signal ",state.id," | ",EstimateText(state.cycle.Direction()),
               " | used the existing panel direction for the ",broker," opening at ",DirectionTime(sample.source_at));
      else if(event==PAPER_ESTIMATED)
      {
         RememberPanelDirection(state.id,sample.symbol,broker,sample.count,state.cycle.Direction(),sample.source_at);
         Print("SignalStart direction | signal ",state.id," | ",EstimateText(state.cycle.Direction())," | first seen ",
               DirectionTime(opened)," | two comparisons agreed at ",DirectionTime(sample.source_at)," | P/L ",previous_pl," to ",sample.pl,
               " | ",broker," midpoint ",previous_price," to ",price);
      }
      else if(event==PAPER_OPENED)
         Print("SignalStart direction | signal ",state.id," | opening first seen ",DirectionTime(sample.source_at),
               " | Open Trades date ",sample.key," | ",sample.count," open | P/L ",sample.pl," | ",broker," midpoint ",
               price>0 ? DoubleToString(price,(int)SymbolInfoInteger(broker,SYMBOL_DIGITS)+1) : "unavailable",
               observed_opening && !fresh ? " | First read was delayed. Waiting for fresh P/L and price comparisons." : "");
      else if(event==PAPER_CLOSED)
         LogEstimateEnd(state.id,opened,previous_side,sample.at,"Flat observed. Compare with the selected signal’s History.");
      else if(event==PAPER_INTERRUPTED)
         LogEstimateEnd(state.id,opened,previous_side,sample.at,"Observation interrupted. Verify the position in the selected signal’s History.");
   }
   if(row.open_trades==0 && row.sample_at>=state.cycle.LastSourceAt())
   {
      if(state.cycle.OpenedAt()>0) state.cycle.Reset();
      state.key="";
      state.status="Waiting";
      state.details="The selected signal is flat. Waiting for a new position.";
      return;
   }
   if(state.source_symbol!="" && state.source_symbol!="-" && state.broker=="")
   {
      state.status="Symbol map";
      state.details="No unambiguous broker symbol for "+state.source_symbol+". Check Symbol Map.";
      LogBridgeIssue(state.name+" (signal "+state.id+")",state.details);
      return;
   }
   const bool pending_poll=state.cycle.PendingPolledOpening(now);
   const bool expired_poll=state.cycle.PolledOpening() && state.cycle.Direction()==0 && !pending_poll;
   if((result==1 && ArraySize(samples)==0) || expired_poll ||
      (!state.cycle.Monitoring(now) && now-state.cycle.LastSourceAt()>DirectionSampleFreshMs))
   {
      LogEstimateEnd(state.id,state.cycle.OpenedAt(),state.cycle.Direction(),now,
         expired_poll ? "Direction was unconfirmed when the follow-up window ended. Last source sample "+
                        DirectionTime(state.cycle.LastSourceAt())+". No estimated order was submitted."
                      : "Source samples became unavailable or stale.");
      state.cycle.Reset();
      state.key="";
      state.status="Waiting";
      state.details="A fresh observation from a browser refresh or live source update is needed.";
      return;
   }
   const int side=state.cycle.Direction();
   const int threshold=SignalTradeIndex(state.id);
   const int retained_side=RetainedPanelSide(row);
   if(retained_side==0 || retained_side==side) BuildEstimatedOrders(state,now,side,threshold);
   if(side!=0)
   {
      const bool index_missing=threshold>0 && state.trade_index==0;
      if(index_missing)
         LogBridgeIssue(state.name+" (signal "+state.id+")","Estimated order is waiting for its observed trade index.");
      bool processed=ArraySize(state.entries)>0 && state.entries[0].order.at==state.cycle.OpenedAt();
      for(int i=0;processed && i<ArraySize(state.entries);i++)
         processed=state.entries[i].processed;
      if(processed) return;
      state.status=EstimateText(side);
      if(index_missing)
         state.details="Waiting for the observed source trade index before submitting.";
      else if(state.cycle.UsedPanelDirection())
         state.details="Used the existing panel direction when the new trade was detected.";
      else
         state.details="Two consecutive P/L and price comparisons agreed at "+DirectionTime(state.cycle.ConfirmedAt())+".";
   }
   else if(state.cycle.OpenedAt()>0)
   {
      state.status="Waiting for P/L update";
      state.details="Comparing floating P/L and price for two consecutive results that agree.\nLatest P/L "+
         DoubleToString(state.cycle.LastPL(),2)+" | "+state.broker+" midpoint "+
         (state.cycle.LastPrice()>0 ? DoubleToString(state.cycle.LastPrice(),(int)SymbolInfoInteger(state.broker,SYMBOL_DIGITS)+1) : "unavailable");
   }
   else
   { state.status="Waiting"; state.details="A new source position is needed to start an estimate."; }
}

#include "MixedDirectionExecution.mqh"

void CheckEstimatedDirection(const bool bridge_available,const bool check_idle)
{
   const string blocked=EstimateTradingBlock();
   SyncEstimateArming(blocked);
   const string writer=bridge_available && panel_signals_available && blocked=="" ? BridgeWriter() : "";
   if(writer=="")
   {
      if(estimate_auto_trade && blocked!="") LogBridgeIssue("Copy Estimates",blocked);
      SyncEstimateArming("Waiting");
      estimate_status=estimate_auto_trade ? "Waiting" : "Off";
      estimate_details=blocked!="" ? blocked : "Waiting for the selected signals and shared folder.";
      return;
   }
   SetPanelDirectionWriter(writer);
   bool retained[];
   ArrayResize(retained,ArraySize(estimates)); ArrayInitialize(retained,false);
   int active=0;
   const long checked_at=(long)GetTickCount64();
   for(int i=0;i<ArraySize(panel_signals);i++)
   {
      if(!panel_signals[i].enabled) continue;
      const string id=panel_signals[i].id;
      int index=EstimateIndex(id);
      if(index<0)
      {
         index=ArraySize(estimates);
         if(ArrayResize(estimates,index+1)<0 || ArrayResize(retained,index+1)<0) return;
         SignalEstimate fresh;
         fresh.cycle.Reset();
         fresh.mixed_mode=false;
         fresh.mixed.opened=0;
         fresh.last_at=0; fresh.trade_index=0; fresh.next_check=0;
         fresh.additional="";
         fresh.id=id;
         fresh.armed_at=NowMs();
         estimates[index]=fresh;
      }
      estimates[index].name=panel_signals[i].name;
      retained[index]=true;
      const long due=estimates[index].next_check;
      const bool mixed=mixed_direction_enabled && StringFind(panel_signals[i].symbols,"|")>=0;
      const bool mode_changed=mixed!=estimates[index].mixed_mode;
      if(mode_changed)
      {
         ResetEstimate(estimates[index]);
         estimates[index].mixed_mode=mixed;
      }
      const bool closed=panel_signals[i].open_trades==0 && estimates[index].cycle.OpenedAt()>0 &&
         panel_signals[i].sample_at>=estimates[index].cycle.LastSourceAt();
      const bool mixed_count_changed=mixed && estimates[index].mixed.opened>0 &&
         estimates[index].mixed.count!=panel_signals[i].open_trades;
      if(check_idle || closed || mode_changed || mixed_count_changed || (due>0 && checked_at>=due))
      {
         if(mixed) CheckMixedDirection(estimates[index],panel_signals[i],writer,checked_at);
         else
         {
            CheckSignalEstimate(estimates[index],panel_signals[i],writer);
            const int interval=estimates[index].cycle.PolledOpening() ? (int)MathMin(EstimateUpdateSeconds,8) : EstimateUpdateSeconds;
            estimates[index].next_check=estimates[index].cycle.Monitoring(NowMs()) ? checked_at+(long)interval*1000 : 0;
         }
      }
      if(EstimateOpeningTime(estimates[index])>0) active++;
   }
   for(int i=ArraySize(estimates)-1;i>=0;i--)
      if(!retained[i]) ArrayRemove(estimates,i,1);
   estimate_status=(string)active+" observing / "+(string)ArraySize(estimates)+" selected";
   estimate_details="Hover over a signal's Copy status for its direction and order details.";
}
