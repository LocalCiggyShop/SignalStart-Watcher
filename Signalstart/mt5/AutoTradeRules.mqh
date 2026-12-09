#ifndef SIGNALSTART_AUTO_TRADE_RULES
#define SIGNALSTART_AUTO_TRADE_RULES
const int MAX_ESTIMATE_UPDATE_SECONDS=30;
const int MAX_ESTIMATE_FOLLOW_UP_SECONDS=3600;
const int SOURCE_REFRESH_GRACE_SECONDS=30;
const int SCHEDULE_CHECK_SECONDS=5;

long ReceiverDelayMs(const long now,const long next_poll_at,const int fallback_seconds)
{
   const long deadline=next_poll_at+(long)SOURCE_REFRESH_GRACE_SECONDS*1000;
   if(next_poll_at>0 && deadline>now) return deadline-now;
   return (long)fallback_seconds*1000;
}


bool EstimateUpdateSecondsValid(const int seconds)
{
   return seconds>=1 && seconds<=MAX_ESTIMATE_UPDATE_SECONDS;
}

bool EstimateFollowUpSecondsValid(const int seconds)
{
   return seconds>=1 && seconds<=MAX_ESTIMATE_FOLLOW_UP_SECONDS;
}

int BridgeTimerDelaySeconds(const long now,const long receiver_due,const long estimate_due)
{
   const long next=estimate_due>0 && estimate_due<receiver_due ? estimate_due : receiver_due;
   return next>now ? (int)((next-now+999)/1000) : 1;
}

int EffectiveTradeIndex(const int default_index,const int signal_index)
{
   return signal_index<0 ? default_index : signal_index;
}

bool TradeIndexAllows(const long source_index,const int threshold)
{
   return threshold==0 || source_index>=threshold;
}

bool CopyVolumeComplete(const double filled,const double requested)
{
   return filled>0 && requested>0 && filled+0.00000001>=requested;
}

bool SourceVolumeValid(const double lots,const double minimum,const double maximum,const double step)
{
   return lots>0 && step>0 && lots>=minimum && lots<=maximum && MathAbs(lots/step-MathRound(lots/step))<0.000001;
}
bool SourceStopsValid(const int side,const double bid,const double ask,const double sl,const double tp,const double distance)
{
   if((side!=1 && side!=-1) || bid<=0 || ask<bid || sl<0 || tp<0 || distance<0) return false;
   // Zero explicitly means the provider has no stop/target. Hidden fields never reach this function.
   if(side>0) return (sl==0 || (sl<bid && bid-sl>=distance)) && (tp==0 || (tp>bid && tp-bid>=distance));
   return (sl==0 || (sl>ask && sl-ask>=distance)) && (tp==0 || (tp<ask && ask-tp>=distance));
}

bool EstimateOrderFresh(const long enabled_at,const long opened_at,const long confirmed_at,
                        const long last_source_at,const long now)
{
   return enabled_at>0 && opened_at>=enabled_at && confirmed_at>=opened_at &&
      last_source_at>=confirmed_at && last_source_at<=now && now-confirmed_at<30000;
}

double StopPriceFromPoints(const double entry,const double offset,const double tick_size)
{
   if(tick_size<=0 || !MathIsValidNumber(entry) || !MathIsValidNumber(offset) || !MathIsValidNumber(tick_size)) return 0;
   const double ticks=(entry+offset)/tick_size;
   return tick_size*(offset>0 ? MathCeil(ticks-0.00000001) : MathFloor(ticks+0.00000001));
}

double EstimatedStopPrice(const int side,const double entry,const int points,const double point,const double tick_size)
{
   return points==0 ? 0 : StopPriceFromPoints(entry,-side*points*point,tick_size);
}

double MidpointTakeProfit(const int side,const double bid,const double ask,const double basket_pl,
                          const double tick_size,const double profit_per_tick)
{
   if((side!=1 && side!=-1) || bid<=0 || ask<bid || basket_pl>=0 || tick_size<=0 || profit_per_tick<=0 ||
      !MathIsValidNumber(basket_pl) || !MathIsValidNumber(profit_per_tick)) return 0;
   const double exit_quote=side>0 ? bid : ask;
   const double target_ticks=exit_quote/tick_size + side*(-basket_pl/2)/profit_per_tick;
   const double tp=tick_size*(side>0 ? MathCeil(target_ticks-0.00000001) : MathFloor(target_ticks+0.00000001));
   if(!MathIsValidNumber(tp) || tp<=0 || (side>0 ? tp<=ask : tp>=bid)) return 0;
   return tp;
}
#endif
