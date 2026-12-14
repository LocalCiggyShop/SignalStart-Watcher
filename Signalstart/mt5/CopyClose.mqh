struct CopyCloseRequest
{
   string id;
   long at,active_until;
   bool group;
};

string last_close_revision="";
long close_delivery_until=0;

bool ReadCopyCloses(CopyCloseRequest &requests[],string &revision,const bool new_only)
{
   const string path=WriterSnapshot("closes");
   if(path=="" || !FileIsExist(path)) return true;
   ResetLastError();
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   string fields[];
   const string header=FileReadString(file);
   const string identity="SSC1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   if(FileSize(file)>20000 || StringSplit(header,'\t',fields)!=5 || StringFind(header,identity)!=0 ||
      StringLen(fields[3])!=36 || !CopyNumberField(fields[4]))
   { FileClose(file); return false; }
   revision=path+fields[3];
   if(new_only && revision==last_close_revision) { FileClose(file); return true; }
   const string end="END\t"+fields[3];
   const long expected=StringToInteger(fields[4]),now=NowMs();
   if(expected<0 || expected>100) { FileClose(file); return false; }
   ArrayResize(requests,(int)expected);
   for(int i=0;i<expected;i++)
   {
      if(StringSplit(FileReadString(file),'\t',fields)!=4 || (fields[0]!="X" && fields[0]!="G") ||
         !CopyIdValid(fields[1]) || !CopyNumberField(fields[2]) || !CopyNumberField(fields[3]))
      { FileClose(file); return false; }
      const long at=StringToInteger(fields[2]),active_until=StringToInteger(fields[3]);
      if(at<=0 || at>now+5000 || active_until<=at || active_until-at>(long)active_check_seconds*1000+15000)
      { FileClose(file); return false; }
      requests[i].group=fields[0]=="G";
      requests[i].id=fields[1]; requests[i].at=at; requests[i].active_until=active_until;
   }
   const bool complete=FileReadString(file)==end && FileIsEnding(file);
   FileClose(file);
   return complete;
}

bool ReadCopyCloseReceipt(const string directory,const string id,CopyReceipt &receipt)
{
   string path=directory+"\\"+id+".tsv";
   if(!FileIsExist(path,FILE_COMMON)) path="SignalStartBridge\\receipts\\"+id+".tsv";
   if(!FileIsExist(path,FILE_COMMON)) return false;
   ResetLastError();
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_COMMON|FILE_SHARE_READ,0,CP_UTF8);
   if(file==INVALID_HANDLE) { LogBridgeIssue("Close "+id,"Could not read the entry receipt.",GetLastError()); return false; }
   const bool valid=ReadReceipt(file,receipt);
   FileClose(file);
   if(!valid || receipt.account!=(string)AccountInfoInteger(ACCOUNT_LOGIN) ||
      receipt.server!=ReceiptText(AccountInfoString(ACCOUNT_SERVER)))
   {
      LogBridgeIssue("Close "+id,"The entry receipt is invalid or belongs to another receiving account.");
      return false;
   }
   return receipt.ticket>0 && receipt.order>0;
}

ulong FindCopiedPosition(const CopyReceipt &receipt,ulong &identifier)
{
   if(!HistoryDealSelect(receipt.ticket) || (ulong)HistoryDealGetInteger(receipt.ticket,DEAL_ORDER)!=receipt.order ||
      HistoryDealGetInteger(receipt.ticket,DEAL_ENTRY)!=DEAL_ENTRY_IN ||
      (ulong)HistoryDealGetInteger(receipt.ticket,DEAL_MAGIC)!=(ulong)StringToInteger(receipt.magic)) return 0;
   identifier=(ulong)HistoryDealGetInteger(receipt.ticket,DEAL_POSITION_ID);
   if(identifier==0) return 0;
   const string symbol=HistoryDealGetString(receipt.ticket,DEAL_SYMBOL);
   const long type=HistoryDealGetInteger(receipt.ticket,DEAL_TYPE);
   if(type!=DEAL_TYPE_BUY && type!=DEAL_TYPE_SELL) return 0;
   const long side=type==DEAL_TYPE_BUY ? POSITION_TYPE_BUY : POSITION_TYPE_SELL;
   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      const ulong ticket=PositionGetTicket(i);
      if(ticket>0 && (ulong)PositionGetInteger(POSITION_IDENTIFIER)==identifier &&
         PositionGetString(POSITION_SYMBOL)==symbol && PositionGetInteger(POSITION_TYPE)==side) return ticket;
   }
   return 0;
}

bool CopyPositionIsExclusive(const ulong identifier,const ulong opening_order)
{
   if(!HistorySelectByPosition(identifier)) return false;
   bool matched=false;
   for(int i=0;i<HistoryDealsTotal();i++)
   {
      const ulong deal=HistoryDealGetTicket(i);
      const long entry=HistoryDealGetInteger(deal,DEAL_ENTRY);
      if(entry==DEAL_ENTRY_INOUT) return false;
      if(entry!=DEAL_ENTRY_IN) continue;
      const long type=HistoryDealGetInteger(deal,DEAL_TYPE);
      if(type!=DEAL_TYPE_BUY && type!=DEAL_TYPE_SELL) continue;
      if((ulong)HistoryDealGetInteger(deal,DEAL_ORDER)!=opening_order) return false;
      matched=true;
   }
   for(int i=OrdersTotal()-1;i>=0;i--)
   {
      const ulong order=OrderGetTicket(i);
      if(order>0 && (order==opening_order || (ulong)OrderGetInteger(ORDER_POSITION_ID)==identifier)) return false;
   }
   return matched;
}

bool SaveCopyCloseAttempt(const int file,const string status,const double volume)
{
   ResetLastError();
   const bool written=FileSeek(file,0,SEEK_END) &&
      FileWriteString(file,"\r\n"+status+"\t"+DoubleToString(volume,8)+"\r\n")>0;
   FileFlush(file);
   return written && GetLastError()==0;
}

bool CanRetryCopyClose(const int file,const double volume)
{
   if(FileSize(file)==0) return true;
   string fields[],status="";
   double previous_volume=0;
   while(!FileIsEnding(file))
   {
      const string line=FileReadString(file);
      if(line=="") continue;
      if(StringSplit(line,'\t',fields)!=2 || !CopyNumberField(fields[1],true)) return false;
      status=fields[0]; previous_volume=StringToDouble(fields[1]);
   }
   return status=="retry" || (status=="partial" && volume<previous_volume-1e-8);
}

void CloseCopiedPosition(const string directory,const string id,const long active_until)
{
   if(active_until<=NowMs()) return;
   CopyReceipt receipt;
   if(!ReadCopyCloseReceipt(directory,id,receipt)) return;
   ulong identifier=0;
   const ulong ticket=FindCopiedPosition(receipt,identifier);
   if(ticket==0) return;
   const string symbol=PositionGetString(POSITION_SYMBOL);
   if(!CopyPositionIsExclusive(identifier,receipt.order))
   {
      const string details="Could not confirm that the entire position belongs to this source trade.";
      LogBridgeIssue("Close "+id+" | "+symbol,details);
      SetPanelOrder(NowMs(),symbol,"review",details);
      return;
   }
   ResetLastError();
   if(!trade.SetTypeFillingBySymbol(symbol))
   {
      LogBridgeIssue("Close "+id+" | "+symbol,"Broker filling policy is unavailable.",GetLastError());
      return;
   }
   if(!PositionSelectByTicket(ticket) ||
      (ulong)PositionGetInteger(POSITION_IDENTIFIER)!=identifier) return;
   const double volume=PositionGetDouble(POSITION_VOLUME);
   if(volume<=0) return;
   // Persist the attempt before sending. An uncertain result must not send another close.
   ResetLastError();
   const int file=FileOpen(directory+"\\exit-"+(string)identifier+".tsv",
      FILE_READ|FILE_WRITE|FILE_TXT|FILE_ANSI|FILE_COMMON,0,CP_UTF8);
   const string context="Close "+id+" | "+symbol+" | position "+(string)ticket;
   if(file==INVALID_HANDLE) { LogBridgeIssue(context,"Could not open the close receipt.",GetLastError()); return; }
   if(!CanRetryCopyClose(file,volume))
   {
      LogBridgeIssue(context,"The close receipt does not authorize another attempt. Check the position and broker history.");
      FileClose(file);
      return;
   }
   if(active_until<=NowMs()) { FileClose(file); return; }
   if(!SaveCopyCloseAttempt(file,"pending",volume))
   {
      LogBridgeIssue(context,"Could not persist the close attempt.",GetLastError());
      FileClose(file);
      return;
   }
   ResetLastError();
   trade.PositionClose(ticket);
   const int error=GetLastError();
   const uint code=trade.ResultRetcode();
   const string update=code==TRADE_RETCODE_DONE_PARTIAL ? "partial" : CopyDefiniteRejection(code) ? "retry" : "";
   if(update!="" && !SaveCopyCloseAttempt(file,update,volume))
      LogBridgeIssue(context,"Could not save the close result.",GetLastError());
   const string details="Source trade closed. MT5 position "+(string)ticket+" | "+trade.ResultRetcodeDescription()+
      " | broker retcode "+(string)code+(error!=0 ? " | MT5 error "+(string)error : "");
   SetPanelOrder(NowMs(),symbol,code==TRADE_RETCODE_DONE ? "closed" : "review",details);
   Print("SignalStart ",id," | ",details);
   FileClose(file);
}

void CloseEstimatedGroup(const string directory,const CopyCloseRequest &request)
{
   const string path=directory+"\\estimate-"+request.id+".tsv";
   if(!FileIsExist(path,FILE_COMMON)) return;
   ResetLastError();
   const int file=FileOpen(path,
      FILE_READ|FILE_TXT|FILE_ANSI|FILE_COMMON|FILE_SHARE_READ,0,CP_UTF8);
   if(file==INVALID_HANDLE) { LogBridgeIssue("Estimated close "+request.id,"Could not read the source close link.",GetLastError()); return; }
   string fields[];
   while(!FileIsEnding(file) && request.active_until>NowMs())
   {
      if(StringSplit(FileReadString(file),'\t',fields)==2 && CopyIdValid(fields[0]) &&
         CopyNumberField(fields[1]) && StringToInteger(fields[1])<request.at)
         CloseCopiedPosition(directory,fields[0],request.active_until);
   }
   FileClose(file);
}

void ProcessTradeCloses(const bool new_only)
{
   CopyCloseRequest requests[];
   string revision;
   if(!ReadCopyCloses(requests,revision,new_only))
   {
      LogBridgeIssue("Close feed","Could not read or validate the source close requests.",GetLastError());
      return;
   }
   if(!new_only) close_delivery_until=0;
   for(int i=0;i<ArraySize(requests);i++)
      if(requests[i].active_until>close_delivery_until) close_delivery_until=requests[i].active_until;
   if(ArraySize(requests)==0 || close_delivery_until<=NowMs()) return;
   const string blocked=TradingBlockReason();
   if(blocked!="") { LogBridgeIssue("Close requests",blocked); return; }
   ResetLastError();
   const int lock=FileOpen("SignalStartBridge\\copy-execution.lock",FILE_READ|FILE_WRITE|FILE_BIN|FILE_COMMON);
   if(lock==INVALID_HANDLE) { LogBridgeIssue("Close requests","Could not acquire the copy execution lock.",GetLastError()); return; }
   const string directory=CopyReceiptDirectory((string)AccountInfoInteger(ACCOUNT_LOGIN),ReceiptText(AccountInfoString(ACCOUNT_SERVER)));
   if(directory!="") last_close_revision=revision;
   for(int i=0;directory!="" && i<ArraySize(requests);i++)
   {
      if(requests[i].active_until<=NowMs()) continue;
      if(!requests[i].group)
      {
         for(int j=0;j<ArraySize(queued_orders);j++)
            if(queued_orders[j].id==requests[i].id) queued_orders[j].active_until=0;
         CloseCopiedPosition(directory,requests[i].id,requests[i].active_until);
      }
      else
      {
         for(int j=0;j<ArraySize(estimates);j++)
            for(int k=0;k<ArraySize(estimates[j].entries);k++)
            {
               const CopyOrder entry=estimates[j].entries[k].order;
               if(entry.close_group!=requests[i].id || entry.at>=requests[i].at ||
                  EstimateOpeningTime(estimates[j])!=entry.at) continue;
               ResetEstimate(estimates[j]);
               break;
            }
         CloseEstimatedGroup(directory,requests[i]);
      }
   }
   FileClose(lock);
}
