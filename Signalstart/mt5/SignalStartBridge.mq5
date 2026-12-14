#property strict
#property version "1.04"
#property description "Local SignalStart panel, mirrored alerts and individual trade copying."
#include <Trade/Trade.mqh>
#include "AutoTradeRules.mqh"

input group "Panel and alerts"
input bool   TerminalAlerts=true;
input bool   PhonePush=false;
input int    MaxDataAgeSeconds=30;
input int    PanelX=10;
input int    PanelY=30;
input group "Trade copying"
input bool   AllowLiveAccount=false;
input int    SlippagePoints=10;
input ulong  MagicNumber=94731079;
input group "Estimated orders"
input bool   CopyEstimatesOnStartup=true;
input int    EstimateStopLossPoints=0;
input int    EstimateUpdateSeconds=30;
input int    EstimateFollowUpSeconds=270;
input bool   InferMultiplePositionsDirection=false;

struct BridgeSignal
{
   string id,name,display,source,error;
   double pl;
   int open_trades;
   long sample_at;

};
struct BridgeAlert { string id,signal_id,title,message; long at; };

CTrade trade;
BridgeSignal current;
const string prefix="SSB_PANEL_";
string seen[], push_messages[];
long push_created[];
int push_failures[];
bool selected=false, snapshot_available=false;
bool receiver_ready=false,trade_settings_ready=false,timer_ready=false;
bool estimate_settings_published=false;
bool estimate_auto_trade=false;
long received_at=0;
string panel_snapshot_key="", processed_snapshot_key="";
string estimate_alert_snapshot_key="";
long initialized_at=0;
long last_order_at=0;
string last_order_status="", last_order_symbol="", last_order_details="";
string last_alert="", phone_status="";
bool phone_issue=false;

#define PANEL_ROWS_MAX 10
enum PanelLabelId
{
   PANEL_TITLE, PANEL_CONNECTION, PANEL_SIGNAL_LABEL, PANEL_SYMBOL_LABEL, PANEL_BROKER_LABEL, PANEL_ROW_INDEX_LABEL, PANEL_ROW_TP_LABEL, PANEL_PL_LABEL, PANEL_COUNT_LABEL, PANEL_PREDICTION_LABEL, PANEL_COPY_LABEL,
   PANEL_EMPTY, PANEL_PAGE, PANEL_ORDER_LABEL, PANEL_ORDER, PANEL_INTERVAL, PANEL_UPDATE,
   PANEL_ESTIMATE_LABEL, PANEL_ESTIMATE, PANEL_TRADE_INDEX, PANEL_SYMBOL_MAP, PANEL_TP_POINTS, PANEL_FIXED_LOTS,
   PANEL_SETTINGS_STATUS, PANEL_FIRST_ROW
};

#define PANEL_TRADE_COLUMNS 7

struct PanelLabelState
{
   bool created;
   int x,y,width;
   string text,tooltip;
   color ink;
};

PanelLabelState panel_labels[PANEL_FIRST_ROW+PANEL_ROWS_MAX*PANEL_TRADE_COLUMNS];
bool panel_changed=false;
int panel_width=0,panel_height=0,panel_controls_y=0;
int panel_page=0,panel_page_count=1;
bool panel_has_paging=false;
const string signal_index_edit="signal_index_",signal_tp_edit="signal_tp_";
string visible_index_edits[PANEL_ROWS_MAX];
double panel_scale=1.0;
string panel_settings_status="",panel_settings_details="";
int active_check_seconds=60;
int bridge_timer_seconds=0;
long next_receiver_check=0,next_estimate_check=0,next_schedule_check=0;
string schedule_path="",schedule_revision="";
bool schedule_available=false;
int source_poll_seconds=0;
long source_poll_due=0;
ulong last_push=0;

long NowMs() { return (long)TimeGMT()*1000; }
struct BridgeLogEntry { string message; ulong at; };
BridgeLogEntry recent_bridge_issues[256];
int next_bridge_issue=0;

void LogBridgeIssue(const string context,const string reason,const int error=0)
{
   const string message=context+" | "+reason+(error!=0 ? " | MT5 error "+(string)error : "");
   const ulong now=GetTickCount64();
   for(int i=0;i<ArraySize(recent_bridge_issues);i++)
   {
      if(recent_bridge_issues[i].message!=message) continue;
      if(now-recent_bridge_issues[i].at<60000) return;
      recent_bridge_issues[i].at=now;
      Print("SignalStart issue | ",message);
      return;
   }
   recent_bridge_issues[next_bridge_issue].message=message;
   recent_bridge_issues[next_bridge_issue].at=now;
   next_bridge_issue=(next_bridge_issue+1)%ArraySize(recent_bridge_issues);
   Print("SignalStart issue | ",message);
}

bool Fresh(const long at)
{
   const int expected=source_poll_seconds>0 ? source_poll_seconds+SOURCE_REFRESH_GRACE_SECONDS : active_check_seconds*3;
   const long age=NowMs()-at;
   return at>0 && age>=-5000 && age<=(long)MathMax(MaxDataAgeSeconds,expected)*1000;
}

string TradeInputsBlock()
{
   if(MagicNumber==0) return "Set MagicNumber to a nonzero value in the EA inputs.";
   if(MaxDataAgeSeconds<5 || SlippagePoints<0) return "Set MaxDataAgeSeconds to at least 5 and SlippagePoints to 0 or more.";
   return "";
}

string TradingBlockReason()
{
   if(!receiver_ready) return "Check the MT5 trade folder and receiver.tsv.";
   if(!trade_settings_ready) return "Could not load the saved panel trade settings.";
   if(!timer_ready) return "Automatic checks are paused. Click Refresh to retry.";
   const string input_issue=TradeInputsBlock();
   if(input_issue!="") return input_issue;
   if(!TerminalInfoInteger(TERMINAL_CONNECTED)) return "MT5 is disconnected from the broker.";
   if(!AllowLiveAccount && AccountInfoInteger(ACCOUNT_TRADE_MODE)!=ACCOUNT_TRADE_MODE_DEMO)
      return "The EA is configured to copy on demo accounts.";
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED))
      return "Allow Algo Trading in MT5 and in the EA’s Common settings.";
   if(!AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) || !AccountInfoInteger(ACCOUNT_TRADE_EXPERT))
      return "This account restricts trading by Expert Advisors.";
   return "";
}

void SetPanelOrder(const long at,const string symbol,const string status,const string details)
{
   if(at<last_order_at) return;
   last_order_at=at;
   last_order_symbol=symbol;
   last_order_status=status;
   last_order_details=details;
}

#include "CopyExecution.mqh"
#include "TradeSettings.mqh"

CopyOrder queued_orders[];

bool Seen(const string id)
{
   for(int i=0;i<ArraySize(seen);i++) if(seen[i]==id) return true;
   int n=ArraySize(seen);
   if(n>=256) { ArrayRemove(seen,0,1); n--; }
   ArrayResize(seen,n+1); seen[n]=id;
   return false;
}

void Notify(const string text)
{
   last_alert=text;
   Print(text);
   if(TerminalAlerts) Alert(text);
   if(!PhonePush) return;
   int n=ArraySize(push_messages);
   if(n>=100) { Print("Phone queue full; MT5 received the alert but push was not queued."); return; }
   ArrayResize(push_messages,n+1); ArrayResize(push_created,n+1); ArrayResize(push_failures,n+1);
   push_messages[n]=StringSubstr(text,0,255); push_created[n]=NowMs(); push_failures[n]=0;
}

void DropPush()
{
   ArrayRemove(push_messages,0,1); ArrayRemove(push_created,0,1); ArrayRemove(push_failures,0,1);
}

void ProcessPush()
{
   if(ArraySize(push_messages)==0 || (last_push>0 && GetTickCount64()-last_push<7000)) return;
   if(NowMs()-push_created[0]>120000) { Print("Phone alert expired in queue: ",push_messages[0]); DropPush(); return; }
   last_push=GetTickCount64();
   ResetLastError();
   if(!TerminalInfoInteger(TERMINAL_NOTIFICATIONS_ENABLED))
   { phone_issue=true; phone_status="Enable phone alerts in MT5 Options > Notifications"; Print(phone_status); DropPush(); return; }
   if(SendNotification(push_messages[0])) { phone_issue=false; phone_status="MT5 accepted phone push"; DropPush(); }
   else
   {
      phone_issue=true; phone_status="Phone push error "+IntegerToString(GetLastError()); Print(phone_status);
      push_failures[0]++;
      if(push_failures[0]>=3) DropPush();
   }
}

bool WriteBridgeFile(const string name,const string data,const bool replace=false)
{
   const string temporary="SignalStartBridge\\signalstart-write-"+(string)ChartID()+"-"+(string)GetMicrosecondCount()+".tmp";
   if(FileIsExist(temporary)) return false;
   ResetLastError();
   const int file=FileOpen(temporary,FILE_WRITE|FILE_TXT|FILE_ANSI,0,CP_UTF8);
   if(file==INVALID_HANDLE)
   {
      LogBridgeIssue(name,"Could not create the temporary bridge file.",GetLastError());
      return false;
   }
   ResetLastError();
   bool written=FileWriteString(file,data)>0;
   FileFlush(file);
   const int write_error=GetLastError();
   written=written && write_error==0;
   FileClose(file);
   if(written && FileMove(temporary,0,"SignalStartBridge\\"+name,replace ? FILE_REWRITE : 0)) return true;
   LogBridgeIssue(name,written ? "Could not replace the bridge file." : "Could not write the bridge file.",
      written ? GetLastError() : write_error);
   FileDelete(temporary);
   return false;
}

string ReceiverIdentity()
{
   return "SSB5\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER));
}

bool MatchesReceiver(const string path)
{
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   const bool matches=FileReadString(file)==ReceiverIdentity();
   FileClose(file);
   return matches;
}

bool EnsureReceiver()
{
   if(AccountInfoInteger(ACCOUNT_LOGIN)<=0 || AccountInfoString(ACCOUNT_SERVER)=="") return false;
   const string receiver="SignalStartBridge\\receiver.tsv";
   if(FileIsExist(receiver)) return MatchesReceiver(receiver);
   return WriteBridgeFile("receiver.tsv",ReceiverIdentity()+"\r\n") || MatchesReceiver(receiver);
}

string BridgeWriter()
{
   string marker,additional;
   const long search=FileFindFirst("SignalStartBridge\\writer-*.claim",marker);
   if(search==INVALID_HANDLE) { LogBridgeIssue("Bridge folder","No writer claim found. Check the extension connection."); return ""; }
   const bool multiple=FileFindNext(search,additional);
   FileFindClose(search);
   if(multiple || StringLen(marker)!=49) { LogBridgeIssue("Bridge folder","Multiple or invalid writer claims."); return ""; }
   const string writer=StringSubstr(marker,7,36);
   for(int i=0;i<36;i++)
   {
      const bool hyphen=i==8 || i==13 || i==18 || i==23;
      if(StringFind(hyphen ? "-" : "0123456789abcdef",StringSubstr(writer,i,1))<0)
      { LogBridgeIssue("Bridge folder","Invalid writer claim name."); return ""; }
   }
   ResetLastError();
   const int claim=FileOpen("SignalStartBridge\\"+marker,FILE_READ|FILE_BIN|FILE_SHARE_READ|FILE_SHARE_WRITE);
   if(claim==INVALID_HANDLE) { LogBridgeIssue(marker,"Could not open the writer claim.",GetLastError()); return ""; }
   const bool empty=FileSize(claim)==0;
   FileClose(claim);
   if(!empty) LogBridgeIssue(marker,"The writer claim should be empty.");
   return empty ? writer : "";
}

string WriterSnapshot(const string kind="snapshot")
{
   const string writer=BridgeWriter();
   return writer=="" ? "" : "SignalStartBridge\\"+kind+"-"+writer+".tsv";
}

void UpdateSchedulePath()
{
   const string path=WriterSnapshot("schedule");
   if(path==schedule_path) return;
   schedule_path=path;
   schedule_revision="";
   schedule_available=false;
   source_poll_seconds=0;
   source_poll_due=0;
}

bool ReadSourceSchedule()
{
   if(schedule_path=="") return false;
   const int file=FileOpen(schedule_path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   string fields[];
   const string identity="SSP1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   const string header=FileReadString(file);
   if(FileSize(file)>512 || StringFind(header,identity)!=0 || StringSplit(header,'\t',fields)!=6 ||
      StringLen(fields[3])!=36 || !CopyNumberField(fields[4]) || !CopyNumberField(fields[5]) ||
      fields[3]==schedule_revision)
   { FileClose(file); return false; }
   const long minutes=StringToInteger(fields[4]),due=StringToInteger(fields[5]);
   const bool complete=FileReadString(file)=="END\t"+fields[3] && FileIsEnding(file);
   FileClose(file);
   if(!complete || minutes<0 || minutes>60 || due<0 || (due==0)!=(minutes==0) ||
      due>NowMs()+(minutes*60+SOURCE_REFRESH_GRACE_SECONDS)*1000) return false;
   schedule_revision=fields[3];
   schedule_available=true;
   source_poll_seconds=(int)minutes*60;
   source_poll_due=due;
   return true;
}

#include "SignalRows.mqh"
#include "EstimateExecution.mqh"
#include "CopyClose.mqh"

int ParseSnapshot(BridgeSignal &signal,BridgeAlert &alerts[],CopyOrder &orders[],bool &enabled,
   bool &notifications,long &written,int &check_seconds,string &read_key)
{
   const string path=WriterSnapshot();
   if(path=="") return -1;
   ResetLastError();
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return -1;
   string fields[];
   int count=StringSplit(FileReadString(file),'\t',fields);
   if(count!=10 || fields[0]!="SSB5" || fields[1]!="5" || FileSize(file)>196608 ||
      fields[8]!=(string)AccountInfoInteger(ACCOUNT_LOGIN) || fields[9]!=ReceiptText(AccountInfoString(ACCOUNT_SERVER)))
   { FileClose(file); return -1; }
   if(!CopyNumberField(fields[2]) || !CopyNumberField(fields[6]) || !CopyNumberField(fields[7]) ||
      (fields[3]!="0" && fields[3]!="1") || (fields[4]!="0" && fields[4]!="1")) { FileClose(file); return -1; }
   written=StringToInteger(fields[2]); enabled=fields[3]=="1"; notifications=fields[4]=="1";
   const string revision=fields[5];
   if(path+revision==read_key) { FileClose(file); return 0; }
   const int expected=(int)StringToInteger(fields[6]), expected_orders=(int)StringToInteger(fields[7]);
   if(written<=0 || written>NowMs()+5000 || expected<0 || expected>100 || expected_orders<0 || expected_orders>200)
   { FileClose(file); return -1; }
   bool found=false,ended=false,control_found=false;
   int actual=0, actual_orders=0;
   ArrayResize(alerts,expected);
   ArrayResize(orders,expected_orders);
   while(!FileIsEnding(file))
   {
      count=StringSplit(FileReadString(file),'\t',fields);
      if(count==2 && fields[0]=="END") { ended=fields[1]==revision && FileIsEnding(file); break; }
      if(count==2 && fields[0]=="C" && !control_found)
      {
         control_found=true;
         const long minutes=StringToInteger(fields[1]);
         if(minutes<1 || minutes>60) { FileClose(file); return -1; }
         check_seconds=(int)minutes*60;
      }
      else if(count==9 && fields[0]=="S" && !found)
      {
         signal.id=fields[1]; signal.name=fields[2]; signal.pl=StringToDouble(fields[3]);
         signal.display=fields[4]; signal.open_trades=(int)StringToInteger(fields[5]);
         signal.sample_at=StringToInteger(fields[6]); signal.source=fields[7]; signal.error=fields[8]=="-" ? "" : fields[8]; found=true;
      }
      else if(count>=10 && count<=12 && fields[0]=="O" && control_found && actual_orders<expected_orders)
      {
         CopyOrder order;
         order.estimated=false;
         order.id=fields[1]; order.at=StringToInteger(fields[2]); order.signal_id=fields[3]; order.symbol=fields[4];
         order.side=(int)StringToInteger(fields[5]); order.lots=StringToDouble(fields[6]);
         order.sl=StringToDouble(fields[7]); order.tp=StringToDouble(fields[8]); order.active_until=StringToInteger(fields[count-1]);
         order.trade_index=count>=11 ? StringToInteger(fields[count-2]) : 0;
         order.signal_name=count==12 && fields[9]!="-" ? fields[9] : "";
         order.source_pl_at=0;
         order.source_pl=0;
         if(!CopyIdValid(order.id) || order.at<=0 || order.at>written+5000 || order.symbol=="" ||
            (count>=11 && (!CopyNumberField(fields[count-2]) || StringLen(fields[count-2])>16)) ||
            StringLen(order.signal_name)>100 ||
            order.active_until<0 || order.active_until>written+30000 || order.active_until>order.at+3615000 ||
            MathAbs(order.side)!=1 || order.lots<=0 || order.sl<0 || order.tp<0 ||
            !MathIsValidNumber(order.lots) || !MathIsValidNumber(order.sl) || !MathIsValidNumber(order.tp))
         { FileClose(file); return -1; }
         orders[actual_orders++]=order;
      }
      else if(count==6 && fields[0]=="A" && actual<expected)
      {
         alerts[actual].id=fields[1]; alerts[actual].at=StringToInteger(fields[2]);
         alerts[actual].signal_id=fields[3];
         alerts[actual].title=fields[4]; alerts[actual].message=fields[5]; actual++;
      }
      else { FileClose(file); return -1; }
   }
   FileClose(file);
   if(!ended || found!=enabled || actual!=expected || actual_orders!=expected_orders || !control_found ||
      (enabled && !MathIsValidNumber(signal.pl))) return -1;
   read_key=path+revision;
   return 1;
}

int ReadSnapshot(BridgeSignal &signal,BridgeAlert &alerts[],CopyOrder &orders[],bool &enabled,
   bool &notifications,long &written,int &check_seconds,string &read_key)
{
   ResetLastError();
   const int result=ParseSnapshot(signal,alerts,orders,enabled,notifications,written,check_seconds,read_key);
   if(result<0) LogBridgeIssue("Snapshot","Could not read a complete snapshot for this account. Check the shared folder and extension.",GetLastError());
   return result;
}

bool ReadResults(const string path,string &results[],bool &exists)
{
   exists=FileIsExist(path);
   if(!exists) return true;
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   bool valid=FileSize(file)<=256000 && FileReadString(file)==ReceiverIdentity();
   bool ended=false;
   string fields[];
   while(valid && !FileIsEnding(file))
   {
      const string line=FileReadString(file);
      if(line=="END") { ended=FileIsEnding(file); break; }
      const int count=StringSplit(line,'\t',fields), size=ArraySize(results);
      valid=size<500 && (count==4 || count==6) && CopyIdValid(fields[0]) && CopyReceiptStatus(fields[1]) &&
         (fields[2]=="-" || CopyNumberField(fields[2])) && fields[3]!="";
      if(valid && count==6) valid=(fields[4]=="-" || CopyNumberField(fields[4],true)) &&
         (fields[5]=="-" || CopyNumberField(fields[5],true));
      if(valid && (fields[1]=="partial" || fields[1]=="partial_closed"))
         valid=count==6 && StringToDouble(fields[4])>0 && StringToDouble(fields[5])>0;
      if(valid)
         for(int i=0;valid && i<StringLen(fields[3]);i++) valid=StringGetCharacter(fields[3],i)>=32;
      for(int i=0;valid && i<size;i++) valid=StringSubstr(results[i],0,28)!=fields[0];
      if(valid) { ArrayResize(results,size+1,500); results[size]=line; }
   }
   FileClose(file);
   return valid && ended;
}

struct EstimateEntryIndex { int signal,entry; };

void ProcessTradeQueue(const bool estimate_only=false)
{
   const int queued_count=estimate_only ? 0 : ArraySize(queued_orders);
   EstimateEntryIndex estimate_indices[];
   const long now=NowMs();
   for(int i=0;i<ArraySize(estimates);i++)
      for(int j=0;j<ArraySize(estimates[i].entries);j++)
      {
         const EstimatedEntry entry=estimates[i].entries[j];
         if(entry.order.id=="" || (estimate_only && (entry.processed || entry.order.active_until<=now))) continue;
         const int size=ArraySize(estimate_indices);
         if(ArrayResize(estimate_indices,size+1,16)!=size+1) return;
         estimate_indices[size].signal=i;
         estimate_indices[size].entry=j;
      }
   const int total=queued_count+ArraySize(estimate_indices);
   if(total==0) return;
   const string trading_block=TradingBlockReason();
   const string result_path="SignalStartBridge\\results.tsv";
   // Serialize new attempts and migration against other terminals, including earlier EA versions.
   ResetLastError();
   const int lock=FileOpen("SignalStartBridge\\copy-execution.lock",FILE_READ|FILE_WRITE|FILE_BIN|FILE_COMMON);
   if(lock==INVALID_HANDLE) { LogBridgeIssue("Orders","Could not acquire the copy execution lock. The EA will retry.",GetLastError()); return; }
   string results[];
   bool exists;
   ResetLastError();
   if(!ReadResults(result_path,results,exists))
   {
      LogBridgeIssue("results.tsv","Cannot validate previous order results. Preserve the file and check folder access.",GetLastError());
      FileClose(lock);
      CopyOrder last;
      if(total>queued_count)
      {
         const EstimateEntryIndex index=estimate_indices[ArraySize(estimate_indices)-1];
         last=estimates[index.signal].entries[index.entry].order;
      }
      else last=queued_orders[queued_count-1];
      SetPanelOrder(last.at,last.symbol,"review","The MT5 results file is invalid or unavailable. Preserve the file and check folder access.");
      return;
   }
   const string account=(string)AccountInfoInteger(ACCOUNT_LOGIN),server=ReceiptText(AccountInfoString(ACCOUNT_SERVER));
   const string directory=CopyReceiptDirectory(account,server);
   string original[];
   ArrayCopy(original,results);
   bool changed=false;
   for(int i=0;directory!="" && i<total;i++)
   {
      CopyReceipt receipt;
      const int index=i<queued_count ? -1 : estimate_indices[i-queued_count].signal;
      const int entry=i<queued_count ? -1 : estimate_indices[i-queued_count].entry;
      const CopyOrder order=index<0 ? queued_orders[i] : estimates[index].entries[entry].order;
      const int threshold=SignalTradeIndex(order.signal_id);
      const string blocked=threshold>0 && !panel_trade_indices_available ? "The trade index feed is unavailable."
         : order.estimated && trading_block=="" ? EstimateTradingBlock() : trading_block;
      const bool permitted=blocked=="";
      if(!permitted && order.active_until>NowMs()) LogBridgeIssue(CopyOrderContext(order),"Submission blocked: "+blocked);
      if(!ProcessCopyOrder(order,receipt,permitted,threshold,account,server,directory,SignalTakeProfitPoints(order.signal_id))) continue;
      if(index>=0) estimates[index].entries[entry].processed=true;
      string details=receipt.reason;
      if(order.trade_index>0) details+="\n"+order.symbol+" trade "+(string)order.trade_index;
      if(receipt.ticket>0) details+="\nTicket "+(string)receipt.ticket;
      if(receipt.filled>0) details+="\n"+DoubleToString(receipt.filled,8)+" lots filled";
      if(receipt.remaining>0 && receipt.filled>0) details+="\n"+DoubleToString(receipt.remaining,8)+" lots unfilled";
      SetPanelOrder(order.at,order.symbol,receipt.status,details);
      if(index>=0 && estimate_auto_trade && EstimateOpeningTime(estimates[index])==order.at)
      {
         estimates[index].status=OrderStatusLabel(receipt.status);
         estimates[index].details=details;
      }
      const string line=order.id+"\t"+receipt.status+"\t"+(receipt.ticket==0 ? "-" : (string)receipt.ticket)+
         "\t"+ReceiptText(receipt.reason)+"\t"+DoubleToString(receipt.filled,8)+"\t"+DoubleToString(receipt.remaining,8);
      const int size=ArraySize(results);
      int previous=-1;
      for(int j=0;j<size;j++)
         if(StringSubstr(results[j],0,28)==order.id) { previous=j; break; }
      if(previous>=0 && results[previous]==line) continue;
      if(previous>=0) ArrayRemove(results,previous,1);
      else if(size>=500) ArrayRemove(results,0,1);
      const int next=ArraySize(results);
      ArrayResize(results,next+1,500);
      results[next]=line;
      changed=true;
   }
   if(changed)
   {
      string data=ReceiverIdentity()+"\r\n";
      for(int i=0;i<ArraySize(results);i++) data+=results[i]+"\r\n";
      // Recheck the original before replacing it in case a local file changed outside the EA.
      string current_results[]; bool current_exists;
      bool identical=ReadResults(result_path,current_results,current_exists) && exists==current_exists &&
         ArraySize(original)==ArraySize(current_results);
      for(int i=0;identical && i<ArraySize(original);i++) identical=original[i]==current_results[i];
      if(!identical || !WriteBridgeFile("results.tsv",data+"END\r\n",exists))
         LogBridgeIssue("results.tsv","Could not update order results. The durable receipts will be checked again.");
   }
   FileClose(lock);
}

const color PANEL_SURFACE=C'20,29,43', PANEL_BORDER=C'49,65,83';
const color PANEL_TEXT=C'239,244,250', PANEL_MUTED=C'161,177,196', PANEL_GOOD=C'103,225,180';
const color PANEL_INDEX_NEAR=C'200,111,31';
const color PANEL_WARN=C'255,204,119', PANEL_BAD=C'255,144,151';

int PanelPixels(const int units) { return (int)MathRound(units*panel_scale); }

int PanelWidth()
{
   const long available=ChartGetInteger(0,CHART_WIDTH_IN_PIXELS)-PanelX-8;
   return (int)MathMax(PanelPixels(320),MathMin(PanelPixels(820),available));
}

void PanelBox(const string key,const int x,const int y,const int width,const int height,
              const color fill,const bool create)
{
   const string name=prefix+key;
   if(create)
   {
      ObjectCreate(0,name,OBJ_RECTANGLE_LABEL,0,0,0);
      ObjectSetInteger(0,name,OBJPROP_CORNER,CORNER_LEFT_UPPER);
      ObjectSetInteger(0,name,OBJPROP_XDISTANCE,PanelX+x);
      ObjectSetInteger(0,name,OBJPROP_BGCOLOR,fill);
      ObjectSetInteger(0,name,OBJPROP_COLOR,PANEL_BORDER);
      ObjectSetInteger(0,name,OBJPROP_BORDER_TYPE,BORDER_FLAT);
      ObjectSetInteger(0,name,OBJPROP_SELECTABLE,false);
      ObjectSetInteger(0,name,OBJPROP_HIDDEN,true);
      ObjectSetString(0,name,OBJPROP_TOOLTIP,"\n");
   }
   ObjectSetInteger(0,name,OBJPROP_YDISTANCE,PanelY+PanelPixels(y));
   ObjectSetInteger(0,name,OBJPROP_YSIZE,PanelPixels(height));
   ObjectSetInteger(0,name,OBJPROP_XSIZE,width);
   panel_changed=true;
}

void DrawPanelButton(const string key,const int x,const int y,const int width,const string label,
                     const string tooltip,const color surface,const bool create)
{
   const string name=prefix+key;
   if(create)
   {
      if(!ObjectCreate(0,name,OBJ_BUTTON,0,0,0)) return;
      ObjectSetInteger(0,name,OBJPROP_CORNER,CORNER_LEFT_UPPER);
      ObjectSetInteger(0,name,OBJPROP_XDISTANCE,PanelX+x);
      ObjectSetInteger(0,name,OBJPROP_YSIZE,PanelPixels(26));
      ObjectSetInteger(0,name,OBJPROP_COLOR,PANEL_TEXT);
      ObjectSetInteger(0,name,OBJPROP_BORDER_COLOR,PANEL_BORDER);
      ObjectSetInteger(0,name,OBJPROP_SELECTABLE,false);
      ObjectSetInteger(0,name,OBJPROP_HIDDEN,true);
      ObjectSetInteger(0,name,OBJPROP_ZORDER,1);
      ObjectSetInteger(0,name,OBJPROP_FONTSIZE,9);
      ObjectSetString(0,name,OBJPROP_FONT,"Segoe UI Semibold");
   }
   ObjectSetInteger(0,name,OBJPROP_XDISTANCE,PanelX+x);
   ObjectSetInteger(0,name,OBJPROP_YDISTANCE,PanelY+PanelPixels(y));
   ObjectSetInteger(0,name,OBJPROP_XSIZE,width);
   ObjectSetInteger(0,name,OBJPROP_STATE,false);
   ObjectSetInteger(0,name,OBJPROP_BGCOLOR,surface);
   ObjectSetString(0,name,OBJPROP_TEXT,label);
   ObjectSetString(0,name,OBJPROP_TOOLTIP,tooltip);
   panel_changed=true;
}

void DrawEstimateButton(const int x,const int width,const bool create)
{
   DrawPanelButton("estimated_trade",x,panel_controls_y,width,estimate_auto_trade ? "Copy Estimates: On" : "Copy Estimates: Off",
                   "Toggle new estimated entries. Existing copies can still follow confirmed source closes.",
                   estimate_auto_trade ? C'34,88,70' : C'41,61,83',create);
}

void DrawTradeEdit(const string field,const int x,const int y,const int width,const string text,
                   const string tooltip,const bool create)
{
   const string name=prefix+field;
   if(create)
   {
      if(!ObjectCreate(0,name,OBJ_EDIT,0,0,0)) return;
      ObjectSetInteger(0,name,OBJPROP_CORNER,CORNER_LEFT_UPPER);
      ObjectSetInteger(0,name,OBJPROP_YSIZE,PanelPixels(22));
      ObjectSetInteger(0,name,OBJPROP_BGCOLOR,C'27,39,55');
      ObjectSetInteger(0,name,OBJPROP_BORDER_COLOR,PANEL_BORDER);
      ObjectSetInteger(0,name,OBJPROP_COLOR,PANEL_TEXT);
      ObjectSetInteger(0,name,OBJPROP_FONTSIZE,9);
      ObjectSetInteger(0,name,OBJPROP_SELECTABLE,false);
      ObjectSetInteger(0,name,OBJPROP_HIDDEN,true);
      ObjectSetInteger(0,name,OBJPROP_ZORDER,2);
      ObjectSetInteger(0,name,OBJPROP_READONLY,false);
      ObjectSetInteger(0,name,OBJPROP_ALIGN,ALIGN_LEFT);
      ObjectSetString(0,name,OBJPROP_FONT,"Segoe UI");
      ObjectSetString(0,name,OBJPROP_TEXT,text);
      ObjectSetString(0,name,OBJPROP_TOOLTIP,tooltip);
   }
   ObjectSetInteger(0,name,OBJPROP_XDISTANCE,PanelX+x);
   ObjectSetInteger(0,name,OBJPROP_YDISTANCE,PanelY+PanelPixels(y));
   ObjectSetInteger(0,name,OBJPROP_XSIZE,width);
}

string SignalSettingEditText(const SignalSetting &settings[],const string signal_id)
{
   const int value=SignalSettingOverride(settings,signal_id);
   return value<0 ? "" : (string)value;
}

int FindIndexEdit(const string &ids[],const string signal_id)
{
   for(int i=0;i<ArraySize(ids);i++)
      if(ids[i]==signal_id) return i;
   return -1;
}

#include "SymbolMapEditor.mqh"

string FitPanelText(const string text,const string font,const int size,const int limit)
{
   uint width,height;
   if(!TextSetFont(font,-size*10) || !TextGetSize(text,width,height))
      return StringLen(text)>limit/size ? StringSubstr(text,0,limit/size)+"…" : text;
   if(width<=(uint)limit) return text;
   int low=0, high=StringLen(text)-1;
   while(low<high)
   {
      const int middle=(low+high+1)/2;
      if(TextGetSize(StringSubstr(text,0,middle)+"…",width,height) && width<=(uint)limit) low=middle;
      else high=middle-1;
   }
   return StringSubstr(text,0,low)+"…";
}

void PanelLabel(const int id,const string text,const int x,const int y,const int width,
                const color ink,const int size=10,const bool emphasis=false,const bool right=false,const string details="")
{
   const string name=prefix+"label_"+(string)id;
   const string font=emphasis ? "Segoe UI Semibold" : "Segoe UI";
   PanelLabelState previous=panel_labels[id];
   if(!previous.created)
   {
      if(!ObjectCreate(0,name,OBJ_LABEL,0,0,0)) return;
      ObjectSetInteger(0,name,OBJPROP_CORNER,CORNER_LEFT_UPPER);
      ObjectSetInteger(0,name,OBJPROP_ANCHOR,right ? ANCHOR_RIGHT_UPPER : ANCHOR_LEFT_UPPER);
      ObjectSetInteger(0,name,OBJPROP_FONTSIZE,size);
      ObjectSetInteger(0,name,OBJPROP_SELECTABLE,false);
      ObjectSetInteger(0,name,OBJPROP_HIDDEN,true);
      ObjectSetString(0,name,OBJPROP_FONT,font);
   }
   if(!previous.created || previous.x!=x || previous.y!=y)
   {
      ObjectSetInteger(0,name,OBJPROP_XDISTANCE,PanelX+x);
      ObjectSetInteger(0,name,OBJPROP_YDISTANCE,PanelY+PanelPixels(y));
      panel_changed=true;
   }
   if(!previous.created || previous.text!=text || previous.width!=width)
   {
      ObjectSetString(0,name,OBJPROP_TEXT,FitPanelText(text,font,size,width));
      panel_changed=true;
   }
   if(!previous.created || previous.ink!=ink)
   {
      ObjectSetInteger(0,name,OBJPROP_COLOR,ink);
      panel_changed=true;
   }
   const string tooltip=details!="" ? details : (text=="" ? "\n" : text);
   if(!previous.created || previous.tooltip!=tooltip) ObjectSetString(0,name,OBJPROP_TOOLTIP,tooltip);
   panel_labels[id].created=true;
   panel_labels[id].text=text;
   panel_labels[id].tooltip=tooltip;
   panel_labels[id].ink=ink;
   panel_labels[id].x=x;
   panel_labels[id].y=y;
   panel_labels[id].width=width;
}

void DeletePanelLabel(const int id)
{
   if(!panel_labels[id].created) return;
   ObjectDelete(0,prefix+"label_"+(string)id);
   panel_labels[id].created=false;
   panel_changed=true;
}

long PanelPublishedAt()
{
   return panel_signals_available && panel_signals_written_at>received_at ? panel_signals_written_at : received_at;
}

bool PanelFeedFresh()
{
   return source_poll_due>0 ? PanelPublishedAt()>0 && NowMs()<source_poll_due+(long)SOURCE_REFRESH_GRACE_SECONDS*1000
                            : Fresh(PanelPublishedAt());
}

string SourceFloatingPLBlock(const CopyOrder &order)
{
   long sample_at=order.source_pl_at;
   double pl=order.source_pl;
   if(panel_signals_available && PanelFeedFresh())
   {
      for(int i=0;i<ArraySize(panel_signals);i++)
      {
         const PanelSignal row=panel_signals[i];
         if(row.id!=order.signal_id) continue;
         if(row.enabled && row.has_pl && row.open_trades>0 &&
            (row.sample_at>sample_at || (row.sample_at==sample_at && row.pl>pl)))
         {
            sample_at=row.sample_at;
            pl=row.pl;
         }
         break;
      }
   }
   const SourceFloatingPLStatus status=CheckSourceFloatingPL(Fresh(sample_at),pl);
   if(status==SOURCE_PL_UNAVAILABLE) return "The source signal's current floating P/L is unavailable.";
   if(status==SOURCE_PL_IN_PROFIT)
      return "The source signal is currently in profit (floating P/L "+DoubleToString(pl,6)+").";
   return "";
}

string PanelCopyStatus(const PanelSignal &row,color &ink,string &details)
{
   ink=PANEL_MUTED;
   if(!row.enabled) { details="This signal is paused."; return "Paused"; }
   if(!snapshot_available || !PanelFeedFresh())
   { details="Waiting for the extension’s next update."; return "Off"; }
   if(SignalTradeIndex(row.id)>0 && !panel_trade_indices_available)
   { details="Waiting for per-symbol trade indices from the extension."; return "Off"; }
   if(estimate_auto_trade)
   {
      details=EstimateTradingBlock();
      if(details=="")
      {
         const int index=EstimateIndex(row.id);
         details=index<0 ? "Waiting for this signal's direction feed." : estimates[index].details;
         ink=index>=0 && estimates[index].cycle.Armed() ? PANEL_GOOD : PANEL_MUTED;
         return index<0 || estimates[index].status=="" ? "Waiting" : estimates[index].status;
      }
      if(!row.copying) return "Off";
      details+=" Verified copies use visible order details.";
      return TradingBlockReason()=="" ? "Verified" : "Off";
   }
   if(!row.copying) { details="Turn on Copy new trades to MT5 in the extension."; return "Off"; }
   details=TradingBlockReason();
   if(details!="") return "Off";
   ink=PANEL_GOOD;
   details="Verified copying is enabled for this signal.";
   return "On";
}

string OrderStatusLabel(const string status)
{
   if(status=="filled") return "Filled";
   if(status=="closed") return "Closed";
   if(status=="rejected") return "Rejected";
   if(status=="skipped") return "Skipped";
   if(status=="review") return "Needs review";
   if(status=="partial" || status=="partial_closed") return "Partial fill";
   return "Pending";
}

string PanelOrderStatus(color &ink)
{
   ink=PANEL_MUTED;
   if(last_order_status=="") return "No orders yet";
   ink=last_order_status=="filled" || last_order_status=="closed" ? PANEL_GOOD : last_order_status=="rejected" ? PANEL_BAD : PANEL_WARN;
   return OrderStatusLabel(last_order_status)+" · "+last_order_symbol;
}

color PanelOpenColor(const PanelSignal &row,string &details)
{
   const int threshold=SignalTradeIndex(row.id);
   if(threshold==0 || !row.enabled || !panel_trade_indices_available) return PANEL_TEXT;
   for(int i=0;i<ArraySize(panel_trade_indices);i++)
   {
      if(panel_trade_indices[i].signal_id!=row.id) continue;
      const long index=panel_trade_indices[i].index;
      details=panel_trade_indices[i].symbol+" trade index "+(string)index+" of "+(string)threshold;
      if(TradeIndexAllows(index,threshold)) return PANEL_GOOD;
      if(index>0 && index==threshold-1) return PANEL_INDEX_NEAR;
      break;
   }
   return PANEL_TEXT;
}

string HistoryBrokerSymbol(const string source)
{
   const string broker=PreviewBrokerSymbol(source);
   if(broker!="" || MappedSymbol(source)!="" || StringLen(source)<=6) return broker;
   const string base=StringSubstr(source,0,6);
   for(int i=0;i<6;i++)
   {
      const ushort letter=StringGetCharacter(base,i);
      if(letter<'A' || letter>'Z') return "";
   }
   if(!SymbolHasAffix(source,base) && source!=base+"+") return "";
   return PreviewBrokerSymbol(base);
}

void PanelSymbolText(const string source_symbols,const bool historical,string &source_text,string &broker_text,string &details)
{
   source_text="—";
   broker_text="—";
   if(source_symbols=="") return;
   string symbols[];
   const int count=StringSplit(source_symbols,'|',symbols);
   for(int i=0;i<count;i++)
   {
      const string source=symbols[i],broker=historical ? HistoryBrokerSymbol(source) : PreviewBrokerSymbol(source);
      if(i==0)
      {
         source_text=source;
         if(broker!="") broker_text=broker;
      }
      if(details!="") details+="\n";
      details+=source+" → "+(broker!="" ? broker : "No unique broker match");
   }
   if(count>1)
   {
      const string more=" +"+(string)(count-1);
      source_text+=more;
      broker_text+=more;
   }
}

#include "PanelDirection.mqh"

void DrawPanel()
{
   const int width=PanelWidth();
   const bool narrow=width<PanelPixels(740),compact=width<PanelPixels(455);
   const int padding=PanelPixels(compact ? 10 : 14),end=width-padding,content=end-padding;
   const int extra=(int)MathMax(0,width-PanelPixels(740));
   const int gap=PanelPixels(compact ? 4 : 6);
   const int copy_width=PanelPixels(compact ? 31 : narrow ? 56 : 72)+extra*22/100;
   const int open_width=PanelPixels(compact ? 27 : narrow ? 30 : 32);
   const int pl_width=PanelPixels(compact ? 35 : narrow ? 57 : 64)+extra*8/100;
   const int direction_width=PanelPixels(compact ? 29 : narrow ? 49 : 74)+extra*7/100;
   const int row_index_width=PanelPixels(compact ? 36 : narrow ? 63 : 72)+extra*6/100;
   const int row_tp_width=PanelPixels(compact ? 38 : 61)+extra*5/100;
   const int broker_width=PanelPixels(compact ? 40 : narrow ? 75 : 96)+extra*9/100;
   const int symbol_width=narrow ? broker_width : PanelPixels(64)+extra*8/100;
   const int direction_edge=end-copy_width-gap,open_edge=direction_edge-direction_width-gap;
   const int pl_edge=open_edge-open_width-gap,tp_left=pl_edge-pl_width-gap-row_tp_width;
   const int index_left=tp_left-gap-row_index_width;
   const int index_gap=gap+PanelPixels(compact ? 4 : 10);
   const int broker_edge=index_left-index_gap,symbol_edge=narrow ? broker_edge : broker_edge-broker_width-gap;
   const int name_width=symbol_edge-padding-symbol_width-gap;
   const bool have_legacy=!panel_signals_available && snapshot_available && selected;
   const int count=panel_signals_available ? ArraySize(panel_signals) : have_legacy ? 1 : 0;
   const int available=(int)((ChartGetInteger(0,CHART_HEIGHT_IN_PIXELS)-PanelY)/panel_scale);
   const int row_height=narrow ? 31 : 28;
   const int map_row_spacing=25,map_extra_height=(SYMBOL_MAP_ROWS-2)*map_row_spacing;
   const int rows_per_page=(int)MathMax(1,MathMin(PANEL_ROWS_MAX,
      (available-337-map_extra_height-(estimate_auto_trade ? 21 : 0))/row_height));
   panel_page_count=(int)MathMax(1,(count+rows_per_page-1)/rows_per_page);
   panel_page=(int)MathMin(panel_page,panel_page_count-1);
   const bool paging=panel_page_count>1;
   const int rows=(int)MathMin(rows_per_page,count-panel_page*rows_per_page);
   const int rows_end=56+row_height*(int)MathMax(1,rows);
   const int controls=rows_end+(paging ? 40 : 10);
   const int footer=controls+193+map_extra_height;
   const int height=footer+(estimate_auto_trade ? 69 : 48);
   const int estimate_width=(content-gap+1)/2;
   const int refresh_width=PanelPixels(61),status_edge=end-refresh_width-gap;
   const int title_width=PanelPixels(narrow ? 82 : 96);
   const int setting_label_width=PanelPixels(compact ? 121 : 154),index_width=PanelPixels(74),apply_width=PanelPixels(56);
   const int map_top=controls+113;
   const int map_arrow_width=PanelPixels(28), map_nav_width=2*map_arrow_width+gap;
   const bool resize=width!=panel_width || height!=panel_height || controls!=panel_controls_y;
   if(resize)
   {
      PanelBox("background",0,0,width,height,PANEL_SURFACE,panel_width==0);
      PanelBox("metrics_rule",padding,51,content,1,PANEL_BORDER,panel_width==0);
      PanelBox("footer_rule",padding,footer-6,content,1,PANEL_BORDER,panel_width==0);
      panel_controls_y=controls;
      DrawEstimateButton(end-estimate_width,estimate_width,panel_width==0);
      DrawPanelButton("refresh",end-refresh_width,6,refresh_width,"Refresh",
                      "Read the latest data from the shared folder. Orders follow the receiver interval.",C'41,61,83',panel_width==0);
      DrawTradeEdit("trade_index",padding+setting_label_width,controls+32,index_width,(string)trade_index,
                    "Default for signals with an empty Trade Index box. Zero allows every eligible trade.",panel_width==0);
      DrawTradeEdit("tp_points",padding+setting_label_width,controls+59,index_width,(string)take_profit_points,
                    "Default for signals with an empty TP Points box. Zero leaves TP unset.",panel_width==0);
      DrawTradeEdit("fixed_lots",padding+setting_label_width,controls+86,index_width,PanelLotsText(fixed_lots),
                    "Fixed lot size for new estimated orders. Zero pauses estimated entries.",panel_width==0);
      DrawPanelButton("apply_trade_settings",end-apply_width,controls+30,apply_width,"Apply",
                      "Save Default Trade Index, TakeProfit (Points), Fixed Lots and Symbol Map.",C'41,61,83',panel_width==0);
      DrawPanelButton("symbol_map_prev",end-map_nav_width,map_top,map_arrow_width,"‹",
                      "Previous Symbol Map page",C'41,61,83',panel_width==0);
      DrawPanelButton("symbol_map_next",end-map_arrow_width,map_top,map_arrow_width,"›",
                      "Next Symbol Map page. At the end, open a new page.",C'41,61,83',panel_width==0);
      ObjectSetInteger(0,prefix+"symbol_map_prev",OBJPROP_YSIZE,PanelPixels(20));
      ObjectSetInteger(0,prefix+"symbol_map_next",OBJPROP_YSIZE,PanelPixels(20));
      for(int row=0;row<SYMBOL_MAP_ROWS;row++)
         DrawTradeEdit(SymbolMapRowName(row),padding,map_top+23+map_row_spacing*row,content,
                       symbol_map_rows[symbol_map_page*SYMBOL_MAP_ROWS+row],symbol_map_hint,panel_width==0);
      panel_width=width;
      panel_height=height;
   }

   if(paging && (resize || !panel_has_paging))
   {
      DrawPanelButton("signals_prev",padding,rows_end+3,PanelPixels(34),"‹","Previous signals",C'41,61,83',!panel_has_paging);
      DrawPanelButton("signals_next",end-PanelPixels(34),rows_end+3,PanelPixels(34),"›","Next signals",C'41,61,83',!panel_has_paging);
   }
   if(paging)
      PanelLabel(PANEL_PAGE,"Page "+(string)(panel_page+1)+" of "+(string)panel_page_count,
                 padding+PanelPixels(48),rows_end+9,content-PanelPixels(96),PANEL_MUTED,9);
   else if(panel_has_paging)
   {
      ObjectDelete(0,prefix+"signals_prev"); ObjectDelete(0,prefix+"signals_next");
      DeletePanelLabel(PANEL_PAGE);
   }
   panel_has_paging=paging;

   string connection="Connected";
   color connection_ink=PANEL_GOOD;
   if(!snapshot_available)
   { connection=received_at>0 ? "Folder unavailable" : "Waiting for folder"; connection_ink=PANEL_WARN; }
   else if(!PanelFeedFresh()) { connection="Check source"; connection_ink=PANEL_WARN; }
   else if(count==0) { connection="Waiting"; connection_ink=PANEL_MUTED; }
   string status=connection;
   if(width<PanelPixels(330))
   {
      if(!snapshot_available) status="Offline";
      else if(!PanelFeedFresh()) status="Stale";
      else status=count==0 ? "Idle" : "Ready";
   }
   PanelLabel(PANEL_TITLE,"SignalStart",padding,9,title_width,PANEL_TEXT,13,true);
   PanelLabel(PANEL_CONNECTION,status,status_edge,12,status_edge-padding-title_width-gap,connection_ink,9,true,true,connection);
   PanelLabel(PANEL_SIGNAL_LABEL,"Signal",padding,33,name_width,PANEL_MUTED,9);
   const string symbol_hint="* marks the latest closed trade's symbol.";
   PanelLabel(PANEL_SYMBOL_LABEL,narrow ? "Symbol" : "Source",symbol_edge,33,symbol_width,PANEL_MUTED,9,false,true,
              narrow ? "Source symbol above the broker symbol. "+symbol_hint : symbol_hint);
   if(narrow) DeletePanelLabel(PANEL_BROKER_LABEL);
   else PanelLabel(PANEL_BROKER_LABEL,"Copied Symbols",broker_edge,33,broker_width,PANEL_MUTED,9,false,true,
                   "Destination for eligible copies of the source symbol. Starred rows show the match for a closed trade.");
   PanelLabel(PANEL_ROW_INDEX_LABEL,compact ? "Index" : "Trade Index",index_left,33,
              row_index_width,PANEL_MUTED,9,false,false,"First source trade number to copy for this signal.");
   PanelLabel(PANEL_ROW_TP_LABEL,compact ? "TP" : "TP Points",tp_left,33,row_tp_width,PANEL_MUTED,9,false,false,
              "Take profit for this signal, in broker points.");
   PanelLabel(PANEL_PL_LABEL,narrow ? "P/L" : "Floating P/L",pl_edge,33,pl_width,PANEL_MUTED,9,false,true);
   PanelLabel(PANEL_COUNT_LABEL,"Open",open_edge,33,open_width,PANEL_MUTED,9,false,true);
   PanelLabel(PANEL_PREDICTION_LABEL,narrow ? "Side" : "Direction",direction_edge,33,direction_width,PANEL_MUTED,9,false,true,
              "Possible direction from the open trades' floating P/L and the broker price.");
   PanelLabel(PANEL_COPY_LABEL,narrow ? "Copy" : "Copying",end,33,copy_width,PANEL_MUTED,9,false,true);

   if(rows==0)
      PanelLabel(PANEL_EMPTY,snapshot_available ? "Select signals in the extension." : "Waiting for the trade folder.",
                 padding,59,content,PANEL_MUTED,10);
   else DeletePanelLabel(PANEL_EMPTY);

   string next_index_edits[PANEL_ROWS_MAX];
   for(int i=0;i<rows;i++)
   {
      PanelSignal row;
      if(panel_signals_available) row=panel_signals[panel_page*rows_per_page+i];
      else
      {
         row.id=current.id; row.name=current.name; row.display=current.display; row.error=current.error;
         row.pl=current.pl; row.has_pl=current.display!="-"; row.open_trades=current.open_trades;
         row.sample_at=current.sample_at; row.enabled=true; row.copying=false; row.symbols=""; row.history_symbol=false;
      }
      const int label=PANEL_FIRST_ROW+PANEL_TRADE_COLUMNS*i,y=56+row_height*i;
      const int row_text=y+(narrow ? 7 : 3);
      if(panel_signals_available && row.id!="")
      {
         next_index_edits[i]=row.id;
         if(resize || visible_index_edits[i]!=row.id)
         {
            const bool create=FindIndexEdit(visible_index_edits,row.id)<0;
            DrawTradeEdit(signal_index_edit+row.id,index_left,y+(row_height-22)/2,row_index_width,
                          SignalSettingEditText(signal_trade_index_settings,row.id),
                          "Press Enter to save. Blank uses Default Trade Index. Zero allows every eligible trade.",create);
            DrawTradeEdit(signal_tp_edit+row.id,tp_left,y+(row_height-22)/2,row_tp_width,
                          SignalSettingEditText(signal_tp_points_settings,row.id),
                          "Press Enter to save. Blank uses the default TakeProfit (Points). Zero leaves TP unset.",create);
            panel_changed=true;
         }
      }
      const bool fresh=row.enabled && Fresh(row.sample_at);
      const color pl_ink=!fresh || !row.has_pl ? PANEL_MUTED : row.pl<0 ? PANEL_BAD : row.pl>0 ? PANEL_GOOD : PANEL_TEXT;
      const string tip=row.error!="" ? row.name+"\n"+row.error : row.name;
      const string pl=row.has_pl ? (row.display=="-" ? DoubleToString(row.pl,2) : row.display) : "—";
      string index_details="";
      const color open_ink=PanelOpenColor(row,index_details);
      color copy_ink; string copy_details;
      string copy="—";
      if(panel_signals_available) copy=PanelCopyStatus(row,copy_ink,copy_details);
      else { copy_ink=PANEL_MUTED; copy_details="Waiting for per-signal copying status from the extension."; }
      if(copy_width<PanelPixels(128) && copy=="Waiting for P/L update")
      {
         copy_details=copy+"\n"+copy_details;
         copy=compact ? "Wait" : "Waiting";
      }
      string source_symbols,broker_symbols,symbol_details="";
      PanelSymbolText(row.symbols,row.history_symbol,source_symbols,broker_symbols,symbol_details);
      if(row.history_symbol)
      {
         source_symbols="*"+source_symbols;
         symbol_details="Latest closed trade\n"+symbol_details;
      }
      PanelLabel(label,row.name,padding,row_text,name_width,row.enabled ? PANEL_TEXT : PANEL_MUTED,10,true,false,tip);
      PanelLabel(label+1,source_symbols,symbol_edge,narrow ? y : row_text,symbol_width,row.history_symbol ? PANEL_MUTED : PANEL_TEXT,9,false,true,symbol_details);
      PanelLabel(label+2,broker_symbols,broker_edge,narrow ? y+14 : row_text,broker_width,PANEL_MUTED,9,false,true,symbol_details);
      PanelLabel(label+3,pl,pl_edge,row_text,pl_width,pl_ink,10,true,true);
      PanelLabel(label+4,row.open_trades>=0 ? (string)row.open_trades : "—",open_edge,row_text,open_width,open_ink,10,false,true,index_details);
      color direction_ink; string direction_details;
      const string prediction=PanelDirectionText(row,narrow,direction_ink,direction_details);
      PanelLabel(label+5,prediction,direction_edge,row_text,direction_width,direction_ink,9,true,true,direction_details);
      PanelLabel(label+6,copy,end,row_text,copy_width,copy_ink,9,true,true,copy_details);
   }
   for(int i=PANEL_FIRST_ROW+rows*PANEL_TRADE_COLUMNS;i<PANEL_FIRST_ROW+PANEL_ROWS_MAX*PANEL_TRADE_COLUMNS;i++) DeletePanelLabel(i);
   for(int i=0;i<PANEL_ROWS_MAX;i++)
   {
      const string signal_id=visible_index_edits[i];
      if(signal_id!="" && FindIndexEdit(next_index_edits,signal_id)<0)
      {
         ObjectDelete(0,prefix+signal_index_edit+signal_id);
         ObjectDelete(0,prefix+signal_tp_edit+signal_id);
         panel_changed=true;
      }
   }
   for(int i=0;i<PANEL_ROWS_MAX;i++) visible_index_edits[i]=next_index_edits[i];
   PanelLabel(PANEL_TRADE_INDEX,"Default Trade Index",padding,controls+36,setting_label_width-gap,PANEL_MUTED,9);
   PanelLabel(PANEL_TP_POINTS,"TakeProfit (Points)",padding,controls+63,setting_label_width-gap,PANEL_MUTED,9);
   PanelLabel(PANEL_FIXED_LOTS,"Fixed Lots",padding,controls+90,setting_label_width-gap,PANEL_MUTED,9);
   PanelLabel(PANEL_SYMBOL_MAP,"Symbol Map · "+(string)(symbol_map_page+1)+" of "+(string)symbol_map_page_count,
              padding,map_top+4,content-map_nav_width-gap,PANEL_MUTED,9,false,false,symbol_map_hint);
   PanelLabel(PANEL_SETTINGS_STATUS,panel_settings_status,end,controls+63,
              content-setting_label_width-index_width-gap,PANEL_MUTED,9,false,true,panel_settings_details);

   color order_ink;
   const string order_state=PanelOrderStatus(order_ink);
   const long published_at=PanelPublishedAt();
   const int age=(int)MathMax(0,(NowMs()-published_at)/1000);
   string update=published_at<=0 ? "Awaiting update" : age<60 ? "Updated "+(string)age+"s ago" : "Updated "+(string)(age/60)+" min ago";
   string update_details=published_at<=0 ? "" : "Last browser update "+TimeToString((datetime)(published_at/1000),TIME_DATE|TIME_MINUTES)+" UTC";
   if(last_alert!="") update_details+="\nLast alert\n"+last_alert;
   if(phone_status!="") update_details+="\n"+phone_status;
   const string input_issue=TradeInputsBlock();
   const string setup_issue=!receiver_ready ? "Check MT5 trade folder" : !trade_settings_ready ? "Check saved settings"
      : !timer_ready ? "Check timer" : input_issue!="" ? "Check EA inputs" : "";
   if(setup_issue!="")
   {
      update=setup_issue;
      update_details=TradingBlockReason();
   }
   else if(phone_issue) update="Phone alert issue";
   PanelLabel(PANEL_ORDER_LABEL,"Last order",padding,footer+2,content/3,PANEL_MUTED,9);
   PanelLabel(PANEL_ORDER,order_state,end,footer,2*content/3-gap,order_ink,10,true,true,last_order_details);
   const int panel_interval=source_poll_seconds>0 ? source_poll_seconds : active_check_seconds;
   PanelLabel(PANEL_INTERVAL,(narrow ? "Every " : "Checks every ")+(string)(panel_interval/60)+" min",
              padding,footer+22,content/2,PANEL_MUTED,9);
   PanelLabel(PANEL_UPDATE,update,end,footer+22,content/2-gap,phone_issue || setup_issue!="" ? PANEL_WARN : PANEL_MUTED,9,false,true,update_details);
   if(estimate_auto_trade)
   {
      PanelLabel(PANEL_ESTIMATE_LABEL,narrow ? "Direction" : "Estimated direction",padding,footer+43,content/2,PANEL_MUTED,9);
      PanelLabel(PANEL_ESTIMATE,estimate_status,end,footer+42,content/2-gap,PANEL_TEXT,10,true,true,estimate_details);
   }
   else
   {
      DeletePanelLabel(PANEL_ESTIMATE_LABEL);
      DeletePanelLabel(PANEL_ESTIMATE);
   }
   if(panel_changed) { ChartRedraw(); panel_changed=false; }
}

void RefreshBridgeSetup()
{
   if(!receiver_ready)
   {
      ResetLastError();
      receiver_ready=EnsureReceiver();
      if(!receiver_ready) LogBridgeIssue("receiver.tsv","Could not validate the receiver for this MT5 account.",GetLastError());
   }
   if(receiver_ready && !estimate_settings_published)
   {
      const string name="receiver-estimates.tsv";
      const int seconds=EstimateFollowUpSecondsValid(EstimateFollowUpSeconds) ? EstimateFollowUpSeconds : 0;
      const string settings="SSE1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+
         ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t"+(string)seconds+"\r\n";
      const string mixed_name="receiver-mixed-estimates.tsv";
      const string mixed_settings="SSME1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+
         ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t"+(InferMultiplePositionsDirection ? "1" : "0")+"\r\n";
      estimate_settings_published=WriteBridgeFile(name,settings,FileIsExist("SignalStartBridge\\"+name)) &&
         WriteBridgeFile(mixed_name,mixed_settings,FileIsExist("SignalStartBridge\\"+mixed_name));
   }
   if(!receiver_ready || trade_settings_ready) return;
   ResetLastError();
   trade_settings_ready=LoadTradeSettings() &&
      LoadSignalSettings(signal_trade_indices_file,"SIGNALINDEX1",signal_trade_index_settings) &&
      LoadSignalSettings(signal_tp_points_file,"SIGNALTP1",signal_tp_points_settings);
   if(!trade_settings_ready) { LogBridgeIssue("Saved trade settings","Could not load the trade settings file.",GetLastError()); return; }
   ResetSymbolMapEditor();
   if(panel_width>0)
   {
      for(int i=0;i<PANEL_ROWS_MAX;i++)
      {
         const string signal_id=visible_index_edits[i];
         if(signal_id=="") continue;
         ObjectSetString(0,prefix+signal_index_edit+signal_id,OBJPROP_TEXT,SignalSettingEditText(signal_trade_index_settings,signal_id));
         ObjectSetString(0,prefix+signal_tp_edit+signal_id,OBJPROP_TEXT,SignalSettingEditText(signal_tp_points_settings,signal_id));
      }
      ObjectSetString(0,prefix+"trade_index",OBJPROP_TEXT,(string)trade_index);
      ObjectSetString(0,prefix+"tp_points",OBJPROP_TEXT,(string)take_profit_points);
      ObjectSetString(0,prefix+"fixed_lots",OBJPROP_TEXT,PanelLotsText(fixed_lots));
      panel_changed=true;
   }
}

bool SetBridgeTimer()
{
   const long next=(next_schedule_check>0 && next_schedule_check<next_receiver_check) ? next_schedule_check : next_receiver_check;
   const int seconds=BridgeTimerDelaySeconds((long)GetTickCount64(),next,next_estimate_check);
   if(timer_ready && seconds==bridge_timer_seconds) return true;
   ResetLastError();
   if(!EventSetTimer(seconds)) { LogBridgeIssue("Timer","Could not schedule the next bridge check.",GetLastError()); return false; }
   bridge_timer_seconds=seconds;
   return true;
}

void ScheduleEstimateCheck(const long checked_at)
{
   next_estimate_check=0;
   if(!estimate_auto_trade || !EstimateUpdateSecondsValid(EstimateUpdateSeconds)) return;
   if(!schedule_available)
   {
      next_estimate_check=checked_at+(long)EstimateUpdateSeconds*1000;
      return;
   }
   for(int i=0;i<ArraySize(estimates);i++)
   {
      const long due=estimates[i].next_check;
      if(due>0 && (next_estimate_check==0 || due<next_estimate_check)) next_estimate_check=due;
   }
}

int OnInit()
{
   estimate_auto_trade=CopyEstimatesOnStartup;
   estimate_settings_published=false;
   ArrayFree(estimates);
   ArrayFree(panel_directions);
   ArrayFree(panel_direction_biases);
   panel_directions_revision="";
   panel_direction_path="";
   panel_direction_restore_pending=true;
   trade.SetExpertMagicNumber(MagicNumber); trade.SetDeviationInPoints((ulong)MathMax(0,SlippagePoints));
   panel_scale=MathMax(1.0,TerminalInfoInteger(TERMINAL_SCREEN_DPI)/96.0);
   initialized_at=NowMs();
   RefreshBridgeSetup();

   // Load the interval on attachment. Orders wait for the first scheduled check.
   BridgeSignal signal; BridgeAlert alerts[]; CopyOrder orders[];
   bool enabled=false, notifications=false; long written=0;
   int seconds=60;
   panel_snapshot_key="";
   if(receiver_ready && ReadSnapshot(signal,alerts,orders,enabled,notifications,written,seconds,panel_snapshot_key)==1)
   {
      active_check_seconds=seconds;
      snapshot_available=true;
      received_at=written;
      selected=enabled;
      if(enabled) current=signal;
   }
   processed_snapshot_key="";
   const long now=(long)GetTickCount64();
   if(receiver_ready) UpdateSchedulePath();
   if(ReadSourceSchedule()) next_receiver_check=now+1000;
   else next_receiver_check=now+(long)active_check_seconds*1000;
   next_schedule_check=now+(long)SCHEDULE_CHECK_SECONDS*1000;
   next_estimate_check=0;
   timer_ready=SetBridgeTimer();
   Print("SignalStart Bridge v1.04 started. Check Experts for bridge and trading diagnostics.");
   const string block=TradingBlockReason();
   if(block!="") LogBridgeIssue("Trade setup",block);
   ObjectsDeleteAll(0,prefix);
   panel_signals_available=receiver_ready && ReadPanelSignals();
   panel_trade_indices_available=receiver_ready && ReadPanelTradeIndices();
   RefreshPanelDirections();
   CheckEstimatedDirection(snapshot_available && selected,true);
   ScheduleEstimateCheck((long)GetTickCount64());
   timer_ready=SetBridgeTimer();
   CheckSignalFeedDiagnostics();
   DrawPanel();
   return INIT_SUCCEEDED;
}

void DeliverBridgeAlerts(const BridgeAlert &alerts[],const bool notifications,const bool estimate_only)
{
   const string opening_suffix=": New trade opened";
   for(int i=0;i<ArraySize(alerts);i++)
   {
      if(estimate_only)
      {
         const int suffix_at=StringLen(alerts[i].title)-StringLen(opening_suffix);
         if(suffix_at<0 ||
            StringSubstr(alerts[i].title,suffix_at)!=opening_suffix) continue;
      }
      const bool old=Seen(alerts[i].id);
      const long age=NowMs()-alerts[i].at;
      if(!old && notifications && alerts[i].at>=initialized_at && age>=-5000 && age<(long)active_check_seconds*1000+15000)
         Notify(alerts[i].title+" | "+alerts[i].message);
   }
}

void CheckSignalFeedDiagnostics()
{
   if(!snapshot_available || !selected) return;
   if(!panel_signals_available) LogBridgeIssue("Signal feed","Could not read the selected signals from the shared folder.");
   if(!panel_trade_indices_available)
   {
      for(int i=0;i<ArraySize(panel_signals);i++)
      {
         if(!panel_signals[i].enabled || SignalTradeIndex(panel_signals[i].id)==0) continue;
         LogBridgeIssue("Trade index","Could not read the trade indices from the shared folder.");
         break;
      }
   }
   if(!panel_signals_available) return;
   if(!PanelFeedFresh()) LogBridgeIssue("Signal feed",source_poll_due>0
      ? "The scheduled browser refresh is overdue. Check that the extension is running and connected."
      : "The browser feed is stale. Check that the extension is connected.");
   for(int i=0;i<ArraySize(panel_signals);i++)
      if(panel_signals[i].enabled && panel_signals[i].error!="")
         LogBridgeIssue(panel_signals[i].name+" (signal "+panel_signals[i].id+")",panel_signals[i].error);
}

void CheckBridge(const bool scheduled,const bool estimate_tick=false)
{
   RefreshBridgeSetup();
   if(scheduled || !estimate_tick) ArrayResize(broker_symbol_previews,0);
   BridgeSignal signal; BridgeAlert alerts[]; CopyOrder orders[];
   bool enabled=false, notifications=false; long written=0;
   int requested_seconds=active_check_seconds;
   // A panel refresh may see an update before the timer processes its alerts and orders.
   const bool unread=(scheduled && processed_snapshot_key!=panel_snapshot_key) ||
      (estimate_tick && estimate_alert_snapshot_key!=panel_snapshot_key);
   string read_key=unread ? "" : panel_snapshot_key;
   const int result=receiver_ready ? ReadSnapshot(signal,alerts,orders,enabled,notifications,written,requested_seconds,read_key) : -1;
   if(!timer_ready)
   {
      active_check_seconds=requested_seconds;
      const long now=(long)GetTickCount64();
      next_receiver_check=now+(long)active_check_seconds*1000;
      ScheduleEstimateCheck(now);
      timer_ready=SetBridgeTimer();
   }
   snapshot_available=result>=0;
   if(result==1)
   {
      panel_snapshot_key=read_key;
      received_at=written;
      selected=enabled;
      if(enabled) current=signal;
   }
   if((scheduled || estimate_tick) && result==1)
   {
      if(scheduled) active_check_seconds=requested_seconds;
      if(estimate_tick || (scheduled && estimate_auto_trade)) estimate_alert_snapshot_key=read_key;
      DeliverBridgeAlerts(alerts,notifications,estimate_tick && !scheduled);
      if(!notifications) { ArrayResize(push_messages,0); ArrayResize(push_created,0); ArrayResize(push_failures,0); }
   }
   if(scheduled && result==1)
   {
      processed_snapshot_key=read_key;
      if(!ArraySwap(queued_orders,orders))
      {
         ArrayResize(queued_orders,ArraySize(orders));
         for(int i=0;i<ArraySize(orders);i++) queued_orders[i]=orders[i];
      }
      ArrayFree(orders);
   }
   panel_signals_available=receiver_ready && ReadPanelSignals();
   panel_trade_indices_available=receiver_ready && ReadPanelTradeIndices();
   CheckSignalFeedDiagnostics();
   if(scheduled && receiver_ready) UpdateSchedulePath();
   if(scheduled || !estimate_tick) RefreshPanelDirections();
   if(scheduled || estimate_tick)
   {
      CheckEstimatedDirection(result>=0 && selected,scheduled || !schedule_available);
      if(result>=0)
      {
         ProcessTradeCloses(!scheduled);
         ProcessTradeQueue(!scheduled);
      }
      ProcessPush();
   }
   DrawPanel();
}

void OnTimer()
{
   const long now=(long)GetTickCount64();
   bool scheduled=now>=next_receiver_check;
   const bool schedule_tick=now>=next_schedule_check;
   if(schedule_tick)
   {
      if(ReadSourceSchedule()) scheduled=true;
      next_schedule_check=now+(long)SCHEDULE_CHECK_SECONDS*1000;
   }
   const bool estimate_tick=next_estimate_check>0 && now>=next_estimate_check;
   if(scheduled || estimate_tick)
   {
      CheckBridge(scheduled,estimate_tick);
      if(scheduled)
      {
         const long now_ms=NowMs();
         long delay=ReceiverDelayMs(now_ms,source_poll_due,active_check_seconds);
         if(!snapshot_available || (selected && !panel_signals_available)) delay=(long)SCHEDULE_CHECK_SECONDS*1000;
         else if(close_delivery_until>now_ms && delay>(long)active_check_seconds*1000)
            delay=(long)active_check_seconds*1000;
         next_receiver_check=(long)GetTickCount64()+delay;
      }
      ScheduleEstimateCheck((long)GetTickCount64());
   }
   if(schedule_tick) CapturePanelDirectionQuotes();
   timer_ready=SetBridgeTimer();
}

void OnTick()
{
   if(ArraySize(push_messages)==0) return;
   const string previous=phone_status;
   ProcessPush();
   if(previous!=phone_status) DrawPanel();
}

void ApplyPanelTradeSettings()
{
   string index_text=ObjectGetString(0,prefix+"trade_index",OBJPROP_TEXT);
   string points_text=ObjectGetString(0,prefix+"tp_points",OBJPROP_TEXT);
   const string lots_text=ObjectGetString(0,prefix+"fixed_lots",OBJPROP_TEXT);
   string map;
   const bool map_read=ReadEditedSymbolMap(map);
   StringTrimLeft(index_text);
   StringTrimRight(index_text);
   StringTrimLeft(points_text);
   StringTrimRight(points_text);
   int index=0,points=0;
   double lots=0;
   string sources[],targets[];
   if(!receiver_ready || !trade_settings_ready)
      panel_settings_details="Restore access to the receiver and saved settings, then click Refresh.";
   else if(!ReadPanelWholeNumber(index_text,index))
      panel_settings_details="Enter a whole-number Default Trade Index from 0 to 2147483647.";
   else if(!ReadPanelWholeNumber(points_text,points))
      panel_settings_details="Enter whole-number points from 0 to 2147483647.";
   else if(!ReadPanelLots(lots_text,lots))
      panel_settings_details="Enter zero or a positive lot size with up to eight decimal places.";
   else if(!map_read)
      panel_settings_details=symbol_map_row_error;
   else if(StringLen(map)>MAX_SYMBOL_MAP_LENGTH)
      panel_settings_details="Symbol Map accepts up to "+(string)MAX_SYMBOL_MAP_LENGTH+" characters in total.";
   else if(!ParseSymbolMap(map,sources,targets) || StringFind(map,"\n")>=0 || StringFind(map,"\r")>=0 || StringFind(map,"\t")>=0)
      panel_settings_details="Enter up to "+(string)MAX_SYMBOL_MAPPINGS+" unique source=broker pairs separated by semicolons.";
   else if(!SaveTradeSettings(index,map,points,lots))
      panel_settings_details="Could not save the trade settings. Check the MT5 trade folder.";
   else
   {
      if(map!=symbol_map)
      {
         estimate_enabled_at=0;
         for(int i=0;i<ArraySize(estimates);i++) ResetEstimate(estimates[i]);
         ArrayResize(broker_symbol_previews,0);
      }
      trade_index=index;
      take_profit_points=points;
      fixed_lots=lots;
      symbol_map=map;
      ArraySwap(map_sources,sources);
      ArraySwap(map_targets,targets);
      ObjectSetString(0,prefix+"trade_index",OBJPROP_TEXT,(string)trade_index);
      ResetSymbolMapEditor();
      ObjectSetString(0,prefix+"tp_points",OBJPROP_TEXT,(string)take_profit_points);
      ObjectSetString(0,prefix+"fixed_lots",OBJPROP_TEXT,PanelLotsText(fixed_lots));
      if(estimate_auto_trade) SyncEstimateArming(EstimateTradingBlock());
      panel_settings_status="Saved";
      panel_settings_details="Trade settings saved.";
      return;
   }
   panel_settings_status="Check inputs";
   LogBridgeIssue("Panel settings",panel_settings_details);
}

void ApplySignalSettingEdit(const string field,const string signal_id,const string filename,const string format,
                            SignalSetting &settings[],const string label,const string default_label)
{
   string text=ObjectGetString(0,field,OBJPROP_TEXT);
   StringTrimLeft(text);
   StringTrimRight(text);
   int value=-1;
   if(!receiver_ready || !trade_settings_ready)
      panel_settings_details="Restore access to the receiver and saved settings, then click Refresh.";
   else if(text!="" && !ReadPanelWholeNumber(text,value))
      panel_settings_details="Leave the row blank or enter a whole number from 0 to 2147483647.";
   else if(!SaveSignalSetting(filename,format,settings,signal_id,value))
      panel_settings_details="Could not save this signal’s "+label+". Check the MT5 trade folder.";
   else
   {
      panel_settings_status=label+" saved";
      panel_settings_details=value<0 ? "This signal uses "+default_label+"." :
         "Saved "+label+" "+(string)value+" for this signal.";
      ObjectSetString(0,field,OBJPROP_TEXT,SignalSettingEditText(settings,signal_id));
      return;
   }
   panel_settings_status="Check "+label;
   ObjectSetString(0,field,OBJPROP_TEXT,SignalSettingEditText(settings,signal_id));
   LogBridgeIssue(label+" | signal "+signal_id,panel_settings_details);
}

void OnChartEvent(const int id,const long &lparam,const double &dparam,const string &sparam)
{
   if(id==CHARTEVENT_OBJECT_ENDEDIT)
   {
      const bool index_edit=StringFind(sparam,prefix+signal_index_edit)==0;
      const bool tp_edit=StringFind(sparam,prefix+signal_tp_edit)==0;
      if(!index_edit && !tp_edit) return;
      const string signal_id=StringSubstr(sparam,StringLen(prefix+(index_edit ? signal_index_edit : signal_tp_edit)));
      if(signal_id=="" || FindIndexEdit(visible_index_edits,signal_id)<0) return;
      if(index_edit)
         ApplySignalSettingEdit(sparam,signal_id,signal_trade_indices_file,"SIGNALINDEX1",signal_trade_index_settings,
                                "Trade Index","Default Trade Index");
      else
         ApplySignalSettingEdit(sparam,signal_id,signal_tp_points_file,"SIGNALTP1",signal_tp_points_settings,
                                "TP Points","the default TakeProfit (Points)");
      panel_changed=true;
      DrawPanel();
      return;
   }
   if(id==CHARTEVENT_OBJECT_CLICK && sparam==prefix+"apply_trade_settings")
   {
      ObjectSetInteger(0,sparam,OBJPROP_STATE,false);
      panel_changed=true;
      ApplyPanelTradeSettings();
      DrawPanel();
      return;
   }
   if(id==CHARTEVENT_OBJECT_CLICK && (sparam==prefix+"symbol_map_prev" || sparam==prefix+"symbol_map_next"))
   {
      ObjectSetInteger(0,sparam,OBJPROP_STATE,false);
      const int change=sparam==prefix+"symbol_map_prev" ? -1 : 1;
      if(!ChangeSymbolMapPage(symbol_map_page+change))
      {
         panel_settings_status="Check map";
         panel_settings_details=symbol_map_row_error;
      }
      else if(panel_settings_details==symbol_map_row_error)
      {
         panel_settings_status="";
         panel_settings_details="";
      }
      panel_changed=true;
      DrawPanel();
      return;
   }
   if(id==CHARTEVENT_OBJECT_CLICK && sparam==prefix+"refresh")
   {
      ObjectSetInteger(0,sparam,OBJPROP_STATE,false);
      panel_changed=true;
      CheckBridge(false);
      return;
   }
   if(id==CHARTEVENT_OBJECT_CLICK && sparam==prefix+"estimated_trade")
   {
      estimate_auto_trade=!estimate_auto_trade;
      const string reason=EstimateTradingBlock();
      if(estimate_auto_trade && reason!="") LogBridgeIssue("Copy Estimates",reason);
      CheckEstimatedDirection(snapshot_available && selected,true);
      ScheduleEstimateCheck((long)GetTickCount64());
      timer_ready=SetBridgeTimer();
      DrawPanel();
   }
   if(id==CHARTEVENT_OBJECT_CLICK && (sparam==prefix+"signals_prev" || sparam==prefix+"signals_next"))
   {
      const int change=sparam==prefix+"signals_prev" ? -1 : 1;
      panel_page=(int)MathMin(panel_page_count-1,MathMax(0,panel_page+change));
      ObjectSetInteger(0,sparam,OBJPROP_STATE,false);
      DrawPanel();
   }
   if(id==CHARTEVENT_CHART_CHANGE) DrawPanel();
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   if(reason!=REASON_ACCOUNT && reason!=REASON_INITFAILED) SavePanelDirectionState();
   ObjectsDeleteAll(0,prefix); ChartRedraw();
}
