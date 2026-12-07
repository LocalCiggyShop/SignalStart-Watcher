#ifndef SIGNALSTART_DIRECTION_ESTIMATOR
#define SIGNALSTART_DIRECTION_ESTIMATOR
// This estimates exposure, not a verified provider order direction.
class DirectionEstimator
{
private:
   bool have_sample;
   double previous_pl, previous_price;
   long previous_at;
   int direction, votes;
public:
   void Reset() { have_sample=false; direction=0; votes=0; previous_at=0; }
   int Votes() { return votes; }
   int Observe(const double pl, const double price, const long at,
               const double min_pl, const double min_price, const int max_gap_seconds,
               const int required_votes)
   {
      if(!have_sample || at-previous_at>(long)max_gap_seconds*1000)
      {
         Reset(); have_sample=true; previous_pl=pl; previous_price=price; previous_at=at;
         return 0;
      }
      if(at<=previous_at) return 0;
      const double pl_move=pl-previous_pl;
      if(MathAbs(pl_move)+min_pl*0.00000001<min_pl) return 0;
      const double price_move=price-previous_price;
      previous_pl=pl; previous_price=price; previous_at=at;
      if(MathAbs(price_move)+min_price*0.00000001<min_price) { direction=0; votes=0; return 0; }
      const int candidate=((pl_move>0)==(price_move>0)) ? 1 : -1;
      votes=(candidate==direction) ? votes+1 : 1;
      direction=candidate;
      return votes>=required_votes ? direction : 0;
   }
};

enum PaperDirectionEvent { PAPER_NONE, PAPER_OPENED, PAPER_ESTIMATED, PAPER_CLOSED, PAPER_INTERRUPTED };

class PaperDirectionCycle
{
private:
   bool armed;
   long last_source, opened, estimated, confirmed;
   int direction, candidate, votes, price_moves;
   double previous_pl, previous_bid, previous_ask;

   void ClearVotes()
   {
      candidate=0; votes=0; price_moves=0;
      direction=0; estimated=0; confirmed=0;
      previous_pl=0; previous_bid=0; previous_ask=0;
   }

public:
   void Reset() { armed=false; last_source=0; opened=0; estimated=0; direction=0; ClearVotes(); }
   long OpenedAt() { return opened; }
   long EstimatedAt() { return estimated; }
   long ConfirmedAt() { return confirmed; }
   long LastSourceAt() { return last_source; }
   int Direction() { return direction; }
   int Votes() { return votes; }
   bool Armed() { return armed; }

   PaperDirectionEvent Observe(const int count,const long source_at,const bool same_position,
                              const double pl,const double bid,const double ask,const double tick_size)
   {
      const bool was_open=opened>0;
      const bool gap=last_source>0 && source_at-last_source>30000;
      if(source_at<=0 || count<0 || count>1 || gap || (was_open && count==1 && !same_position))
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
      if(!was_open) opened=source_at;
      if(bid<=0 || ask<bid || tick_size<=0)
      {
         ClearVotes();
         return was_open ? PAPER_NONE : PAPER_OPENED;
      }
      if(previous_bid>0)
      {
         const double bid_move=bid-previous_bid,ask_move=ask-previous_ask;
         const double pl_move=pl-previous_pl;
         const double minimum=3*tick_size;
         const bool up=bid_move>=minimum && ask_move>=minimum;
         const bool down=bid_move<=-minimum && ask_move<=-minimum;
         if(!up && !down) return PAPER_NONE;
         if(MathAbs(pl_move)<0.01999999) return PAPER_NONE;
         const int vote=((pl_move>0)==up) ? 1 : -1;
         if(vote!=candidate)
         { votes=0; price_moves=0; direction=0; estimated=0; confirmed=0; candidate=vote; }
         votes++;
         price_moves|=up ? 1 : 2;
         if(votes>=3 && price_moves==3)
         {
            const bool new_estimate=direction==0;
            direction=vote;
            confirmed=source_at;
            if(new_estimate) estimated=source_at;
            previous_pl=pl; previous_bid=bid; previous_ask=ask;
            return new_estimate ? PAPER_ESTIMATED : PAPER_NONE;
         }
      }
      previous_pl=pl; previous_bid=bid; previous_ask=ask;
      return was_open ? PAPER_NONE : PAPER_OPENED;
   }
};
#endif
