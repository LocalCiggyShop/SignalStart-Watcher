#include <cassert>
#include <cmath>
#include <cstdint>
#include <cstdio>
// Compile the actual MQL headers using their shared C++ syntax, with MQL's 64-bit long.
#define MathAbs std::abs
#define MathRound std::round
#define MathCeil std::ceil
#define MathFloor std::floor
#define MathIsValidNumber std::isfinite
#define long int64_t
#include "../mt5/DirectionEstimator.mqh"
#include "../mt5/SignalCycle.mqh"
#include "../mt5/AutoTradeRules.mqh"
#undef long

int main() {
    DirectionEstimator estimate;
    estimate.Reset();
    assert(estimate.Observe(-10,100,1000,.01,.1,30,2)==0);
    assert(estimate.Observe(-8,101,2000,.01,.1,30,2)==0);
    assert(estimate.Observe(-7,102,3000,.01,.1,30,2)==1);
    estimate.Reset();
    assert(estimate.Observe(-10,100,1000,.01,.1,30,2)==0);
    assert(estimate.Observe(-8,99,2000,.01,.1,30,2)==0);
    assert(estimate.Observe(-7,98,3000,.01,.1,30,2)==-1);
    // A conflicting direction starts a fresh confirmation sequence.
    assert(estimate.Observe(-6,99,4000,.01,.1,30,2)==0);
    assert(estimate.Votes()==1);
    // A gap, tiny price move or non-increasing timestamp cannot confirm a trade.
    assert(estimate.Observe(-5,100,35000,.01,.1,30,2)==0);
    assert(estimate.Observe(-4,100.001,36000,.01,.1,30,2)==0);
    assert(estimate.Observe(-3,101,35000,.01,.1,30,2)==0);
    assert(estimate.Votes()==0);
    estimate.Reset();
    assert(estimate.Observe(.03,1.10000,1000,.01,.00002,30,1)==0);
    assert(estimate.Observe(.04,1.10002,2000,.01,.00002,30,1)==1); // Decimal boundary tolerance.

    SignalCycle cycle; cycle.Reset();
    cycle.Observe(-10,1); assert(!cycle.CanEnter()); // Starting mid-trade isn't an entry.
    cycle.Observe(0,0); assert(!cycle.Active());
    cycle.Observe(-10,1); assert(cycle.CanEnter());
    cycle.MarkAttempted(); assert(!cycle.CanEnter());
    cycle.Observe(0,1); cycle.Observe(10,1); assert(!cycle.CanEnter()); // Break-even doesn't rearm.
    cycle.Observe(0,0); cycle.Observe(-10,2); assert(cycle.Blocked());
    cycle.Observe(-5,1); assert(!cycle.CanEnter()); // Reducing a basket doesn't make it trustworthy.
    cycle.Observe(0,0); cycle.Observe(0,3); cycle.Observe(-5,1); assert(!cycle.CanEnter());
    cycle.Observe(0,0); cycle.Observe(-5,-1); assert(!cycle.CanEnter()); // Hidden count blocks entry.
    cycle.Observe(0,0); cycle.Observe(5,1); assert(cycle.CanEnter());
    cycle.Reset(); cycle.Observe(6,1); assert(!cycle.CanEnter()); // Stale/disconnected feed must rearm.
    assert(SourceVolumeValid(.1,.01,100,.01));
    assert(!CopyVolumeComplete(.04,.1));
    assert(CopyVolumeComplete(.04+.06,.1));
    assert(!CopyVolumeComplete(0,.1));
    assert(!SourceVolumeValid(.015,.01,100,.01));
    assert(!SourceVolumeValid(0,.01,100,.01));
    assert(!SourceVolumeValid(101,.01,100,.01));
    assert(SourceStopsValid(1,100,100.5,0,0,1)); // No mandatory SL or TP.
    assert(SourceStopsValid(-1,100,100.5,0,0,1));
    assert(SourceStopsValid(1,100,100.5,98,103,1));
    assert(SourceStopsValid(-1,100,100.5,103,98,1));
    assert(!SourceStopsValid(1,100,100.5,101,0,0));
    assert(!SourceStopsValid(-1,100,100.5,0,102,0));

    // Three current positions worth $0.30 per tick need nine ticks to recover at least $2.50.
    assert(MathAbs(MidpointTakeProfit(1,100,100.02,-5,.01,.30)-100.09)<1e-9);
    assert(MathAbs(MidpointTakeProfit(-1,100,100.02,-5,.01,.30)-99.93)<1e-9);
    // Higher basket volume shortens the move when each tick is worth more.
    assert(MathAbs(MidpointTakeProfit(1,100,100.02,-5,.01,.60)-100.05)<1e-9);
    assert(MidpointTakeProfit(1,100,100.02,-.30,.01,.30)==0); // Target inside the spread.
    assert(MidpointTakeProfit(1,100,100.02,5,.01,.30)==0);
    assert(MidpointTakeProfit(-1,100,100.02,-5,.01,0)==0);

    PaperDirectionCycle paper;
    paper.Reset();
    assert(paper.Observe(1,5000,false,-4,100,100.02,.01)==PAPER_NONE);
    assert(paper.OpenedAt()==0);
    assert(paper.Observe(0,10000,false,0,0,0,.01)==PAPER_NONE);
    assert(paper.Observe(1,15000,false,-4,100,100.02,.01)==PAPER_OPENED);
    assert(paper.Observe(1,20000,true,-3,101,101.02,.01)==PAPER_NONE);
    assert(paper.Observe(1,25000,true,-2,102,102.02,.01)==PAPER_NONE);
    assert(paper.Observe(1,30000,true,-1,103,103.02,.01)==PAPER_NONE); // One-way market.
    assert(paper.Observe(1,35000,true,-2,102,102.02,.01)==PAPER_ESTIMATED);
    assert(paper.Direction()==1);
    assert(paper.Observe(0,40000,false,0,0,0,.01)==PAPER_CLOSED);
    assert(paper.Armed() && paper.Direction()==0);

    assert(paper.Observe(1,45000,false,-4,100,100.02,.01)==PAPER_OPENED);
    assert(paper.Observe(1,50000,true,-5,101,101.02,.01)==PAPER_NONE);
    assert(paper.Observe(1,55000,true,-6,102,102.02,.01)==PAPER_NONE);
    assert(paper.Observe(1,60000,true,-5,101,101.02,.01)==PAPER_ESTIMATED);
    assert(paper.Direction()==-1);
    assert(paper.ConfirmedAt()==60000);
    assert(paper.Observe(1,62500,true,-4,102,102.02,.01)==PAPER_NONE); // Contradictory evidence cancels eligibility.
    assert(paper.Direction()==0 && paper.ConfirmedAt()==0);
    assert(paper.Observe(2,65000,false,-4,100,100.02,.01)==PAPER_INTERRUPTED);
    assert(paper.Observe(1,70000,false,-4,100,100.02,.01)==PAPER_NONE);
    assert(paper.OpenedAt()==0 && paper.Direction()==0);

    paper.Observe(0,75000,false,0,0,0,.01);
    paper.Observe(1,80000,false,-4,100,100.02,.01);
    assert(paper.Observe(1,85000,true,-3,101,100.02,.01)==PAPER_NONE); // Invalid alternate quote.
    assert(paper.Votes()==0);
    assert(paper.Observe(1,90000,true,-3,101,101.02,.01)==PAPER_NONE);
    assert(paper.Observe(1,95000,false,-2,102,102.02,.01)==PAPER_INTERRUPTED);
    assert(!paper.Armed());
    paper.Observe(0,100000,false,0,0,0,.01);
    assert(paper.Observe(1,131000,false,-3,101,101.02,.01)==PAPER_NONE);
    assert(paper.OpenedAt()==0); // An old flat sample cannot arm a new estimate.
    assert(EstimateOrderFresh(1000,2000,14000,17000,19000));
    assert(!EstimateOrderFresh(0,2000,14000,17000,19000)); // Trading permission or the chart switch is off.
    assert(!EstimateOrderFresh(3000,2000,14000,17000,19000)); // Opened before arming.
    assert(!EstimateOrderFresh(1000,2000,14000,45000,45000)); // Recent observations with stale confirmation.
    assert(!EstimateOrderFresh(1000,2000,14000,17000,16999)); // Future source timestamp.
    assert(MathAbs(StopPriceFromPoints(100.03,-0.25,0.05)-99.75)<1e-9);
    assert(MathAbs(StopPriceFromPoints(100.03,0.25,0.05)-100.30)<1e-9);
    std::puts("MT5 direction and trade-cycle logic: all assertions passed.");
}
