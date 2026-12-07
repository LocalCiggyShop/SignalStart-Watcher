#define SYMBOL_MAP_ROWS 2
// Leave one character unused so a truncated paste can be detected before saving.
const int SYMBOL_MAP_ROW_LIMIT=62;
const string symbol_map_hint="Separate source=broker pairs with semicolons. For a long pair, put source= on the first row and the broker symbol on the second.";
const string symbol_map_extra_hint="Mappings that exceed these two rows were saved previously. They stay active and are kept when you apply changes.";
const string symbol_map_row_error="Use up to 62 characters per Symbol Map row.";
string symbol_map_rows[SYMBOL_MAP_ROWS];
string symbol_map_overflow="";

string SymbolMapRowName(const int row)
{
   return "symbol_map_"+(string)row;
}

void ResetSymbolMapEditor()
{
   symbol_map_rows[0]="";
   symbol_map_rows[1]="";
   symbol_map_overflow="";
   int row=0;
   for(int i=0;i<ArraySize(map_sources);i++)
   {
      const string pair=map_sources[i]+"="+map_targets[i];
      const string separator=symbol_map_rows[row]=="" ? "" : ";";
      if(symbol_map_overflow=="" && StringLen(symbol_map_rows[row]+separator+pair)<=SYMBOL_MAP_ROW_LIMIT)
         symbol_map_rows[row]+=separator+pair;
      else if(symbol_map_overflow=="" && row==0 && StringLen(pair)<=SYMBOL_MAP_ROW_LIMIT)
         symbol_map_rows[++row]=pair;
      else if(symbol_map_overflow=="" && row==0 && StringLen(symbol_map_rows[0]+separator+map_sources[i]+"=")<=SYMBOL_MAP_ROW_LIMIT)
      {
         symbol_map_rows[0]+=separator+map_sources[i]+"=";
         symbol_map_rows[++row]=map_targets[i];
      }
      else
      {
         if(symbol_map_overflow!="") symbol_map_overflow+=";";
         symbol_map_overflow+=pair;
      }
   }
   if(panel_width<=0) return;
   for(int i=0;i<SYMBOL_MAP_ROWS;i++)
      ObjectSetString(0,prefix+SymbolMapRowName(i),OBJPROP_TEXT,symbol_map_rows[i]);
   panel_changed=true;
}

bool ReadEditedSymbolMap(string &map)
{
   string rows[SYMBOL_MAP_ROWS];
   for(int i=0;i<SYMBOL_MAP_ROWS;i++)
   {
      if(!ObjectGetString(0,prefix+SymbolMapRowName(i),OBJPROP_TEXT,0,rows[i]) || StringLen(rows[i])>SYMBOL_MAP_ROW_LIMIT)
         return false;
      StringTrimLeft(rows[i]);
      StringTrimRight(rows[i]);
   }
   map=rows[0];
   if(rows[0]!="" && rows[1]!="")
   {
      const string end=StringSubstr(rows[0],StringLen(rows[0])-1);
      if(end!="=" && end!=";" && StringSubstr(rows[1],0,1)!=";") map+=";";
   }
   map+=rows[1];
   if(symbol_map_overflow!="")
   {
      if(map!="") map+=";";
      map+=symbol_map_overflow;
   }
   return true;
}
