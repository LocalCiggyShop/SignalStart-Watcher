const string trade_settings_file="panel-trade-settings.tsv";
const string signal_trade_indices_file="panel-signal-trade-indices.tsv";
const string signal_tp_points_file="panel-signal-tp-points.tsv";
const int MAX_SIGNAL_OVERRIDES=4000;
const int MAX_SYMBOL_MAP_LENGTH=2048;
#define MAX_SYMBOL_MAPPINGS 64
int trade_index=0,take_profit_points=0;
double fixed_lots=0;
string symbol_map="",map_sources[],map_targets[];

bool ReadPanelWholeNumber(const string value,int &result)
{
   if(StringLen(value)>10 || !CopyNumberField(value)) return false;
   const long number=StringToInteger(value);
   if(number<0 || number>2147483647) return false;
   result=(int)number;
   return true;
}

struct SignalSetting
{
   string signal_id;
   int value;
};

SignalSetting signal_trade_index_settings[],signal_tp_points_settings[];

int FindSignalSetting(const SignalSetting &settings[],const string signal_id)
{
   for(int i=0;i<ArraySize(settings);i++)
      if(settings[i].signal_id==signal_id) return i;
   return -1;
}

int SignalSettingOverride(const SignalSetting &settings[],const string signal_id)
{
   const int index=FindSignalSetting(settings,signal_id);
   return index<0 ? -1 : settings[index].value;
}

int SignalTradeIndex(const string signal_id)
{
   return EffectiveTradeIndex(trade_index,SignalSettingOverride(signal_trade_index_settings,signal_id));
}

int SignalTakeProfitPoints(const string signal_id)
{
   const int points=SignalSettingOverride(signal_tp_points_settings,signal_id);
   return points<0 ? take_profit_points : points;
}

bool LoadSignalSettings(const string filename,const string format,SignalSetting &saved[])
{
   const string path="SignalStartBridge\\"+filename;
   if(!FileIsExist(path))
   {
      ArrayFree(saved);
      return true;
   }
   const int file=FileOpen(path,FILE_READ|FILE_TXT|FILE_ANSI|FILE_SHARE_READ,0,CP_UTF8);
   if(file==INVALID_HANDLE) return false;
   if(FileSize(file)>192000 || FileReadString(file)!=ReceiverIdentity()+"\t"+format)
   { FileClose(file); return false; }

   SignalSetting settings[];
   string fields[];
   bool complete=false;
   while(!FileIsEnding(file))
   {
      const string line=FileReadString(file);
      if(line=="END") { complete=FileIsEnding(file); break; }
      const int size=ArraySize(settings);
      int value=0;
      if(size>=MAX_SIGNAL_OVERRIDES ||
         StringSplit(line,'\t',fields)!=2 || StringLen(fields[0])>19 || !CopyNumberField(fields[0]) ||
         !ReadPanelWholeNumber(fields[1],value) || FindSignalSetting(settings,fields[0])>=0 ||
         ArrayResize(settings,size+1,32)!=size+1) break;
      settings[size].signal_id=fields[0];
      settings[size].value=value;
   }
   FileClose(file);
   return complete && ArraySwap(saved,settings);
}

bool SaveSignalSetting(const string filename,const string format,SignalSetting &saved[],const string signal_id,const int value)
{
   if(SignalSettingOverride(saved,signal_id)==value) return true;
   const int index=FindSignalSetting(saved,signal_id);
   SignalSetting settings[];
   const int size=ArraySize(saved);
   if(ArrayResize(settings,size)!=size) return false;
   for(int i=0;i<size;i++) settings[i]=saved[i];
   if(value<0)
   {
      if(!ArrayRemove(settings,index,1)) return false;
   }
   else if(index>=0) settings[index].value=value;
   else
   {
      if(size>=MAX_SIGNAL_OVERRIDES || ArrayResize(settings,size+1)!=size+1) return false;
      settings[size].signal_id=signal_id;
      settings[size].value=value;
   }

   string data=ReceiverIdentity()+"\t"+format+"\r\n";
   for(int i=0;i<ArraySize(settings);i++)
      data+=settings[i].signal_id+"\t"+(string)settings[i].value+"\r\n";
   const bool exists=FileIsExist("SignalStartBridge\\"+filename);
   return WriteBridgeFile(filename,data+"END\r\n",exists) && ArraySwap(saved,settings);
}

bool ReadPanelLots(string value,double &result)
{
   StringTrimLeft(value);
   StringTrimRight(value);
   if(value=="") return false;
   if(StringGetCharacter(value,0)=='.') value="0"+value;
   if(!CopyNumberField(value,true)) return false;
   result=StringToDouble(value);
   return MathIsValidNumber(result) && result>=0;
}

string PanelLotsText(const double lots)
{
   string text=DoubleToString(lots,8);
   while(StringGetCharacter(text,StringLen(text)-1)=='0') text=StringSubstr(text,0,StringLen(text)-1);
   if(StringGetCharacter(text,StringLen(text)-1)=='.') text=StringSubstr(text,0,StringLen(text)-1);
   return text;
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
   double loaded_lots=0;
   if(!FileIsExist(path))
   {
      trade_index=0;
      take_profit_points=0;
      fixed_lots=0;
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
   const bool includes_lots=identity==expected+"3";
   const bool includes_tp=includes_lots || identity==expected+"2";
   const string points=includes_tp ? FileReadString(file) : "0";
   const string lots=includes_lots ? FileReadString(file) : "";
   const bool complete=FileReadString(file)=="END" && FileIsEnding(file);
   FileClose(file);
   int loaded_index=0,loaded_points=0;
   string sources[],targets[];
   if(!complete || (!includes_tp && identity!=expected+"1") ||
      !ReadPanelWholeNumber(index,loaded_index) || !ReadPanelWholeNumber(points,loaded_points) ||
      (includes_lots && !ReadPanelLots(lots,loaded_lots)) ||
      !ParseSymbolMap(map,sources,targets)) return false;
   trade_index=loaded_index;
   take_profit_points=loaded_points;
   fixed_lots=loaded_lots;
   symbol_map=map;
   ArraySwap(map_sources,sources);
   ArraySwap(map_targets,targets);
   return true;
}

bool SaveTradeSettings(const int index,const string map,const int points,const double lots)
{
   const string data=ReceiverIdentity()+"\tPANEL3\r\n"+(string)index+"\r\n"+map+"\r\n"+(string)points+
      "\r\n"+PanelLotsText(lots)+"\r\nEND\r\n";
   return WriteBridgeFile(trade_settings_file,data,FileIsExist("SignalStartBridge\\"+trade_settings_file));
}
