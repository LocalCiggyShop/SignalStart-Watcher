struct CopyOrder
{
   string id,signal_id,signal_name,symbol,close_group;
   bool estimated;
   long at,active_until,trade_index;
   int side;
   double lots,sl,tp;
};

struct CopyReceipt
{
   string status,reason,account,server,magic;
   ulong ticket,order;
   double filled,remaining;
};

string CopyOrderContext(const CopyOrder &order)
{
   return (order.estimated ? "Estimated order " : "Verified order ")+order.id+" | "+
      (order.signal_name=="" ? "signal "+order.signal_id : order.signal_name+" (signal "+order.signal_id+")")+
      " | "+(order.side>0 ? "Buy " : "Sell ")+order.symbol;
}

bool CopyIdValid(const string id)
{
   if(StringLen(id)!=28) return false;
   for(int i=0;i<28;i++)
      if(StringFind("0123456789abcdef",StringSubstr(id,i,1))<0) return false;
   return true;
}

const string copy_comment_alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const int copy_comment_name_offset=16;

string CopyCommentTag(const string id)
{
   const string hex="0123456789abcdef";
   string tag="SS+";
   // The first 72 bits of the durable ID leave room for a readable name.
   for(int i=0;i<18;i+=3)
   {
      const int bits=StringFind(hex,StringSubstr(id,i,1))*256+StringFind(hex,StringSubstr(id,i+1,1))*16+
         StringFind(hex,StringSubstr(id,i+2,1));
      tag+=StringSubstr(copy_comment_alphabet,bits/64,1)+StringSubstr(copy_comment_alphabet,bits%64,1);
   }
   return tag+" ";
}

bool CopyPositionComment(const string comment)
{
   if(StringFind(comment,"SS-")==0) return CopyIdValid(StringSubstr(comment,3,28));
   if(StringFind(comment,"SS+")!=0 || StringLen(comment)<copy_comment_name_offset ||
      StringGetCharacter(comment,copy_comment_name_offset-1)!=' ') return false;
   for(int i=3;i<copy_comment_name_offset-1;i++)
      if(StringFind(copy_comment_alphabet,StringSubstr(comment,i,1))<0) return false;
   return true;
}

bool MatchesCopyComment(const string comment,const string id)
{
   return comment=="SS-"+id || StringFind(comment,CopyCommentTag(id))==0;
}

string CopyOrderComment(const CopyOrder &order)
{
   const string tag=CopyCommentTag(order.id);
   string name=order.signal_name;
   StringTrimLeft(name);
   StringTrimRight(name);
   if(name=="") name="Signal "+order.signal_id;
   uchar bytes[];
   // StringToCharArray includes a terminating zero with WHOLE_ARRAY.
   for(int count=(int)MathMin(31-StringLen(tag),StringLen(name));count>0;count--)
   {
      const ushort last=StringGetCharacter(name,count-1);
      if(last>=0xD800 && last<=0xDBFF) continue;
      const string clipped=StringSubstr(name,0,count);
      const int encoded=StringToCharArray(tag+clipped,bytes,0,WHOLE_ARRAY,CP_UTF8);
      if(encoded>0 && encoded<=32) return tag+clipped;
   }
   return tag+"Signal";
}

string ReceiptText(string value)
{
   StringReplace(value,"\t"," "); StringReplace(value,"\r"," "); StringReplace(value,"\n"," ");
   return value=="" ? "-" : value;
}

bool CopyReceiptStatus(const string status)
{
   return status=="submitting" || status=="pending" || status=="review" || status=="filled" ||
      status=="partial" || status=="partial_closed" || status=="skipped" || status=="rejected";
}

bool CopyNumberField(const string field,const bool decimal=false,const int decimal_places=8)
{
   if(field=="") return false;
   const int point=decimal ? StringFind(field,".") : -1;
   if(point==0 || point==StringLen(field)-1 || (point>=0 && StringLen(field)-point>decimal_places+1)) return false;
   for(int i=0;i<StringLen(field);i++)
   {
      const ushort c=StringGetCharacter(field,i);
      if(i!=point && (c<'0' || c>'9')) return false;
   }
   return !decimal ? StringLen(field)<=20 : MathIsValidNumber(StringToDouble(field));
}

bool SaveReceipt(const int file,const CopyReceipt &receipt)
{
   const string line=receipt.status+"\t"+(receipt.ticket==0 ? "-" : (string)receipt.ticket)+"\t"+
      (string)receipt.order+"\t"+ReceiptText(receipt.reason)+"\t"+receipt.account+"\t"+receipt.server+"\t"+receipt.magic+"\t"+
      DoubleToString(receipt.filled,8)+"\t"+DoubleToString(receipt.remaining,8)+"\r\n";
   ResetLastError();
   const string separator=FileSize(file)>0 ? "\r\n" : "";
   if(!FileSeek(file,0,SEEK_END) || FileWriteString(file,separator+line)==0) return false;
   FileFlush(file);
   return GetLastError()==0;
}

bool ReadReceipt(const int file,CopyReceipt &receipt)
{
   string fields[];
   bool found=false;
   while(!FileIsEnding(file))
   {
      const int count=StringSplit(FileReadString(file),'\t',fields);
      if((count!=7 && count!=9) || !CopyReceiptStatus(fields[0]) ||
         (fields[1]!="-" && !CopyNumberField(fields[1])) || !CopyNumberField(fields[2]) ||
         !CopyNumberField(fields[4]) || fields[5]=="" || !CopyNumberField(fields[6])) continue;
      if(count==9 && (!CopyNumberField(fields[7],true) || !CopyNumberField(fields[8],true))) continue;
      receipt.status=fields[0]; receipt.ticket=(ulong)StringToInteger(fields[1]); receipt.order=(ulong)StringToInteger(fields[2]);
      receipt.reason=fields[3]; receipt.account=fields[4]; receipt.server=fields[5]; receipt.magic=fields[6];
      receipt.filled=count==9 ? StringToDouble(fields[7]) : 0;
      receipt.remaining=count==9 ? StringToDouble(fields[8]) : 0;
      found=true;
   }
   return found;
}

bool SymbolHasAffix(const string symbol,const string base)
{
   const int length=StringLen(base),extra=StringLen(symbol)-length;
   if(length<3 || extra<=0 || extra>12) return false;
   const string separators="._#-";
   if(StringFind(symbol,base)==0)
   {
      const string suffix=StringSubstr(symbol,length);
      if(StringFind(separators,StringSubstr(suffix,0,1))>=0) return true;
      return suffix=="M" || suffix=="MINI" || suffix=="MICRO" || suffix=="PRO" || suffix=="RAW" ||
         suffix=="ECN" || suffix=="STD" || suffix=="CASH" || suffix=="CENT";
   }
   if(StringSubstr(symbol,extra)!=base) return false;
   return StringSubstr(symbol,0,extra)=="FX" || StringFind(separators,StringSubstr(symbol,extra-1,1))>=0;
}

bool RelatedSymbol(string broker,string source)
{
   StringToUpper(broker); StringToUpper(source);
   return broker==source || SymbolHasAffix(broker,source) || SymbolHasAffix(source,broker);
}

bool CopySideAllowed(const string symbol,const int side)
{
   long mode;
   return SymbolInfoInteger(symbol,SYMBOL_TRADE_MODE,mode) &&
      (mode==SYMBOL_TRADE_MODE_FULL || (mode==SYMBOL_TRADE_MODE_LONGONLY && side==1) ||
       (mode==SYMBOL_TRADE_MODE_SHORTONLY && side==-1));
}

string BrokerSymbolName(const string source)
{
   const string mapped=MappedSymbol(source);
   bool custom=false;
   if(mapped!="") return SymbolExist(mapped,custom) && !custom ? mapped : "";
   if(SymbolExist(source,custom) && !custom) return source;
   string match="";
   bool ambiguous=false;
   for(int i=0;i<SymbolsTotal(false);i++)
   {
      const string candidate=SymbolName(i,false);
      if(!RelatedSymbol(candidate,source) || !SymbolExist(candidate,custom) || custom) continue;
      if(StringCompare(candidate,source,false)==0) return candidate;
      if(SymbolInfoInteger(candidate,SYMBOL_EXPIRATION_TIME)>0) continue;
      if(match!="") ambiguous=true;
      match=candidate;
   }
   return ambiguous ? "" : match;
}

struct BrokerSymbolPreview { string source,broker; };
BrokerSymbolPreview broker_symbol_previews[];

string PreviewBrokerSymbol(const string source)
{
   const int size=ArraySize(broker_symbol_previews);
   for(int i=0;i<size;i++)
      if(broker_symbol_previews[i].source==source) return broker_symbol_previews[i].broker;
   const string broker=BrokerSymbolName(source);
   if(ArrayResize(broker_symbol_previews,size+1,32)>size)
   {
      broker_symbol_previews[size].source=source;
      broker_symbol_previews[size].broker=broker;
   }
   return broker;
}

string CalculateCopyTakeProfit(const CopyOrder &order,const string symbol,const MqlTick &tick,
                               const double tick_size,double &tp,bool &basket_tp)
{
   int positions=0;
   double lots=0, basket_pl=0;
   const ENUM_POSITION_TYPE position_type=order.side>0 ? POSITION_TYPE_BUY : POSITION_TYPE_SELL;
   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      if(PositionGetTicket(i)==0 || PositionGetString(POSITION_SYMBOL)!=symbol ||
         (ulong)PositionGetInteger(POSITION_MAGIC)!=MagicNumber || PositionGetInteger(POSITION_TYPE)!=position_type ||
         !CopyPositionComment(PositionGetString(POSITION_COMMENT))) continue;
      positions++;
      lots+=PositionGetDouble(POSITION_VOLUME);
      basket_pl+=PositionGetDouble(POSITION_PROFIT)+PositionGetDouble(POSITION_SWAP);
   }
   if(positions<2) return "";
   if(!MathIsValidNumber(basket_pl) || basket_pl>=0) return "Midpoint TP needs a losing basket on "+symbol;

   const ENUM_ORDER_TYPE action=order.side>0 ? ORDER_TYPE_BUY : ORDER_TYPE_SELL;
   const double exit_quote=order.side>0 ? tick.bid : tick.ask;
   double profit_per_tick=0;
   if(tick_size<=0 || exit_quote+order.side*tick_size<=0 ||
      !OrderCalcProfit(action,symbol,lots,exit_quote,exit_quote+order.side*tick_size,profit_per_tick) ||
      !MathIsValidNumber(profit_per_tick) || profit_per_tick<=0)
      return "Could not value a favorable tick for the copied basket on "+symbol;

   const int digits=(int)SymbolInfoInteger(symbol,SYMBOL_DIGITS);
   tp=NormalizeDouble(MidpointTakeProfit(order.side,tick.bid,tick.ask,basket_pl,tick_size,profit_per_tick),digits);
   if(tp<=0 || (order.side>0 ? tp<=tick.ask : tp>=tick.bid)) return "Midpoint TP is too close to the entry on "+symbol;
   basket_tp=true;
   return "";
}

bool EstimateHasConflictingPosition(const CopyOrder &order,const string symbol)
{
   const ENUM_POSITION_TYPE side=order.side>0 ? POSITION_TYPE_BUY : POSITION_TYPE_SELL;
   const string name=StringSubstr(CopyOrderComment(order),copy_comment_name_offset);
   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      if(PositionGetTicket(i)==0 || PositionGetString(POSITION_SYMBOL)!=symbol) continue;
      if((ulong)PositionGetInteger(POSITION_MAGIC)!=MagicNumber || PositionGetInteger(POSITION_TYPE)!=side) return true;
      const string comment=PositionGetString(POSITION_COMMENT);
      if(StringFind(comment,"SS+")!=0 || !CopyPositionComment(comment) ||
         StringSubstr(comment,copy_comment_name_offset)!=name) return true;
   }
   return false;
}

string CopySkipReason(CopyOrder &order,const string symbol,bool &basket_tp)
{
   const string blocked=TradingBlockReason();
   if(blocked!="") return blocked;
   if(symbol=="") return "No unambiguous broker symbol matches "+order.symbol;
   if(!SymbolSelect(symbol,true) || !CopySideAllowed(symbol,order.side)) return "Broker symbol does not accept this side";

   const bool netting=AccountInfoInteger(ACCOUNT_MARGIN_MODE)!=ACCOUNT_MARGIN_MODE_RETAIL_HEDGING;
   if(order.estimated || netting)
   {
      if(netting && PositionSelect(symbol)) return "A position already exists on "+symbol;
      if(!netting && !calculate_tp && EstimateHasConflictingPosition(order,symbol))
         return "An existing position on "+symbol+" does not match this signal and side.";
      for(int i=0;i<OrdersTotal();i++)
         if(OrderGetTicket(i)>0 && OrderGetString(ORDER_SYMBOL)==symbol) return "An order already exists on "+symbol;
   }

   MqlTick tick;
   if(!TerminalInfoInteger(TERMINAL_CONNECTED) || !SymbolInfoTick(symbol,tick) || tick.bid<=0 || tick.ask<tick.bid ||
      MathAbs((double)(TimeTradeServer()-tick.time))>5) return "No fresh broker quote for "+symbol;
   if(!SourceVolumeValid(order.lots,SymbolInfoDouble(symbol,SYMBOL_VOLUME_MIN),
      SymbolInfoDouble(symbol,SYMBOL_VOLUME_MAX),SymbolInfoDouble(symbol,SYMBOL_VOLUME_STEP)))
      return "Source lot size is invalid for "+symbol;
   const double point=SymbolInfoDouble(symbol,SYMBOL_POINT);
   const double step=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_SIZE);
   const double entry=order.side>0 ? tick.ask : tick.bid;
   if(point<=0 || step<=0) return "Broker price step is unavailable for "+symbol;
   if(order.estimated)
   {
      order.sl=EstimatedStopPrice(order.side,entry,EstimateStopLossPoints,point,step);
      if(EstimateStopLossPoints>0 && order.sl<=0) return "Could not price the configured stop loss for the estimated order.";
   }
   if(take_profit_points==0) order.tp=0;
   else if(calculate_tp)
   {
      const string error=CalculateCopyTakeProfit(order,symbol,tick,step,order.tp,basket_tp);
      if(error!="") return error;
   }
   if(!basket_tp && take_profit_points>0)
   {
      order.tp=StopPriceFromPoints(entry,order.side*take_profit_points*point,step);
      if(order.tp<=0 || (order.side>0 ? order.tp<=entry : order.tp>=entry))
         return "TakeProfit (Points) must put TP beyond the entry on "+symbol;
   }
   if(!SourceStopsValid(order.side,tick.bid,tick.ask,order.sl,order.tp,
      SymbolInfoInteger(symbol,SYMBOL_TRADE_STOPS_LEVEL)*point))
      return "SL/TP is invalid at the current price or too close for the broker";
   if((order.sl>0 && MathAbs(order.sl/step-MathRound(order.sl/step))>0.000001) ||
      (order.tp>0 && MathAbs(order.tp/step-MathRound(order.tp/step))>0.000001)) return "SL/TP is off the broker price tick";
   if(!trade.SetTypeFillingBySymbol(symbol)) return "Broker filling policy is unavailable for "+symbol;
   return "";
}

bool CopyDefiniteRejection(const uint code)
{
   switch(code)
   {
      case TRADE_RETCODE_REQUOTE: case TRADE_RETCODE_REJECT: case TRADE_RETCODE_CANCEL:
      case TRADE_RETCODE_INVALID: case TRADE_RETCODE_INVALID_VOLUME: case TRADE_RETCODE_INVALID_PRICE:
      case TRADE_RETCODE_INVALID_STOPS: case TRADE_RETCODE_TRADE_DISABLED: case TRADE_RETCODE_MARKET_CLOSED:
      case TRADE_RETCODE_NO_MONEY: case TRADE_RETCODE_PRICE_CHANGED: case TRADE_RETCODE_PRICE_OFF:
      case TRADE_RETCODE_INVALID_FILL: case TRADE_RETCODE_LIMIT_VOLUME: case TRADE_RETCODE_LIMIT_ORDERS:
         return true;
   }
   return false;
}

void SubmitCopy(const CopyOrder &order,const string symbol,CopyReceipt &receipt)
{
   const int digits=(int)SymbolInfoInteger(symbol,SYMBOL_DIGITS);
   const double sl=NormalizeDouble(order.sl,digits),tp=NormalizeDouble(order.tp,digits);
   const string comment=CopyOrderComment(order);
   ResetLastError();
   if(order.side>0) trade.Buy(order.lots,symbol,0,sl,tp,comment);
   else trade.Sell(order.lots,symbol,0,sl,tp,comment);
   const int error=GetLastError();
   const uint code=trade.ResultRetcode();
   receipt.order=trade.ResultOrder();
   receipt.ticket=trade.ResultDeal();
   receipt.reason=trade.ResultRetcodeDescription();
   if(receipt.ticket>0 && (code==TRADE_RETCODE_DONE || code==TRADE_RETCODE_DONE_PARTIAL))
   {
      receipt.filled=trade.ResultVolume();
      if(!MathIsValidNumber(receipt.filled) || receipt.filled<0) receipt.filled=0;
      if(code==TRADE_RETCODE_DONE_PARTIAL && CopyVolumeComplete(receipt.filled,order.lots)) receipt.filled=0;
      receipt.remaining=MathMax(0,order.lots-receipt.filled);
      if(code==TRADE_RETCODE_DONE && CopyVolumeComplete(receipt.filled,order.lots))
      { receipt.status="filled"; receipt.remaining=0; }
      else
      {
         receipt.status=receipt.filled>0 && receipt.remaining>0 ? "partial" : "pending";
         receipt.reason="Waiting for final broker fill details.";
      }
   }
   else if(code==TRADE_RETCODE_PLACED || code==TRADE_RETCODE_DONE || code==TRADE_RETCODE_DONE_PARTIAL)
   {
      receipt.status="pending";
      receipt.ticket=receipt.order;
      receipt.reason="Broker accepted the order. Waiting for a deal.";
   }
   else if(CopyDefiniteRejection(code)) receipt.status="rejected";
   else
   {
      receipt.status="review";
      receipt.reason="Unconfirmed broker result. "+trade.ResultRetcodeDescription()+". Check order history.";
   }
   receipt.reason+=" | broker retcode "+(string)code;
   if(error!=0) receipt.reason+=" | MT5 error "+(string)error;
}

void ReconcileCopy(const CopyOrder &order,CopyReceipt &receipt)
{
   if(!TerminalInfoInteger(TERMINAL_CONNECTED)) return;
   const datetime end=TimeTradeServer();
   const long age_seconds=(long)MathMax(0,(NowMs()-order.at)/1000);
   const datetime start=end-(datetime)MathMin(691200,age_seconds+86400);
   if(end<=0 || !HistorySelect(start,end+60)) return;
   const ulong magic=(ulong)StringToInteger(receipt.magic);
   ulong deal=0;
   double filled=0;
   for(int i=HistoryDealsTotal()-1;i>=0;i--)
   {
      const ulong ticket=HistoryDealGetTicket(i);
      const ulong broker_order=(ulong)HistoryDealGetInteger(ticket,DEAL_ORDER);
      const long entry=HistoryDealGetInteger(ticket,DEAL_ENTRY), type=HistoryDealGetInteger(ticket,DEAL_TYPE);
      if(ticket>0 && (entry==DEAL_ENTRY_IN || entry==DEAL_ENTRY_INOUT) &&
         type==(order.side>0 ? DEAL_TYPE_BUY : DEAL_TYPE_SELL) &&
         (ulong)HistoryDealGetInteger(ticket,DEAL_MAGIC)==magic &&
         (receipt.order>0 ? broker_order==receipt.order : MatchesCopyComment(HistoryDealGetString(ticket,DEAL_COMMENT),order.id)))
      {
         if(deal==0) deal=ticket;
         if(receipt.order==0) receipt.order=broker_order;
         filled+=HistoryDealGetDouble(ticket,DEAL_VOLUME);
      }
   }
   receipt.filled=MathMax(receipt.filled,filled);
   receipt.remaining=MathMax(0,order.lots-receipt.filled);
   if(deal>0) receipt.ticket=deal;
   if(CopyVolumeComplete(receipt.filled,order.lots))
   {
      receipt.status="filled"; receipt.remaining=0; receipt.reason="Full volume confirmed in broker history.";
      return;
   }
   for(int i=OrdersTotal()-1;i>=0;i--)
   {
      const ulong ticket=OrderGetTicket(i);
      if(ticket>0 && (ulong)OrderGetInteger(ORDER_MAGIC)==magic &&
         (receipt.order>0 ? ticket==receipt.order : MatchesCopyComment(OrderGetString(ORDER_COMMENT),order.id)))
      {
         receipt.status=receipt.filled>0 ? "partial" : "pending";
         receipt.order=ticket;
         if(receipt.filled<=0) receipt.ticket=ticket;
         receipt.reason="Broker order is still active.";
         return;
      }
   }
   for(int i=HistoryOrdersTotal()-1;i>=0;i--)
   {
      const ulong ticket=HistoryOrderGetTicket(i);
      if(ticket==0 || (ulong)HistoryOrderGetInteger(ticket,ORDER_MAGIC)!=magic ||
         (receipt.order>0 ? ticket!=receipt.order : !MatchesCopyComment(HistoryOrderGetString(ticket,ORDER_COMMENT),order.id))) continue;
      const long state=HistoryOrderGetInteger(ticket,ORDER_STATE);
      if(state==ORDER_STATE_REJECTED || state==ORDER_STATE_CANCELED || state==ORDER_STATE_EXPIRED)
      {
         receipt.status=receipt.filled>0 ? "partial_closed" : "rejected";
         if(receipt.filled<=0) receipt.ticket=ticket;
         receipt.reason="The broker rejected, cancelled or expired the unfilled volume.";
         return;
      }
   }
   if(receipt.filled>0)
   {
      receipt.status="partial";
      receipt.reason="A partial fill is confirmed. The remainder is unconfirmed.";
      return;
   }
   receipt.status="review";
   receipt.reason="No matching broker order or deal found. Review the terminal.";
}

string CopyReceiptDirectory(const string account,const string server)
{
   uchar data[],key[],digest[];
   StringToCharArray(server,data,0,WHOLE_ARRAY,CP_UTF8);
   ResetLastError();
   if(CryptEncode(CRYPT_HASH_SHA256,data,key,digest)!=32)
   {
      LogBridgeIssue("Receipt storage","Could not derive the account receipt directory.",GetLastError());
      return "";
   }
   string directory="SignalStartBridge\\receipts-v2\\"+account+"-";
   for(int i=0;i<ArraySize(digest);i++) directory+=StringFormat("%02x",digest[i]);
   return directory;
}

bool RecordEstimatedCloseGroup(const string directory,const CopyOrder &order)
{
   if(!order.estimated || order.close_group=="") return true;
   const int file=FileOpen(directory+"\\estimate-"+order.close_group+".tsv",
      FILE_READ|FILE_WRITE|FILE_TXT|FILE_ANSI|FILE_COMMON,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   ResetLastError();
   const bool saved=FileSeek(file,0,SEEK_END) && FileWriteString(file,order.id+"\t"+(string)order.at+"\r\n")>0;
   FileFlush(file);
   const int error=GetLastError();
   FileClose(file);
   return saved && error==0;
}

bool ProcessCopyOrder(const CopyOrder &order,CopyReceipt &receipt,const bool allow_submit,const int threshold,
                      const string account,const string server,const string directory)
{
   const string legacy="SignalStartBridge\\receipts\\"+order.id+".tsv";
   const string path=directory+"\\"+order.id+".tsv";
   const bool fresh=allow_submit && order.active_until>NowMs();
   if(!fresh && !FileIsExist(path,FILE_COMMON) && !FileIsExist(legacy,FILE_COMMON))
   {
      if(order.active_until>0 && order.active_until<=NowMs())
         LogBridgeIssue(CopyOrderContext(order),"Authorization expired before the EA could submit the order.");
      return false;
   }
   ResetLastError();
   const int file=FileOpen(path,FILE_READ|FILE_WRITE|FILE_TXT|FILE_ANSI|FILE_COMMON|FILE_SHARE_READ,0,CP_UTF8);
   if(file==INVALID_HANDLE) { LogBridgeIssue(CopyOrderContext(order),"Could not open the order receipt.",GetLastError()); return false; }
   bool recorded=ReadReceipt(file,receipt);
   if(!recorded && FileSize(file)==0 && FileIsExist(legacy,FILE_COMMON))
   {
      ResetLastError();
      const int old=FileOpen(legacy,FILE_READ|FILE_TXT|FILE_ANSI|FILE_COMMON|FILE_SHARE_READ,0,CP_UTF8);
      if(old==INVALID_HANDLE) { LogBridgeIssue(CopyOrderContext(order),"Could not open the legacy receipt.",GetLastError()); FileClose(file); return false; }
      CopyReceipt previous;
      const bool valid=ReadReceipt(old,previous);
      const bool empty=FileSize(old)==0;
      FileClose(old);
      if(!valid && !empty) { LogBridgeIssue(CopyOrderContext(order),"The legacy receipt is invalid."); FileClose(file); return false; }
      if(valid && previous.account==account && previous.server==server)
      {
         receipt=previous;
         if(!SaveReceipt(file,receipt)) { LogBridgeIssue(CopyOrderContext(order),"Could not migrate the legacy receipt.",GetLastError()); FileClose(file); return false; }
         recorded=true;
      }
   }
   if(recorded)
   {
      if(receipt.account!=account || receipt.server!=server)
      {
         LogBridgeIssue(CopyOrderContext(order),"The receipt belongs to a different receiving account.");
         FileClose(file);
         return false;
      }
      // A changed MagicNumber retains deduplication and uses the original magic for reconciliation.
      if(receipt.status=="submitting" || receipt.status=="pending" || receipt.status=="review" ||
         receipt.status=="partial" || (receipt.status=="filled" && receipt.filled==0))
      {
         CopyReceipt before=receipt;
         ReconcileCopy(order,receipt);
         if((before.status!=receipt.status || before.ticket!=receipt.ticket || before.order!=receipt.order ||
             before.reason!=receipt.reason || before.filled!=receipt.filled || before.remaining!=receipt.remaining))
         {
            if(SaveReceipt(file,receipt)) Print("SignalStart ",CopyOrderContext(order)," | ",receipt.status," | ",receipt.reason);
            else
            {
               LogBridgeIssue(CopyOrderContext(order),"Could not persist the reconciled broker result.",GetLastError());
               receipt=before;
            }
         }
      }
      FileClose(file);
      return true;
   }
   if(!fresh || FileSize(file)>0)
   {
      if(FileSize(file)>0) LogBridgeIssue(CopyOrderContext(order),"The order receipt is invalid. Check broker history before trading this entry.");
      FileClose(file);
      return false;
   }
   receipt.account=account; receipt.server=server; receipt.magic=(string)MagicNumber;
   receipt.ticket=0; receipt.order=0; receipt.filled=0; receipt.remaining=order.lots;
   CopyOrder prepared=order;
   string symbol="";
   bool basket_tp=false;
   if(!TradeIndexAllows(order.trade_index,threshold))
      receipt.reason=order.trade_index>0 ? order.symbol+" trade "+(string)order.trade_index+" is below Trade Index "+(string)threshold+"."
                                         : "Source symbol trade index is unavailable.";
   else
   {
      symbol=order.estimated ? order.symbol : BrokerSymbolName(order.symbol);
      const string mapped=order.estimated ? "" : MappedSymbol(order.symbol);
      receipt.reason=symbol=="" && mapped!="" ? "Mapped symbol "+mapped+" is unavailable for this trade."
                                               : CopySkipReason(prepared,symbol,basket_tp);
   }
   if(receipt.reason!="") receipt.status="skipped";
   else
   {
      receipt.status="submitting"; receipt.reason="Submission recorded. Waiting for broker result.";
      if(!SaveReceipt(file,receipt))
      {
         LogBridgeIssue(CopyOrderContext(order),"Could not record the order attempt.",GetLastError());
         FileClose(file);
         SetPanelOrder(order.at,order.symbol,"review","Could not record the order attempt. Check Experts and folder access.");
         return false;
      }
      if(NowMs()>=order.active_until)
      { receipt.status="skipped"; receipt.reason="Source trade expired before submission."; }
      else if(!RecordEstimatedCloseGroup(directory,order))
      { receipt.status="skipped"; receipt.reason="Could not save the estimated trade's source link."; }
      else
      {
         SubmitCopy(prepared,symbol,receipt);
         if(order.estimated)
            receipt.reason+=" | Estimated "+(order.side>0 ? "Buy" : "Sell");
         if(basket_tp || (take_profit_points>0 && prepared.tp>0))
            receipt.reason+=(basket_tp ? " | Midpoint TP " : " | Fixed TP ")+
               DoubleToString(prepared.tp,(int)SymbolInfoInteger(symbol,SYMBOL_DIGITS));
      }
   }
   const bool saved=SaveReceipt(file,receipt);
   if(!saved) LogBridgeIssue(CopyOrderContext(order),"Could not save the order receipt.",GetLastError());
   FileClose(file);
   if(!saved) SetPanelOrder(order.at,order.symbol,"review","Could not save order receipt. Check Experts and broker history.");
   Print("SignalStart ",CopyOrderContext(order)," | ",saved ? receipt.status : "Review receipt write",
      symbol!="" && symbol!=order.symbol ? " | broker symbol "+symbol : ""," | ",receipt.reason);
   return saved;
}
