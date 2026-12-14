#define MIXED_FOLLOWUP_LIMIT 12

struct MixedPLSample { long at; double pl; };
struct MixedOpeningFrame
{
   string symbol,key,symbols;
   long opened,index;
   int count;
   MixedPLSample baseline[],samples[];
};

bool ReadMixedPL(const int file,const long min_at,const long max_at,MixedPLSample &sample)
{
   string fields[];
   if(StringSplit(FileReadString(file),'\t',fields)!=2 || StringLen(fields[0])>16 ||
      !CopyNumberField(fields[0]) || StringLen(fields[1])>23 ||
      !CopyNumberField(StringGetCharacter(fields[1],0)=='-' ? StringSubstr(fields[1],1) : fields[1],true)) return false;
   sample.at=StringToInteger(fields[0]);
   sample.pl=StringToDouble(fields[1]);
   return sample.at>=min_at && sample.at<=max_at && MathIsValidNumber(sample.pl) && MathAbs(sample.pl)<=1e12;
}

int ReadMixedOpening(const string path,const string signal_id,const long now,string &revision,MixedOpeningFrame &frame)
{
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return -1;
   if(FileSize(file)==0 || FileSize(file)>8192) { FileClose(file); return -1; }
   string fields[];
   const string identity="SSMD1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   const string header=FileReadString(file);
   const int columns=StringSplit(header,'\t',fields);
   if((columns!=5 && columns!=13) || StringFind(header,identity)!=0 || StringLen(fields[3])!=36 || fields[4]!=signal_id)
   { FileClose(file); return -1; }
   const string next=path+fields[3],end="END\t"+fields[3];
   if(next==revision) { FileClose(file); return 0; }
   if(columns==13)
   {
      if(StringLen(fields[5])>16 || !CopyNumberField(fields[5]) || StringLen(fields[6])>3 ||
         !CopyNumberField(fields[6]) || !ValidMapSymbol(fields[7]) || StringLen(fields[8])<4 || StringLen(fields[8])>35 ||
         StringLen(fields[9])>16 || !CopyNumberField(fields[9]) || StringLen(fields[10])>164 ||
         StringLen(fields[11])>2 || !CopyNumberField(fields[11]) || StringLen(fields[12])>2 || !CopyNumberField(fields[12]))
      { FileClose(file); return -1; }
      for(int i=0;i<StringLen(fields[8]);i++)
         if(StringFind("0123456789/:. -",StringSubstr(fields[8],i,1))<0) { FileClose(file); return -1; }
      frame.opened=StringToInteger(fields[5]); frame.count=(int)StringToInteger(fields[6]);
      frame.symbol=fields[7]; frame.key=fields[8]; frame.index=StringToInteger(fields[9]); frame.symbols=fields[10];
      const int prior=(int)StringToInteger(fields[11]),count=(int)StringToInteger(fields[12]);
      if(frame.opened<=0 || frame.opened>now || frame.count<2 || frame.count>100 || frame.index<=0 ||
         prior<6 || prior>MIXED_BASELINE_LIMIT || count<1 || count>MIXED_FOLLOWUP_LIMIT ||
         ArrayResize(frame.baseline,prior)!=prior || ArrayResize(frame.samples,count)!=count)
      { FileClose(file); return -1; }
      long earliest=frame.opened-4*60*60000;
      for(int i=0;i<prior;i++)
      {
         if(!ReadMixedPL(file,earliest,frame.opened-1,frame.baseline[i])) { FileClose(file); return -1; }
         earliest=frame.baseline[i].at+1;
      }
      earliest=frame.opened;
      const long latest=(long)MathMin(now,frame.opened+(long)EstimateFollowUpSeconds*1000);
      for(int i=0;i<count;i++)
      {
         if(!ReadMixedPL(file,earliest,latest,frame.samples[i])) { FileClose(file); return -1; }
         earliest=frame.samples[i].at+1;
      }
   }
   const bool complete=FileReadString(file)==end && FileIsEnding(file);
   FileClose(file);
   if(!complete) return -1;
   revision=next;
   return columns==5 ? -1 : 1;
}

bool MatchMixedBasket(const PanelSignal &row,const string symbols,const string target,const int count)
{
   if(row.history_symbol || row.open_trades!=count || StringFind(row.symbols,"|")<0) return false;
   string open_symbols=row.symbols;
   StringToUpper(open_symbols);
   string old[],open[];
   const int references=StringSplit(symbols,'|',old),available=StringSplit(open_symbols,'|',open);
   if(references<1 || references>MIXED_REFERENCE_LIMIT || available<2 || available>references+1) return false;
   for(int i=0;i<references;i++)
      if(!ValidMapSymbol(old[i]) || StringFind("|"+open_symbols+"|","|"+old[i]+"|")<0) return false;
   if(StringFind("|"+open_symbols+"|","|"+target+"|")<0) return false;
   for(int i=0;i<available;i++)
      if(open[i]!=target && StringFind("|"+symbols+"|","|"+open[i]+"|")<0) return false;
   return true;
}

bool MixedReferencePrices(const MixedDirectionState &state,const long at,double &prices[])
{
   for(int i=0;i<state.references;i++)
   {
      prices[i]=DirectionMidpoint(state.reference_brokers[i],at);
      if(prices[i]<=0) return false;
   }
   return true;
}

bool LearnMixedDirection(SignalEstimate &state,const MixedOpeningFrame &frame)
{
   string symbols[];
   state.mixed.references=StringSplit(frame.symbols,'|',symbols);
   for(int i=0;i<state.mixed.references;i++)
   {
      const string broker=PreviewBrokerSymbol(symbols[i]);
      if(broker=="" || (broker==state.broker && symbols[i]!=frame.symbol)) return false;
      for(int j=0;j<i;j++) if(state.mixed.reference_brokers[j]==broker) return false;
      state.mixed.reference_brokers[i]=broker;
   }
   MixedBaselineChanges changes;
   changes.count=0;
   double prices[MIXED_REFERENCE_LIMIT],previous[MIXED_REFERENCE_LIMIT];
   double last_pl=0;
   bool have_previous=false;
   for(int i=0;i<ArraySize(frame.baseline);i++)
   {
      if(!MixedReferencePrices(state.mixed,frame.baseline[i].at,prices)) { have_previous=false; continue; }
      if(have_previous)
      {
         const int index=changes.count++;
         changes.moves[index].pl=frame.baseline[i].pl-last_pl;
         for(int j=0;j<state.mixed.references;j++) changes.moves[index].price[j]=prices[j]-previous[j];
      }
      for(int j=0;j<state.mixed.references;j++) previous[j]=prices[j];
      have_previous=true;
      last_pl=frame.baseline[i].pl;
   }
   return FitMixedDirectionModel(changes,state.mixed.references,state.mixed.model);
}

void ObserveMixedPL(SignalEstimate &state,const MixedPLSample &sample,const long now)
{
   if(sample.at<=state.mixed.last_at || now-sample.at>=DirectionSampleFreshMs) return;
   state.mixed.last_at=sample.at;
   if(state.mixed.anchor_at>0 && sample.at-state.mixed.anchor_at>DirectionSampleFreshMs)
   { state.mixed.anchor_at=0; state.mixed.evidence.Reset(); }
   if(state.mixed.anchor_at>0 && sample.pl==state.mixed.pl) return;
   double prices[MIXED_REFERENCE_LIMIT];
   const double target_price=DirectionMidpoint(state.broker,sample.at);
   if(target_price<=0 || !MixedReferencePrices(state.mixed,sample.at,prices))
   { state.mixed.anchor_at=0; state.mixed.evidence.Reset(); return; }
   if(state.mixed.anchor_at>0)
   {
      MixedPriceMoves move;
      move.pl=sample.pl-state.mixed.pl;
      for(int j=0;j<state.mixed.references;j++) move.price[j]=prices[j]-state.mixed.reference_prices[j];
      const double step=SymbolInfoDouble(state.broker,SYMBOL_POINT);
      state.mixed.side=state.mixed.evidence.Observe(move,state.mixed.model,state.mixed.references,
                                                   target_price-state.mixed.target_price,step);
      if(state.mixed.side!=0) state.mixed.confirmed=sample.at;
   }
   for(int j=0;j<state.mixed.references;j++) state.mixed.reference_prices[j]=prices[j];
   state.mixed.pl=sample.pl;
   state.mixed.target_price=target_price;
   state.mixed.anchor_at=sample.at;
}

void CheckMixedDirection(SignalEstimate &state,const PanelSignal &row,const string writer,const long checked_at)
{
   RevokeEstimatedEntries(state);
   state.next_check=0;
   const long now=NowMs();
   const string path="SignalStartBridge\\mixed-direction-"+row.id+"-"+writer+".tsv";
   if(state.mixed.opened>0 && now>state.mixed.opened+(long)EstimateFollowUpSeconds*1000 && state.mixed.side==0)
   {
      state.status="Expired";
      state.details="The follow-up window ended before the mixed-symbol direction agreed.";
      LogEstimateEnd(state.id,state.mixed.opened,0,now,state.details);
      ResetEstimate(state);
      return;
   }
   MixedOpeningFrame frame;
   const int result=ReadMixedOpening(path,row.id,now,state.mixed.revision,frame);
   if(result<0 || !PanelFeedFresh() || (result==1 && (frame.opened<estimate_enabled_at ||
      now>frame.opened+(long)EstimateFollowUpSeconds*1000 ||
      !MatchMixedBasket(row,frame.symbols,frame.symbol,frame.count))))
   {
      ResetEstimate(state);
      state.status="Waiting";
      state.details="A fresh, identifiable opening and baseline are needed for mixed-symbol direction.";
      return;
   }
   if(result==1 && frame.opened!=state.mixed.opened)
   {
      state.mixed.opened=frame.opened;
      state.mixed.count=frame.count;
      state.mixed.symbols=frame.symbols;
      state.key=frame.key;
      state.source_symbol=frame.symbol;
      state.broker=PreviewBrokerSymbol(frame.symbol);
      state.trade_index=frame.index;
      state.mixed.last_at=0; state.mixed.anchor_at=0; state.mixed.confirmed=0; state.mixed.side=0;
      state.mixed.evidence.Reset();
      state.mixed.model_ready=state.broker!="" && LearnMixedDirection(state,frame);
      state.status="Waiting";
      state.details="The baseline could not isolate the existing positions. Check the symbol map and source observations.";
   }
   if(result==1 && (frame.symbol!=state.source_symbol || frame.key!=state.key || frame.index!=state.trade_index ||
      frame.count!=state.mixed.count || frame.symbols!=state.mixed.symbols))
   { ResetEstimate(state); state.status="Waiting"; state.details="The mixed-symbol opening changed."; return; }
   if(!MatchMixedBasket(row,state.mixed.symbols,state.source_symbol,state.mixed.count))
   { ResetEstimate(state); state.status="Waiting"; state.details="The mixed-symbol basket changed."; return; }
   if(!state.mixed.model_ready || now>state.mixed.opened+(long)EstimateFollowUpSeconds*1000) return;
   if(state.mixed.side==0)
   {
      state.next_check=checked_at+(long)MathMin(EstimateUpdateSeconds,8)*1000;
      if(result==1)
         for(int i=0;i<ArraySize(frame.samples) && state.mixed.side==0;i++) ObserveMixedPL(state,frame.samples[i],now);
      if(state.mixed.side==0)
      { state.status="Calculating"; state.details="Comparing the remaining P/L movement with "+state.broker+"."; return; }
      Print("SignalStart mixed-symbol direction | signal ",state.id," | ",state.source_symbol," | ",EstimateText(state.mixed.side));
      state.status=EstimateText(state.mixed.side);
      state.details="Direction inferred from the P/L remaining after accounting for the existing positions.";
   }
   if(result==1)
   {
      const MixedPLSample latest=frame.samples[ArraySize(frame.samples)-1];
      state.mixed.last_at=latest.at;
      state.source_pl_at=latest.at;
      state.source_pl=latest.pl;
   }
   const long confirmed=state.mixed.confirmed,opened=state.mixed.opened;
   if(!EstimateOrderFresh(estimate_enabled_at,opened,confirmed,state.mixed.last_at,now)) return;
   state.next_check=checked_at+(long)MathMin(EstimateUpdateSeconds,8)*1000;
   if(ArraySize(state.entries)!=1 || state.entries[0].order.at!=opened)
   {
      if(ArrayResize(state.entries,1)!=1) return;
      EstimatedEntry entry;
      ZeroMemory(entry);
      PrepareEstimatedEntry(entry.order,state,opened,state.mixed.side,state.key,state.trade_index);
      state.entries[0]=entry;
   }
   if(state.entries[0].order.id=="" || state.entries[0].order.close_group=="" || state.entries[0].processed) return;
   state.entries[0].order.lots=fixed_lots;
   state.entries[0].order.source_pl_at=state.source_pl_at;
   state.entries[0].order.source_pl=state.source_pl;
   state.entries[0].order.active_until=(long)MathMin(confirmed+DirectionSampleFreshMs,opened+(long)EstimateFollowUpSeconds*1000);
}
