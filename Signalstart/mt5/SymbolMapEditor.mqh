#define SYMBOL_MAP_ROWS 4
// Leave one character unused so a truncated paste can be detected before saving.
const int SYMBOL_MAP_ROW_LIMIT=62;
// A valid mapping needs at most two rows, even when it cannot fit on the current row.
#define SYMBOL_MAP_PAGES ((2*MAX_SYMBOL_MAPPINGS+SYMBOL_MAP_ROWS-1)/SYMBOL_MAP_ROWS)
const string symbol_map_hint="Separate source=broker pairs with semicolons. Use the arrows for more rows. For a long pair, end a row with source= and enter the broker symbol on the next row. Apply saves all pages.";
const string symbol_map_row_error="Use up to 62 characters per Symbol Map row.";
string symbol_map_rows[SYMBOL_MAP_PAGES*SYMBOL_MAP_ROWS];
int symbol_map_page=0,symbol_map_page_count=1;

string SymbolMapRowName(const int row)
{
   return "symbol_map_"+(string)row;
}

void ShowSymbolMapPage()
{
   if(panel_width<=0) return;
   for(int i=0;i<SYMBOL_MAP_ROWS;i++)
      ObjectSetString(0,prefix+SymbolMapRowName(i),OBJPROP_TEXT,symbol_map_rows[symbol_map_page*SYMBOL_MAP_ROWS+i]);
   panel_changed=true;
}

void ResetSymbolMapEditor()
{
   for(int i=0;i<ArraySize(symbol_map_rows);i++) symbol_map_rows[i]="";
   int row=0;
   for(int i=0;i<ArraySize(map_sources);i++)
   {
      const string pair=map_sources[i]+"="+map_targets[i];
      const bool split=StringLen(pair)>SYMBOL_MAP_ROW_LIMIT;
      const string first=split ? map_sources[i]+"=" : pair;
      const int used=StringLen(symbol_map_rows[row]);
      if(used+(used>0 ? 1 : 0)+StringLen(first)>SYMBOL_MAP_ROW_LIMIT) row++;
      if(symbol_map_rows[row]!="") symbol_map_rows[row]+=";";
      symbol_map_rows[row]+=first;
      if(split) symbol_map_rows[++row]=map_targets[i];
   }
   symbol_map_page_count=row/SYMBOL_MAP_ROWS+1;
   if(symbol_map_page>=symbol_map_page_count) symbol_map_page=symbol_map_page_count-1;
   ShowSymbolMapPage();
}

bool CaptureSymbolMapPage()
{
   string drafts[SYMBOL_MAP_ROWS];
   for(int i=0;i<SYMBOL_MAP_ROWS;i++)
   {
      if(!ObjectGetString(0,prefix+SymbolMapRowName(i),OBJPROP_TEXT,0,drafts[i]) || StringLen(drafts[i])>SYMBOL_MAP_ROW_LIMIT)
         return false;
      StringTrimLeft(drafts[i]);
      StringTrimRight(drafts[i]);
   }
   for(int i=0;i<SYMBOL_MAP_ROWS;i++) symbol_map_rows[symbol_map_page*SYMBOL_MAP_ROWS+i]=drafts[i];
   return true;
}

bool ChangeSymbolMapPage(const int page)
{
   if(page<0 || page>=SYMBOL_MAP_PAGES) return true;
   if(!CaptureSymbolMapPage()) return false;
   symbol_map_page=page;
   if(page>=symbol_map_page_count) symbol_map_page_count=page+1;
   ShowSymbolMapPage();
   return true;
}

bool ReadEditedSymbolMap(string &map)
{
   if(!CaptureSymbolMapPage()) return false;
   map="";
   for(int i=0;i<symbol_map_page_count*SYMBOL_MAP_ROWS;i++)
   {
      const string row=symbol_map_rows[i];
      if(row=="") continue;
      if(map!="")
      {
         const string end=StringSubstr(map,StringLen(map)-1);
         if(end!="=" && end!=";" && StringSubstr(row,0,1)!=";") map+=";";
      }
      map+=row;
   }
   return true;
}
