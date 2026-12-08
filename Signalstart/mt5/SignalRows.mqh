struct PanelSignal
{
   string id,name,display,error,symbols;
   double pl;
   long sample_at;
   int open_trades;
   bool has_pl,enabled,copying,history_symbol;
};

PanelSignal panel_signals[];
string panel_signals_revision="";
bool panel_signals_available=false;
long panel_signals_written_at=0;

bool ReadPanelSignals()
{
   const string path=WriterSnapshot("signals");
   if(path=="") return false;
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ|FILE_SHARE_WRITE,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   string fields[];
   const string header=FileReadString(file);
   const string identity="SSV1\t"+(string)AccountInfoInteger(ACCOUNT_LOGIN)+"\t"+
                         ReceiptText(AccountInfoString(ACCOUNT_SERVER))+"\t";
   if(FileSize(file)>192000 || StringSplit(header,'\t',fields)!=6 || StringFind(header,identity)!=0 ||
      StringLen(fields[3])!=36 || !CopyNumberField(fields[4]) || !CopyNumberField(fields[5]))
   { FileClose(file); return false; }
   const string revision=path+fields[3],end="END\t"+fields[3];
   const long count=StringToInteger(fields[4]);
   const long written_at=StringToInteger(fields[5]);
   if(count<0 || count>4000 || written_at<=0 || written_at>NowMs()+5000) { FileClose(file); return false; }
   if(revision==panel_signals_revision) { FileClose(file); return true; }

   PanelSignal rows[];
   ArrayResize(rows,(int)count);
   for(int i=0;i<count;i++)
   {
      const string line=FileReadString(file);
      const int columns=StringSplit(line,'\t',fields);
      if((columns!=9 && columns!=10) || !CopyNumberField(fields[0]) || StringLen(fields[0])>19 ||
         (fields[4]!="-1" && !CopyNumberField(fields[4])) || !CopyNumberField(fields[5]) ||
         (fields[6]!="0" && fields[6]!="1") || (fields[7]!="0" && fields[7]!="1"))
      { FileClose(file); return false; }
      const bool has_pl=fields[2]!="-";
      if(has_pl && !CopyNumberField(StringGetCharacter(fields[2],0)=='-' ? StringSubstr(fields[2],1) : fields[2],true))
      { FileClose(file); return false; }
      const long open_trades=StringToInteger(fields[4]), sample_at=StringToInteger(fields[5]);
      if(open_trades< -1 || open_trades>2147483647 || sample_at<0 || sample_at>NowMs()+5000)
      { FileClose(file); return false; }
      rows[i].id=fields[0]; rows[i].name=fields[1]; rows[i].has_pl=has_pl;
      rows[i].pl=has_pl ? StringToDouble(fields[2]) : 0;
      rows[i].display=fields[3]; rows[i].open_trades=(int)open_trades;
      rows[i].sample_at=sample_at; rows[i].enabled=fields[6]=="1"; rows[i].copying=fields[7]=="1";
      rows[i].error=fields[8]=="-" ? "" : fields[8];
      rows[i].symbols=columns==10 && fields[9]!="-" ? fields[9] : "";
      rows[i].history_symbol=StringFind(rows[i].symbols,"H:")==0;
      if(rows[i].history_symbol)
      {
         rows[i].symbols=StringSubstr(rows[i].symbols,2);
         if(!ValidMapSymbol(rows[i].symbols)) { FileClose(file); return false; }
      }
   }
   const bool complete=FileReadString(file)==end && FileIsEnding(file);
   FileClose(file);
   if(!complete) return false;
   if(!ArraySwap(panel_signals,rows))
   {
      ArrayResize(panel_signals,(int)count);
      for(int i=0;i<count;i++) panel_signals[i]=rows[i];
   }
   panel_signals_revision=revision;
   panel_signals_written_at=written_at;
   return true;
}
