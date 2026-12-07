const string trade_settings_file="panel-trade-settings.tsv";
const int MAX_SYMBOL_MAP_LENGTH=2048,MAX_SYMBOL_MAPPINGS=64;
int trade_index=0,take_profit_points=0;
string symbol_map="",map_sources[],map_targets[];

bool ReadPanelWholeNumber(const string value,int &result)
{
   if(StringLen(value)>10 || !CopyNumberField(value)) return false;
   const long number=StringToInteger(value);
   if(number<0 || number>2147483647) return false;
   result=(int)number;
   return true;
}

bool TradeIndexAllows(const long source_index)
{
   return trade_index==0 || source_index>=trade_index;
}

bool ValidMapSymbol(const string symbol)
{
   const int length=StringLen(symbol);
   if(length==0 || length>40) return false;
   const string allowed="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._#& +-";
   for(int i=0;i<length;i++)
      if(StringFind(allowed,StringSubstr(symbol,i,1))<0) return false;
   return true;
}

bool ParseSymbolMap(string map,string &sources[],string &targets[])
{
   ArrayResize(sources,0);
   ArrayResize(targets,0);
   StringTrimLeft(map);
   StringTrimRight(map);
   if(map=="") return true;
   if(StringLen(map)>MAX_SYMBOL_MAP_LENGTH || StringSubstr(map,0,1)==";" || StringSubstr(map,StringLen(map)-1)==";") return false;
   string entries[],pair[];
   const int size=StringSplit(map,';',entries);
   if(size<1 || size>MAX_SYMBOL_MAPPINGS) return false;
   ArrayResize(sources,size);
   ArrayResize(targets,size);
   for(int i=0;i<size;i++)
   {
      if(StringSplit(entries[i],'=',pair)!=2) return false;
      for(int j=0;j<2;j++) { StringTrimLeft(pair[j]); StringTrimRight(pair[j]); }
      if(!ValidMapSymbol(pair[0]) || !ValidMapSymbol(pair[1])) return false;
      StringToUpper(pair[0]);
      for(int j=0;j<i;j++) if(sources[j]==pair[0]) return false;
      sources[i]=pair[0];
      targets[i]=pair[1];
   }
   return true;
}

string MappedSymbol(string source)
{
   StringToUpper(source);
   for(int i=0;i<ArraySize(map_sources);i++)
      if(map_sources[i]==source) return map_targets[i];
   return "";
}

bool LoadTradeSettings()
{
   const string path="SignalStartBridge\\"+trade_settings_file;
   if(!FileIsExist(path))
   {
      trade_index=0;
      take_profit_points=0;
      symbol_map="";
      ArrayResize(map_sources,0);
      ArrayResize(map_targets,0);
      return true;
   }
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   if(FileSize(file)>4096) { FileClose(file); return false; }
   const string identity=FileReadString(file),index=FileReadString(file),map=FileReadString(file);
   const string expected=ReceiverIdentity()+"\tPANEL";
   const bool includes_tp=identity==expected+"2";
   const string points=includes_tp ? FileReadString(file) : "0";
   const bool complete=FileReadString(file)=="END" && FileIsEnding(file);
   FileClose(file);
   int loaded_index=0,loaded_points=0;
   string sources[],targets[];
   if(!complete || (!includes_tp && identity!=expected+"1") ||
      !ReadPanelWholeNumber(index,loaded_index) || !ReadPanelWholeNumber(points,loaded_points) ||
      !ParseSymbolMap(map,sources,targets)) return false;
   trade_index=loaded_index;
   take_profit_points=loaded_points;
   symbol_map=map;
   ArraySwap(map_sources,sources);
   ArraySwap(map_targets,targets);
   return true;
}

bool SaveTradeSettings(const int index,const string map,const int points)
{
   const string data=ReceiverIdentity()+"\tPANEL2\r\n"+(string)index+"\r\n"+map+"\r\n"+(string)points+"\r\nEND\r\n";
   return WriteBridgeFile(trade_settings_file,data,FileIsExist("SignalStartBridge\\"+trade_settings_file));
}
