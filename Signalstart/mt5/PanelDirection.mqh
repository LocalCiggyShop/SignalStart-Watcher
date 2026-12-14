#define PANEL_QUOTE_HISTORY 32
const long PANEL_QUOTE_TOLERANCE_MS=15000;

struct PanelQuoteHistory
{
   long at[PANEL_QUOTE_HISTORY];
   double midpoint[PANEL_QUOTE_HISTORY];
   int next,count;
};

struct PanelDirectionSample
{
   string signal_id,symbol,key,broker;
   long at;
   double pl,midpoint;
   int side,open_trades,comparison;
   bool restored;
   PanelQuoteHistory quotes;
};

PanelDirectionSample panel_directions[];
string panel_directions_revision="";
bool panel_directions_available=false;
string panel_direction_path="";
string panel_direction_writer="";
bool panel_direction_restore_pending=true;
const string panel_direction_state_file="panel-direction-state.tsv";
const string panel_direction_state_version="PANELDIRECTION2";

struct PanelDirectionBias
{
   string signal_id,symbol,broker;
   long at,observed_at,previous_observed_at;
   int open_trades,previous_open_trades,side;
};

PanelDirectionBias panel_direction_biases[];

int FindPanelDirection(const string signal_id)
{
   for(int i=0;i<ArraySize(panel_directions);i++)
      if(panel_directions[i].signal_id==signal_id) return i;
   return -1;
}

void CapturePanelQuote(PanelDirectionSample &sample,const long offset)
{
   MqlTick tick;
   if(sample.broker=="" || !SymbolInfoTick(sample.broker,tick) || tick.bid<=0 || tick.ask<tick.bid) return;
   const long at=tick.time_msc-offset*1000;
   const int last=(sample.quotes.next+PANEL_QUOTE_HISTORY-1)%PANEL_QUOTE_HISTORY;
   if(at<=0 || (sample.quotes.count>0 && at<=sample.quotes.at[last])) return;
   const int next=sample.quotes.next;
   sample.quotes.at[next]=at;
   sample.quotes.midpoint[next]=(tick.bid+tick.ask)/2;
   sample.quotes.next=(next+1)%PANEL_QUOTE_HISTORY;
   if(sample.quotes.count<PANEL_QUOTE_HISTORY) sample.quotes.count++;
}

void CapturePanelDirectionQuotes()
{
   const int count=ArraySize(panel_directions);
   long offset=0;
   if(!panel_directions_available || count==0 || !DirectionBrokerOffset(offset)) return;
   for(int i=0;i<count;i++) CapturePanelQuote(panel_directions[i],offset);
}

double PanelDirectionMidpoint(const PanelDirectionSample &sample)
{
   long nearest=PANEL_QUOTE_TOLERANCE_MS+1;
   double midpoint=0;
   for(int i=0;i<sample.quotes.count;i++)
   {
      const long distance=(long)MathAbs(sample.quotes.at[i]-sample.at);
      if(distance>=nearest) continue;
      nearest=distance;
      midpoint=sample.quotes.midpoint[i];
   }
   return midpoint;
}

bool ReadPanelDirections(const string path)
{
   if(path=="") return false;
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   string fields[];
   const string header=FileReadString(file);
   const string identity="SSPD1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   if(FileSize(file)>192000 || StringFind(header,identity)!=0 || StringSplit(header,'\t',fields)!=5 ||
      StringLen(fields[3])!=36 || !CopyNumberField(fields[4])) { FileClose(file); return false; }
   const string revision=path+fields[3],end="END\t"+fields[3];
   const long count=StringToInteger(fields[4]),now=NowMs();
   if(count<0 || count>4000) { FileClose(file); return false; }
   if(revision==panel_directions_revision) { FileClose(file); return true; }
   PanelDirectionSample samples[];
   if(ArrayResize(samples,(int)count)!=(int)count) { FileClose(file); return false; }
   for(int i=0;i<count;i++)
   {
      if(StringSplit(FileReadString(file),'\t',fields)!=5 || !CopyNumberField(fields[0]) || StringLen(fields[0])>19 ||
         !ValidMapSymbol(fields[1]) || fields[2]=="" || StringLen(fields[2])>188 ||
         !CopyNumberField(fields[3]) ||
         !CopyNumberField(StringGetCharacter(fields[4],0)=='-' ? StringSubstr(fields[4],1) : fields[4],true))
      { FileClose(file); return false; }
      samples[i].at=StringToInteger(fields[3]);
      if(samples[i].at<=0 || samples[i].at>now+5000) { FileClose(file); return false; }
      samples[i].signal_id=fields[0]; samples[i].symbol=fields[1]; samples[i].key=fields[2];
      samples[i].pl=StringToDouble(fields[4]);
      samples[i].side=0;
      samples[i].comparison=0;
      samples[i].open_trades=0;
      samples[i].restored=false;
      samples[i].midpoint=0;
      ZeroMemory(samples[i].quotes);
   }
   const bool complete=FileReadString(file)==end && FileIsEnding(file);
   FileClose(file);
   if(!complete) return false;

   long offset=0;
   const bool clock_ready=count>0 && DirectionBrokerOffset(offset);
   const long max_gap=(long)((source_poll_seconds>0 ? source_poll_seconds : active_check_seconds)+SOURCE_REFRESH_GRACE_SECONDS)*1000;
   for(int i=0;i<count;i++)
   {
      const int previous=FindPanelDirection(samples[i].signal_id);
      samples[i].broker=PreviewBrokerSymbol(samples[i].symbol);
      if(previous>=0 && samples[i].at==panel_directions[previous].at &&
         samples[i].key==panel_directions[previous].key && samples[i].symbol==panel_directions[previous].symbol &&
         samples[i].broker==panel_directions[previous].broker)
      {
         samples[i]=panel_directions[previous];
         continue;
      }
      if(previous>=0 && samples[i].broker==panel_directions[previous].broker)
         samples[i].quotes=panel_directions[previous].quotes;
      if(clock_ready && samples[i].broker!="" && SymbolSelect(samples[i].broker,true))
         CapturePanelQuote(samples[i],offset);
      samples[i].midpoint=PanelDirectionMidpoint(samples[i]);
      if(previous<0 || samples[i].key!=panel_directions[previous].key ||
         samples[i].symbol!=panel_directions[previous].symbol || samples[i].broker!=panel_directions[previous].broker) continue;
      const long gap=samples[i].at-panel_directions[previous].at;
      if(gap<=0 || gap>max_gap) continue;
      const PanelDirectionSample prior=panel_directions[previous];
      samples[i].comparison=DirectionFromMoves(prior.pl,samples[i].pl,prior.midpoint,samples[i].midpoint);
      samples[i].side=DirectionFromAgreement(prior.comparison,samples[i].comparison);
   }
   if(!ArraySwap(panel_directions,samples))
   {
      ArrayResize(panel_directions,(int)count);
      for(int i=0;i<count;i++) panel_directions[i]=samples[i];
   }
   panel_directions_revision=revision;
   return true;
}

int FindPanelDirectionBias(const string signal_id)
{
   for(int i=0;i<ArraySize(panel_direction_biases);i++)
      if(panel_direction_biases[i].signal_id==signal_id) return i;
   return -1;
}

void SetPanelDirectionWriter(const string writer)
{
   if(writer==panel_direction_writer) return;
   panel_direction_writer=writer;
   panel_direction_path=writer=="" ? "" : "SignalStartBridge\\panel-direction-"+writer+".tsv";
   ArrayFree(panel_direction_biases);
   ArrayFree(panel_directions);
   panel_directions_revision="";
   panel_directions_available=false;
}

void ClearFlatPanelDirection(const string id,const long flat_at)
{
   const int bias=FindPanelDirectionBias(id),sample=FindPanelDirection(id);
   if(bias>=0 && panel_direction_biases[bias].at<=flat_at) ArrayRemove(panel_direction_biases,bias,1);
   if(sample>=0 && panel_directions[sample].at<=flat_at) ArrayRemove(panel_directions,sample,1);
}

void ObservePanelBasket(PanelDirectionBias &bias,const int count,const long at)
{
   if(at<=bias.observed_at) return;
   if(count!=bias.open_trades)
   {
      bias.previous_open_trades=bias.open_trades;
      bias.previous_observed_at=bias.observed_at;
      bias.open_trades=count;
   }
   bias.observed_at=at;
}

void RememberPanelDirection(const string id,const string symbol,const string broker,const int count,
                            const int side,const long at)
{
   int index=FindPanelDirectionBias(id);
   if(index>=0 && panel_direction_biases[index].at>at) return;
   if(index<0)
   {
      index=ArraySize(panel_direction_biases);
      if(ArrayResize(panel_direction_biases,index+1,16)!=index+1) return;
   }
   panel_direction_biases[index].signal_id=id;
   panel_direction_biases[index].symbol=symbol;
   panel_direction_biases[index].broker=broker;
   panel_direction_biases[index].at=at;
   panel_direction_biases[index].observed_at=at;
   panel_direction_biases[index].previous_observed_at=0;
   panel_direction_biases[index].open_trades=count;
   panel_direction_biases[index].previous_open_trades=0;
   panel_direction_biases[index].side=side;
}

bool RetainedPanelDirection(const PanelSignal &row,PanelDirectionBias &direction)
{
   if(!row.enabled || row.open_trades<=0) return false;
   const int index=FindPanelDirectionBias(row.id);
   if(index<0) return false;
   direction=panel_direction_biases[index];
   return (row.history_symbol || row.symbols=="" || row.symbols==direction.symbol) &&
      direction.broker==PreviewBrokerSymbol(direction.symbol);
}

int RetainedPanelSide(const PanelSignal &row)
{
   PanelDirectionBias direction;
   return RetainedPanelDirection(row,direction) ? direction.side : 0;
}

bool PanelDirectionUsable(const PanelSignal &row,const PanelDirectionSample &sample)
{
   return row.enabled && row.open_trades>0 && sample.open_trades==row.open_trades &&
      (sample.side==1 || sample.side==-1) && (sample.midpoint>0 || sample.restored) && sample.symbol==row.symbols &&
      sample.at>=row.sample_at && Fresh(sample.at) && sample.broker!="" && sample.broker==PreviewBrokerSymbol(sample.symbol);
}

int PanelDirectionIntervalSeconds()
{
   return source_poll_seconds>0 ? source_poll_seconds : active_check_seconds;
}

void SavePanelDirectionState()
{
   if(!receiver_ready || panel_direction_path=="" || panel_direction_path!=WriterSnapshot("panel-direction") ||
      !MatchesReceiver("SignalStartBridge\\receiver.tsv")) return;
   const int interval=PanelDirectionIntervalSeconds();
   const long detached_at=NowMs();
   string body="";
   int saved=0;
   if(interval>=120 && panel_directions_available && panel_signals_available && snapshot_available && PanelFeedFresh())
   {
      for(int i=0;i<ArraySize(panel_signals);i++)
      {
         const PanelSignal row=panel_signals[i];
         const int index=FindPanelDirection(row.id);
         if(index<0) continue;
         PanelDirectionSample sample=panel_directions[index];
         PanelDirectionBias direction;
         const bool matches=RetainedPanelDirection(row,direction) && sample.symbol==direction.symbol &&
            sample.broker==direction.broker && sample.open_trades==row.open_trades &&
            sample.at>=row.sample_at && Fresh(sample.at);
         if(matches) sample.side=direction.side;
         else if(!PanelDirectionUsable(row,sample)) continue;
         body+=sample.signal_id+"\t"+sample.symbol+"\t"+sample.key+"\t"+sample.broker+"\t"+(string)sample.at+"\t"+
            (string)sample.open_trades+"\t"+(string)sample.side+"\t"+DoubleToString(sample.midpoint,16)+"\r\n";
         saved++;
      }
   }
   const string header=ReceiverIdentity()+"\t"+panel_direction_state_version+"\t"+panel_direction_path+"\t"+
      (string)detached_at+"\t"+(string)interval+"\t"+(string)saved+"\r\n";
   const bool exists=FileIsExist("SignalStartBridge\\"+panel_direction_state_file);
   if(saved>0 || exists) WriteBridgeFile(panel_direction_state_file,header+body+"END\r\n",exists);
}

bool ReadSavedPanelDirections(PanelDirectionSample &saved[])
{
   const string path="SignalStartBridge\\"+panel_direction_state_file;
   if(!FileIsExist(path)) return false;
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   const string header=FileReadString(file);
   const string identity=ReceiverIdentity()+"\t"+panel_direction_state_version+"\t"+panel_direction_path+"\t";
   string fields[];
   if(FileSize(file)>1500000 || StringFind(header,identity)!=0 || StringSplit(header,'\t',fields)!=8 ||
      !CopyNumberField(fields[5]) || !CopyNumberField(fields[6]) || !CopyNumberField(fields[7]))
   { FileClose(file); return false; }
   const long detached=StringToInteger(fields[5]),interval=StringToInteger(fields[6]),count=StringToInteger(fields[7]);
   if(interval<60 || interval>3600 || count<0 || count>4000 ||
      !PanelDirectionRestartAllowed((int)MathMin(interval,PanelDirectionIntervalSeconds()),detached,initialized_at) ||
      ArrayResize(saved,(int)count)!=(int)count)
   { FileClose(file); return false; }

   for(int i=0;i<count;i++)
   {
      if(StringSplit(FileReadString(file),'\t',fields)!=8 ||
         !CopyNumberField(fields[0]) || StringLen(fields[0])>19 || !ValidMapSymbol(fields[1]) ||
         fields[2]=="" || StringLen(fields[2])>188 || !ValidMapSymbol(fields[3]) ||
         !CopyNumberField(fields[4]) || !CopyNumberField(fields[5]) || (fields[6]!="1" && fields[6]!="-1") ||
         !CopyNumberField(fields[7],true,16))
      { FileClose(file); return false; }
      const long at=StringToInteger(fields[4]),open_trades=StringToInteger(fields[5]);
      saved[i].midpoint=StringToDouble(fields[7]);
      if(at<=0 || at>detached+1000 || open_trades<=0 || open_trades>2147483647)
      { FileClose(file); return false; }
      saved[i].signal_id=fields[0]; saved[i].symbol=fields[1]; saved[i].key=fields[2]; saved[i].broker=fields[3];
      saved[i].at=at; saved[i].open_trades=(int)open_trades; saved[i].side=(int)StringToInteger(fields[6]);
   }
   const bool complete=FileReadString(file)=="END" && FileIsEnding(file);
   FileClose(file);
   return complete;
}

void RestorePanelDirections()
{
   PanelDirectionSample saved[];
   if(!ReadSavedPanelDirections(saved)) return;
   for(int i=0;i<ArraySize(panel_signals);i++)
   {
      const PanelSignal row=panel_signals[i];
      const int index=FindPanelDirection(row.id);
      if(index<0 || !row.enabled || row.open_trades<=0) continue;
      const PanelDirectionSample latest=panel_directions[index];
      if(latest.side!=0 || latest.symbol!=row.symbols || latest.broker=="" || !Fresh(latest.at)) continue;
      for(int j=0;j<ArraySize(saved);j++)
      {
         if(saved[j].signal_id!=row.id || saved[j].key!=latest.key || saved[j].symbol!=latest.symbol ||
            saved[j].broker!=latest.broker || saved[j].open_trades!=row.open_trades || saved[j].at>latest.at) continue;
         // A saved quote belongs to its original observation, even when the trades match a newer one.
         if(latest.midpoint<=0 && latest.at==saved[j].at) panel_directions[index].midpoint=saved[j].midpoint;
         panel_directions[index].side=saved[j].side;
         panel_directions[index].comparison=saved[j].side;
         panel_directions[index].open_trades=row.open_trades;
         panel_directions[index].restored=true;
         break;
      }
   }
}

void RefreshPanelDirections()
{
   if(!panel_signals_available || !snapshot_available) return;
   const string writer=BridgeWriter();
   if(writer=="") return;
   SetPanelDirectionWriter(writer);
   if(!PanelFeedFresh()) return;
   panel_directions_available=ReadPanelDirections(panel_direction_path);
   if(!panel_directions_available)
   {
      ArrayFree(panel_directions);
      panel_directions_revision="";
   }

   if(panel_direction_restore_pending && panel_directions_available)
   {
      panel_direction_restore_pending=false;
      RestorePanelDirections();
   }

   PanelDirectionBias biases[];
   const int count=ArraySize(panel_signals);
   if(ArrayResize(biases,count)!=count) return;
   int retained=0;
   for(int i=0;i<count;i++)
   {
      const PanelSignal row=panel_signals[i];
      if(!row.enabled) continue;
      if(row.open_trades==0)
      {
         ClearFlatPanelDirection(row.id,row.sample_at);
         const int newer=FindPanelDirectionBias(row.id);
         if(newer>=0) biases[retained++]=panel_direction_biases[newer];
         continue;
      }
      const int sample=FindPanelDirection(row.id),previous=FindPanelDirectionBias(row.id);
      if(sample>=0 && panel_directions[sample].open_trades==0) panel_directions[sample].open_trades=row.open_trades;
      const bool retained_side=previous>=0 &&
         (row.history_symbol || row.symbols=="" || row.symbols==panel_direction_biases[previous].symbol);
      if(sample>=0 && PanelDirectionUsable(row,panel_directions[sample]) &&
         (!retained_side || panel_directions[sample].at>panel_direction_biases[previous].at))
      {
         const PanelDirectionSample direction=panel_directions[sample];
         biases[retained].signal_id=row.id;
         biases[retained].symbol=direction.symbol;
         biases[retained].broker=direction.broker;
         biases[retained].at=direction.at;
         biases[retained].observed_at=direction.at;
         biases[retained].previous_observed_at=0;
         biases[retained].open_trades=row.open_trades;
         biases[retained].previous_open_trades=0;
         biases[retained].side=direction.side;
         retained++;
      }
      else if(retained_side)
      {
         PanelDirectionBias bias=panel_direction_biases[previous];
         // The matching sample proves the count. Keep the preceding count for an opening read after the panel.
         if(sample>=0 && row.open_trades>0 && panel_directions[sample].open_trades==row.open_trades &&
            panel_directions[sample].symbol==bias.symbol && panel_directions[sample].broker==bias.broker &&
            panel_directions[sample].at>=row.sample_at && Fresh(panel_directions[sample].at))
            ObservePanelBasket(bias,row.open_trades,panel_directions[sample].at);
         biases[retained++]=bias;
      }
   }
   ArrayResize(biases,retained);
   if(!ArraySwap(panel_direction_biases,biases))
   {
      ArrayResize(panel_direction_biases,retained);
      for(int i=0;i<retained;i++) panel_direction_biases[i]=biases[i];
   }
}

bool EligiblePanelBias(const PanelDirectionBias &bias,const DirectionSample &opening,const string broker)
{
   return bias.symbol==opening.symbol && bias.broker==broker && bias.at<opening.source_at &&
      ((Fresh(bias.observed_at) && PanelBiasMatchesOpening(bias.open_trades,opening.count,
         bias.observed_at,opening.source_at,opening.previous_count)) ||
       (bias.open_trades==opening.count && Fresh(bias.previous_observed_at) && PanelBiasMatchesOpening(bias.previous_open_trades,opening.count,
         bias.previous_observed_at,opening.source_at,opening.previous_count)));
}

int PanelSideForOpening(const PanelSignal &row,const DirectionSample &opening,const string broker,const string writer)
{
   if(row.open_trades!=opening.count || row.history_symbol || row.symbols!=opening.symbol || !PanelFeedFresh() ||
      panel_direction_writer!=writer) return 0;
   const int index=FindPanelDirectionBias(row.id);
   if(index<0 || !EligiblePanelBias(panel_direction_biases[index],opening,broker)) return 0;
   ObservePanelBasket(panel_direction_biases[index],opening.count,opening.source_at);
   return panel_direction_biases[index].side;
}

string PanelDirectionText(const PanelSignal &row,const bool narrow,color &ink,string &details)
{
   ink=PANEL_MUTED;
   if(row.open_trades<=0) { details="No open trade to estimate."; return "—"; }
   if(StringFind(row.symbols,"|")>=0)
   {
      if(!InferMultiplePositionsDirection)
      { details="Direction needs a shared symbol for the price comparison."; return "—"; }
      details="Mixed-symbol direction needs a new identifiable opening and a recent P/L baseline.";
      const int mixed_index=EstimateIndex(row.id);
      if(!row.enabled || !estimate_auto_trade || !snapshot_available || !PanelFeedFresh() || mixed_index<0 ||
         !estimates[mixed_index].mixed_mode || estimates[mixed_index].mixed.opened==0) return "—";
      const int side=estimates[mixed_index].mixed.side;
      if(side==0)
      {
         details=estimates[mixed_index].details;
         return estimates[mixed_index].status=="Calculating" ? (narrow ? "…" : "Calculating") : "—";
      }
      details=EstimateText(side)+" for the new "+estimates[mixed_index].source_symbol+" trade.";
      ink=side>0 ? PANEL_GOOD : PANEL_BAD;
      return narrow ? (side>0 ? "Buy?" : "Sell?") : EstimateText(side);
   }
   if(!row.enabled || !snapshot_available || !PanelFeedFresh()) { details="Waiting for a fresh signal update."; return "—"; }
   const int index=panel_directions_available ? FindPanelDirection(row.id) : -1;
   PanelDirectionBias estimate;
   if(RetainedPanelDirection(row,estimate))
   {
      const string direction=estimate.side>0 ? "Buy" : "Sell";
      details="Possible "+direction+" confirmed at "+DirectionTime(estimate.at)+".";
      ink=estimate.side>0 ? PANEL_GOOD : PANEL_BAD;
      return narrow ? direction+"?" : "Possible "+direction;
   }
   if(index<0 || panel_directions[index].symbol!=row.symbols || panel_directions[index].open_trades!=row.open_trades ||
      panel_directions[index].at<row.sample_at ||
      !Fresh(panel_directions[index].at))
   { details="A fresh observation of an identifiable open trade is needed."; return narrow ? "…" : "Unknown"; }
   const PanelDirectionSample sample=panel_directions[index];
   if(sample.broker=="" || sample.broker!=PreviewBrokerSymbol(sample.symbol) || (sample.midpoint<=0 && !sample.restored))
   { details="A broker quote near the observation time is needed. Check Symbol Map."; return narrow ? "…" : "Unknown"; }
   if(sample.side==0)
   { details="Comparing floating P/L and price for two consecutive results that agree."; return narrow ? "…" : "Calculating"; }
   const string direction=sample.side>0 ? "Buy" : "Sell";
   details="Possible "+direction+(sample.restored ? " restored after the EA restarted."
      : " from two agreeing comparisons of floating P/L and "+sample.broker+" price.");
   ink=sample.side>0 ? PANEL_GOOD : PANEL_BAD;
   return narrow ? direction+"?" : "Possible "+direction;
}
