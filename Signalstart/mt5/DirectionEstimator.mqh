#ifndef SIGNALSTART_DIRECTION_ESTIMATOR
#define SIGNALSTART_DIRECTION_ESTIMATOR
enum PaperDirectionEvent { PAPER_NONE, PAPER_OPENED, PAPER_ESTIMATED, PAPER_PANEL_DIRECTION, PAPER_CLOSED, PAPER_INTERRUPTED };
const long DirectionSampleFreshMs=30000;
const long DirectionQuotePreferredAgeMs=3000;
const long DirectionQuoteMaxAgeMs=8000;

double DirectionQuoteMidpoint(const long age,const double bid,const double ask)
{
   return age>=0 && age<=DirectionQuoteMaxAgeMs && bid>0 && ask>=bid ? (bid+ask)/2 : 0;
}

bool PolledOpeningWithinFollowUp(const long source_at,const long checked_at,const long follow_up_ms)
{
   return source_at>0 && checked_at-source_at<=follow_up_ms;
}

int DirectionFromMoves(const double previous_pl,const double pl,const double previous_price,const double price)
{
   const double pl_move=pl-previous_pl,price_move=price-previous_price;
   if(!(previous_price>0 && price>0) || pl_move==0 || price_move==0) return 0;
   return (pl_move>0)==(price_move>0) ? 1 : -1;
}

int DirectionFromAgreement(const int previous_comparison,const int comparison)
{
   return previous_comparison==comparison ? comparison : 0;
}

bool PanelBiasMatchesOpening(const int panel_count,const int opening_count,
                             const long panel_at,const long opening_at,const int previous_count=-1)
{
   const int required=previous_count>=0 ? previous_count : opening_count-1;
   return panel_count>0 && panel_count==required && opening_count>panel_count && panel_at>0 && panel_at<opening_at;
}

bool PanelDirectionRestartAllowed(const int interval_seconds,const long detached_at,const long attached_at)
{
   const long window=(long)(interval_seconds/120)*60000;
   return window>0 && detached_at>0 && attached_at>=detached_at && attached_at-detached_at<=window;
}

class PaperDirectionCycle
{
private:
   bool armed,polled;
   long last_source,opened,confirmed,order_confirmed,follow_up_ms;
   int direction,order_side,opening_count,previous_comparison;
   double previous_pl,previous_price;

public:
   void Reset()
   {
      armed=false; polled=false; last_source=0; opened=0; confirmed=0; direction=0; opening_count=1;
      order_confirmed=0; order_side=0;
      previous_pl=0; previous_price=0; previous_comparison=0; follow_up_ms=0;
   }
   void ArmObservedOpening(const int count,const long window_ms)
   {
      Reset();
      opening_count=count;
      follow_up_ms=window_ms;
      armed=true;
      polled=true;
   }
   long OpenedAt() { return opened; }
   long ConfirmedAt() { return confirmed; }
   long OrderConfirmedAt() { return order_confirmed; }
   int OrderSide() { return order_side; }
   long LastSourceAt() { return last_source; }
   int OpeningCount() { return opened>0 ? opening_count : 0; }
   int Direction() { return direction; }
   bool Armed() { return armed; }
   bool UsedPanelDirection() { return opened>0 && confirmed==opened; }
   bool PolledOpening() { return polled && opened>0; }
   bool Monitoring(const long now)
   {
      return opened>0 && (polled ? now-opened<=follow_up_ms : now-last_source<=DirectionSampleFreshMs);
   }
   bool PendingPolledOpening(const long now)
   {
      return polled && direction==0 && Monitoring(now);
   }
   double LastPrice() { return previous_price; }
   double LastPL() { return previous_pl; }

   PaperDirectionEvent Observe(const int count,const long source_at,const bool same_position,
                              const double pl,const double price,const bool comparison_fresh=true,const int panel_side=0)
   {
      const bool was_open=opened>0;
      const bool gap=last_source>0 && source_at-last_source>DirectionSampleFreshMs;
      const bool fresh_poll=polled && Monitoring(source_at) && count==opening_count && same_position;
      const bool expired_poll=polled && was_open && direction==0 && source_at-opened>follow_up_ms;
      if(source_at<=0 || count<0 || count>opening_count || (gap && !fresh_poll) || expired_poll ||
         (was_open && count>0 && (count!=opening_count || !same_position)))
      {
         Reset();
         if(count==0 && source_at>0 && MathAbs(pl)<0.005) { armed=true; last_source=source_at; }
         return was_open ? PAPER_INTERRUPTED : PAPER_NONE;
      }
      if(source_at<=last_source) return PAPER_NONE;
      if(count==0)
      {
         Reset();
         last_source=source_at;
         armed=MathAbs(pl)<0.005;
         return was_open ? PAPER_CLOSED : PAPER_NONE;
      }
      last_source=source_at;
      if(!armed) return PAPER_NONE;
      if(!was_open)
      {
         opened=source_at;
         if(comparison_fresh && (panel_side==1 || panel_side==-1))
         {
            direction=panel_side; order_side=panel_side;
            confirmed=source_at; order_confirmed=source_at;
            return PAPER_PANEL_DIRECTION;
         }
      }
      if(polled && (gap || !comparison_fresh))
      {
         previous_price=0;
         previous_comparison=0;
      }
      // A repeated page value confirms the trade is still open but adds no P/L movement.
      if(polled && comparison_fresh && previous_price>0 && pl==previous_pl) return PAPER_NONE;
      const int comparison=comparison_fresh ? DirectionFromMoves(previous_pl,pl,previous_price,price) : 0;
      const int agreed=DirectionFromAgreement(previous_comparison,comparison);
      previous_pl=pl; previous_price=comparison_fresh ? price : 0; previous_comparison=comparison;
      if(agreed!=0 && agreed!=direction)
      {
         // A reversal updates the signal direction without renewing this opening's order.
         order_side=direction==0 ? agreed : 0;
         if(order_side!=0) order_confirmed=source_at;
         direction=agreed;
         confirmed=source_at;
         return PAPER_ESTIMATED;
      }
      return was_open ? PAPER_NONE : PAPER_OPENED;
   }
};
#endif
