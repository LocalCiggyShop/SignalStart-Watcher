#include <cassert>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <initializer_list>
// Compile the actual MQL headers using their shared C++ syntax, with MQL's 64-bit long.
#define MathAbs std::abs
#define MathRound std::round
#define MathCeil std::ceil
#define MathFloor std::floor
#define MathIsValidNumber std::isfinite
#define MathSqrt std::sqrt
#define long int64_t
#include "../mt5/DirectionEstimator.mqh"
#include "../mt5/MixedDirectionEstimator.mqh"
#include "../mt5/SignalCycle.mqh"
#include "../mt5/AutoTradeRules.mqh"
#undef long

void TestMixedDirection() {
    MixedBaselineChanges baseline{};
    baseline.count=6;
    const double prices[][2]={{1,0},{0,-2},{-1,1},{2,1},{1,-2},{-1,-1}};
    for(int i=0;i<baseline.count;i++) {
        baseline.moves[i].price[0]=prices[i][0];
        baseline.moves[i].price[1]=prices[i][1];
        baseline.moves[i].pl=12*prices[i][0]-4*prices[i][1];
    }
    MixedDirectionModel model{};
    assert(FitMixedDirectionModel(baseline,2,model));
    assert(MathAbs(model.sensitivity[0]-12)<1e-10 && MathAbs(model.sensitivity[1]+4)<1e-10);
    MixedDirectionEvidence evidence;
    for(int side : {-1,1}) {
        evidence.Reset();
        for(int i=0;i<3;i++) {
            const double change=i==1 ? -0.10 : 0.15;
            MixedPriceMoves sample{{-0.2,0.3},-3.6+side*10*change};
            assert(evidence.Observe(sample,model,2,change,0.01)==(i==2 ? side : 0));
        }
    }
    evidence.Reset();
    const MixedPriceMoves explained{{1,0},12};
    assert(evidence.Observe(explained,model,2,0.1,0.01)==0);
    const MixedPriceMoves rises{{0,0},1};
    for(int i=0;i<8;i++) assert(evidence.Observe(rises,model,2,0.1,0.01)==0); // Needs both price directions.
    const MixedPriceMoves falls{{0,0},-10};
    assert(evidence.Observe(falls,model,2,-0.1,0.01)==0); // Inconsistent sensitivity breaks the streak.
    baseline.moves[5].pl+=20;
    assert(!FitMixedDirectionModel(baseline,2,model));
    baseline.moves[5].pl-=20;
    for(int i=0;i<baseline.count;i++) baseline.moves[i].price[1]=2*baseline.moves[i].price[0];
    assert(!FitMixedDirectionModel(baseline,2,model)); // The old exposures cannot be separated.
}

int main() {
    TestMixedDirection();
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
    assert(CheckSourceFloatingPL(true,0.01)==SOURCE_PL_IN_PROFIT);
    assert(CheckSourceFloatingPL(true,0)==SOURCE_PL_ALLOWS_COPY);
    assert(CheckSourceFloatingPL(true,-0.01)==SOURCE_PL_ALLOWS_COPY);
    assert(CheckSourceFloatingPL(false,-0.01)==SOURCE_PL_UNAVAILABLE);
    assert(CheckSourceFloatingPL(true,std::nan(""))==SOURCE_PL_UNAVAILABLE);
    assert(SourceStopsValid(1,100,100.5,0,0,1)); // No mandatory SL or TP.
    assert(SourceStopsValid(-1,100,100.5,0,0,1));
    assert(SourceStopsValid(1,100,100.5,98,103,1));
    assert(SourceStopsValid(-1,100,100.5,103,98,1));
    assert(!SourceStopsValid(1,100,100.5,101,0,0));
    assert(!SourceStopsValid(-1,100,100.5,0,102,0));

    assert(DirectionQuoteMidpoint(3000,1,1.5)==1.25);
    assert(DirectionQuoteMidpoint(8000,1,1.5)==1.25);
    assert(DirectionQuoteMidpoint(8001,1,1.5)==0);
    assert(DirectionQuoteMidpoint(-1,1,1.5)==0);
    assert(DirectionQuoteMidpoint(4000,1.5,1)==0);
    assert(DirectionFromMoves(-5,-2,1.25,1.26)==1);
    assert(DirectionFromMoves(-5,-2,1.26,1.25)==-1);
    assert(DirectionFromMoves(-2,-5,1.26,1.25)==1);
    assert(DirectionFromMoves(-5,-2,1.25,1.25)==0);
    assert(DirectionFromMoves(-5,-5,1.25,1.26)==0);
    assert(DirectionFromMoves(-5,-2,0,1.26)==0);
    assert(DirectionFromAgreement(0,1)==0);
    assert(DirectionFromAgreement(1,0)==0);
    assert(DirectionFromAgreement(1,-1)==0);
    assert(DirectionFromAgreement(1,1)==1);
    assert(DirectionFromAgreement(-1,-1)==-1);
    PaperDirectionCycle paper;
    paper.Reset();
    assert(paper.Observe(1,5000,false,10,2000)==PAPER_NONE);
    assert(paper.OpenedAt()==0);
    assert(paper.Observe(0,10000,false,0,0)==PAPER_NONE);
    assert(paper.Observe(1,15000,false,10,2000)==PAPER_OPENED);
    assert(paper.LastPL()==10 && paper.LastPrice()==2000);
    assert(paper.Observe(1,15000,true,11,2001)==PAPER_NONE); // Same provider update.
    assert(paper.Observe(1,16000,true,11,2001)==PAPER_NONE);
    assert(paper.Direction()==0 && paper.ConfirmedAt()==0);
    assert(paper.Observe(1,17000,true,12,2002)==PAPER_ESTIMATED);
    assert(paper.Direction()==1 && paper.ConfirmedAt()==17000);
    assert(paper.Observe(1,17500,true,13,1999)==PAPER_NONE);
    assert(paper.Direction()==1 && paper.ConfirmedAt()==17000); // One opposing comparison keeps Buy.
    assert(paper.Observe(1,17600,true,14,1998)==PAPER_ESTIMATED);
    assert(paper.Direction()==-1 && paper.ConfirmedAt()==17600);
    assert(paper.OrderSide()==0 && paper.OrderConfirmedAt()==17000); // A reversal cannot submit the opening again.
    assert(paper.Observe(0,18000,false,0,0)==PAPER_CLOSED);
    assert(paper.Armed() && paper.Direction()==0);

    assert(paper.Observe(1,20000,false,10,2000)==PAPER_OPENED);
    assert(paper.Observe(1,21000,true,10,2001)==PAPER_NONE); // Only price changed.
    assert(paper.Observe(1,22000,true,11,2001)==PAPER_NONE); // Only P/L changed.
    assert(paper.Observe(1,23000,true,12,2000)==PAPER_NONE);
    assert(paper.Observe(1,24000,true,13,1999)==PAPER_ESTIMATED);
    assert(paper.Direction()==-1 && paper.ConfirmedAt()==24000);
    assert(paper.Observe(2,25000,false,13,2001)==PAPER_INTERRUPTED);
    assert(paper.Observe(1,26000,false,13,2002)==PAPER_NONE);
    assert(paper.OpenedAt()==0 && paper.Direction()==0);

    paper.Observe(0,30000,false,0,0);
    paper.Observe(1,31000,false,10,2000);
    assert(paper.Observe(1,32000,true,11,0)==PAPER_NONE); // Missing quote invalidates the pair.
    assert(paper.Observe(1,33000,true,12,2001)==PAPER_NONE);
    assert(paper.Observe(1,34000,false,13,2002)==PAPER_INTERRUPTED); // Replacement trade.
    assert(!paper.Armed());
    paper.Observe(0,35000,false,0,0);
    paper.Observe(1,36000,false,10,2000);
    assert(paper.Observe(0,37000,false,0,0)==PAPER_CLOSED);
    assert(paper.Direction()==0 && paper.ConfirmedAt()==0);
    assert(paper.Observe(1,68000,false,11,2001)==PAPER_NONE);
    assert(paper.OpenedAt()==0); // An old flat sample cannot arm a new estimate.
    assert(!EstimateUpdateSecondsValid(0));
    assert(EstimateUpdateSecondsValid(1));
    assert(EstimateUpdateSecondsValid(2));
    assert(EstimateUpdateSecondsValid(30));
    assert(!EstimateUpdateSecondsValid(31));
    assert(!EstimateFollowUpSecondsValid(0));
    assert(EstimateFollowUpSecondsValid(1));
    assert(EstimateFollowUpSecondsValid(600));
    assert(EstimateFollowUpSecondsValid(3600));
    assert(!EstimateFollowUpSecondsValid(3601));
    assert(ReceiverDelayMs(100000,400000,60)==330000);
    assert(ReceiverDelayMs(400000,400000,60)==30000); // Grace while the browser publishes.
    assert(ReceiverDelayMs(429999,400000,60)==1);
    assert(ReceiverDelayMs(430000,400000,60)==60000); // Overdue: fall back to the receiver interval.
    assert(ReceiverDelayMs(430000,0,60)==60000); // Legacy extension.
    assert(BridgeTimerDelaySeconds(125000,400000,155000)==30);
    assert(BridgeTimerDelaySeconds(100000,115000,160000)==15); // An idle estimate cannot delay the receiver.
    assert(BridgeTimerDelaySeconds(115000,175000,160000)==45);
    assert(BridgeTimerDelaySeconds(160000,175000,162000)==2);
    assert(BridgeTimerDelaySeconds(162000,175000,0)==13); // Estimate checks disabled.
    assert(BridgeTimerDelaySeconds(174999,175000,0)==1);
    const int default_index=3;
    assert(!OpenTradeThresholdAllows(2,EffectiveTradeIndex(default_index,-1)));
    assert(OpenTradeThresholdAllows(3,EffectiveTradeIndex(default_index,-1)));
    assert(OpenTradeThresholdAllows(0,EffectiveTradeIndex(default_index,0)));
    assert(!OpenTradeThresholdAllows(0,EffectiveTradeIndex(0,2)));
    assert(OpenTradeThresholdAllows(2,EffectiveTradeIndex(0,2)));
    assert(!OpenTradeThresholdAllows(3,EffectiveTradeIndex(default_index,4)));
    assert(!OpenTradeThresholdAllows(-1,2)); // Unavailable or stale open count.
    assert(OpenTradeThresholdAllows(-1,0));  // Filter explicitly off.
    for(const int threshold : {1,2,3,10,100,2147483647})
    {
        assert(!OpenTradeThresholdAllows(threshold-1,threshold));
        assert(OpenTradeThresholdAllows(threshold,threshold));
    }
    assert(OpenTradeThresholdAllows(3,2));
    assert(OpenTradeThresholdAllows(101,100));
    assert(!EstimatedPositionConflicts(true,false,true));  // Another registered signal, same side.
    assert(!EstimatedPositionConflicts(true,false,false)); // Another registered signal, opposite side.
    assert(!EstimatedPositionConflicts(true,true,true));
    assert(EstimatedPositionConflicts(true,true,false));
    assert(!EstimatedPositionConflicts(false,false,true));  // Manual position on the same symbol.
    assert(!EstimatedPositionConflicts(false,true,false));  // A matching name alone does not establish ownership.
    assert(EstimateOrderFresh(1000,2000,14000,17000,19000));
    assert(!EstimateOrderFresh(0,2000,14000,17000,19000)); // Trading permission or the chart switch is off.
    assert(!EstimateOrderFresh(3000,2000,14000,17000,19000)); // Opened before arming.
    assert(!EstimateOrderFresh(1000,2000,14000,45000,45000)); // Recent observations with stale confirmation.
    assert(!EstimateOrderFresh(1000,2000,14000,17000,16999)); // Future source timestamp.
    assert(MathAbs(StopPriceFromPoints(100.03,-0.25,0.05)-99.75)<1e-9);
    assert(MathAbs(StopPriceFromPoints(100.03,0.25,0.05)-100.30)<1e-9);
    assert(EstimatedStopPrice(1,1.25,0,0.00001,0.00001)==0);
    assert(EstimatedStopPrice(-1,1.25,0,0.00001,0.00001)==0);
    assert(MathAbs(EstimatedStopPrice(1,100.03,25,0.01,0.05)-99.75)<1e-9);
    assert(MathAbs(EstimatedStopPrice(-1,100.03,25,0.01,0.05)-100.30)<1e-9);
    const int64_t follow_up_ms=270000;
    PaperDirectionCycle polled;
    polled.ArmObservedOpening(1,follow_up_ms);
    assert(polled.Observe(1,400000,false,-1,1.25)==PAPER_OPENED);
    assert(polled.Observe(1,408000,true,-2,1.24)==PAPER_NONE); // First Buy vote.
    assert(polled.Observe(1,416000,true,-1,1.23)==PAPER_NONE); // Sell replaces Buy.
    assert(polled.Observe(1,424000,true,-1,1.24)==PAPER_NONE); // An unchanged poll supplies no vote.
    assert(polled.Observe(1,432000,true,-2,1.25)==PAPER_ESTIMATED);
    assert(polled.Observe(1,440000,true,-3,1.26)==PAPER_NONE);
    assert(polled.Direction()==-1 && polled.ConfirmedAt()==432000);
    assert(polled.Observe(1,480000,true,-4,1.24)==PAPER_NONE); // Reconnect with a new comparison baseline.
    assert(polled.Direction()==-1 && polled.Monitoring(480000));
    assert(polled.Observe(1,488000,true,-5,1.23)==PAPER_NONE);
    assert(polled.Observe(1,496000,true,-5,1.22)==PAPER_NONE); // An unchanged P/L keeps Sell.
    assert(polled.Direction()==-1);
    assert(polled.Observe(1,504000,true,-6,1.21)==PAPER_ESTIMATED);
    assert(polled.Direction()==1 && polled.ConfirmedAt()==504000);
    assert(polled.OrderSide()==0 && polled.OrderConfirmedAt()==432000);
    assert(!EstimateOrderFresh(399000,polled.OpenedAt(),polled.OrderConfirmedAt(),polled.LastSourceAt(),504000));
    assert(polled.Observe(0,512000,false,0,0)==PAPER_CLOSED);
    assert(polled.Direction()==0 && !polled.Monitoring(512000));

    PaperDirectionCycle added; added.Reset();
    assert(added.Observe(3,500000,false,-2,0.91)==PAPER_NONE);
    added.ArmObservedOpening(4,follow_up_ms);
    assert(added.Observe(4,508000,false,-4,0.90)==PAPER_OPENED);
    assert(added.Observe(4,516000,true,-3,0.91)==PAPER_NONE);
    assert(added.Observe(4,524000,true,-2,0.92)==PAPER_ESTIMATED);
    assert(added.Direction()==1);
    assert(added.Observe(3,532000,true,-10,0.89)==PAPER_INTERRUPTED);
    assert(added.Direction()==0);

    // The late first read identifies the opening in a 1-to-2 increase. Its price cannot cast a vote.
    const int64_t late_opening=535000;
    const int64_t first_read=late_opening+43000;
    PaperDirectionCycle late; late.Reset();
    assert(first_read-late_opening>DirectionSampleFreshMs);
    assert(PolledOpeningWithinFollowUp(late_opening,first_read,follow_up_ms));
    late.ArmObservedOpening(2,follow_up_ms);
    assert(late.Observe(2,late_opening,false,-2.14,1.12,false,1)==PAPER_OPENED);
    assert(late.Direction()==0 && late.LastPrice()==0 && late.PendingPolledOpening(first_read));
    assert(late.Observe(2,late_opening+40000,true,-2.00,1.10)==PAPER_NONE);
    assert(late.Observe(2,late_opening+48000,true,-1.70,1.11)==PAPER_NONE);
    assert(late.Direction()==0);
    assert(late.Observe(2,late_opening+56000,true,-1.40,1.12)==PAPER_ESTIMATED);
    assert(late.OrderSide()==1 && late.OpenedAt()==late_opening);
    assert(EstimateOrderFresh(late_opening-1000,late.OpenedAt(),late.OrderConfirmedAt(),late.LastSourceAt(),late_opening+57000));

    late.ArmObservedOpening(2,follow_up_ms);
    assert(late.Observe(2,late_opening,false,-2.14,0,false)==PAPER_OPENED);
    assert(late.Observe(2,late_opening+40000,false,-2.00,1.10)==PAPER_INTERRUPTED);
    assert(late.OrderSide()==0 && !late.PendingPolledOpening(first_read));
    assert(PolledOpeningWithinFollowUp(late_opening,late_opening+follow_up_ms,follow_up_ms));
    assert(!PolledOpeningWithinFollowUp(late_opening,late_opening+follow_up_ms+1,follow_up_ms));

    assert(PanelDirectionRestartAllowed(300,100000,220000));
    assert(!PanelDirectionRestartAllowed(300,100000,220001));
    assert(PanelDirectionRestartAllowed(900,100000,520000));
    assert(!PanelDirectionRestartAllowed(900,100000,520001));
    assert(!PanelDirectionRestartAllowed(60,100000,100000));
    assert(!PanelDirectionRestartAllowed(300,100000,99000));
    assert(!PanelDirectionRestartAllowed(300,0,1000));
    assert(PanelBiasMatchesOpening(3,4,550000,560000));
    assert(!PanelBiasMatchesOpening(0,1,550000,560000));
    assert(!PanelBiasMatchesOpening(3,5,550000,560000));
    assert(PanelBiasMatchesOpening(3,5,550000,560000,3));
    assert(!PanelBiasMatchesOpening(2,5,550000,560000,3));
    assert(!PanelBiasMatchesOpening(0,2,550000,560000,0));
    assert(!PanelBiasMatchesOpening(3,4,560000,560000));
    assert(!PanelBiasMatchesOpening(3,4,565000,560000));
    PaperDirectionCycle biased; biased.Reset();
    assert(biased.Observe(4,560000,false,-7,0,true,-1)==PAPER_NONE);
    biased.ArmObservedOpening(4,follow_up_ms);
    assert(biased.Observe(4,560000,false,-7,0,true,-1)==PAPER_PANEL_DIRECTION);
    assert(biased.UsedPanelDirection() && biased.Direction()==-1);
    assert(biased.OpeningCount()==4);
    assert(EstimateOrderFresh(559000,biased.OpenedAt(),biased.ConfirmedAt(),biased.LastSourceAt(),561000));
    assert(biased.Observe(4,564000,true,-6,0.92,true,1)==PAPER_NONE);
    assert(biased.Direction()==-1 && biased.ConfirmedAt()==560000);
    assert(biased.Observe(3,568000,false,-4,0.92)==PAPER_INTERRUPTED);
    assert(!biased.UsedPanelDirection());
    assert(biased.OpeningCount()==0);

    biased.ArmObservedOpening(4,follow_up_ms);
    assert(biased.Observe(4,600000,false,-7,0.91,false,1)==PAPER_OPENED);
    assert(!biased.UsedPanelDirection() && biased.Direction()==0);
    assert(biased.Observe(4,608000,true,-8,0.92)==PAPER_NONE);
    assert(biased.Observe(4,616000,true,-9,0.93,false)==PAPER_NONE); // Stale sample clears the streak.
    assert(biased.Observe(4,624000,true,-10,0.94)==PAPER_NONE);
    assert(biased.Observe(4,632000,true,-11,0.95)==PAPER_NONE);
    assert(biased.Observe(4,640000,true,-12,0.96)==PAPER_ESTIMATED);
    assert(!biased.UsedPanelDirection() && biased.Direction()==-1);

    // The G26V36 opening was flat-to-one and needed fresh P/L moves after the old 55-second cutoff.
    PaperDirectionCycle gold;
    const int64_t opening=700000;
    gold.ArmObservedOpening(1,follow_up_ms);
    assert(gold.Observe(1,opening,false,-3.29,3764.985)==PAPER_OPENED);
    for(int elapsed=8000;elapsed<120000;elapsed+=8000)
        assert(gold.Observe(1,opening+elapsed,true,-3.29,3764.50)==PAPER_NONE);
    assert(gold.Observe(1,opening+120000,true,-6.19,3766.50)==PAPER_NONE);
    for(int elapsed=128000;elapsed<240000;elapsed+=8000)
        assert(gold.Observe(1,opening+elapsed,true,-6.19,3766.75)==PAPER_NONE);
    assert(gold.Observe(1,opening+240000,true,-9.10,3768.10)==PAPER_ESTIMATED);
    assert(gold.Direction()==-1 && gold.OpenedAt()==opening);
    assert(EstimateOrderFresh(opening-5000,opening,gold.ConfirmedAt(),gold.LastSourceAt(),opening+241000));

    gold.ArmObservedOpening(1,follow_up_ms);
    assert(gold.Observe(1,opening,false,-3.29,3764.985)==PAPER_OPENED);
    assert(gold.Observe(1,opening+8000,true,-4.0,3765.50)==PAPER_NONE);
    assert(gold.PendingPolledOpening(opening+48000));
    assert(gold.Observe(1,opening+48000,true,-5.0,3766.00)==PAPER_NONE); // A gap discards the earlier comparison.
    assert(gold.Observe(1,opening+56000,true,-6.0,3767.00)==PAPER_NONE);
    assert(gold.Observe(1,opening+64000,true,-7.0,3768.00)==PAPER_ESTIMATED);

    gold.ArmObservedOpening(1,follow_up_ms);
    assert(gold.Observe(1,opening,false,-3.29,3764.985)==PAPER_OPENED);
    assert(gold.Observe(1,opening+8000,true,-4.0,3765.50)==PAPER_NONE);
    assert(gold.Observe(1,opening+16000,false,-5.0,3766.00)==PAPER_INTERRUPTED); // Replaced position.
    assert(gold.Observe(1,opening+24000,true,-6.0,3767.00)==PAPER_NONE);
    assert(gold.Direction()==0 && !gold.PendingPolledOpening(opening+24000));

    gold.ArmObservedOpening(1,600000);
    assert(gold.Observe(1,opening,false,-3.29,3764.985)==PAPER_OPENED);
    assert(gold.PendingPolledOpening(opening+270001));
    assert(gold.Observe(1,opening+480000,true,-6.19,3766.50)==PAPER_NONE);
    assert(gold.Observe(1,opening+488000,true,-9.10,3768.10)==PAPER_NONE);
    assert(gold.Observe(1,opening+496000,true,-10.10,3769.10)==PAPER_ESTIMATED);

    gold.ArmObservedOpening(1,follow_up_ms);
    assert(gold.Observe(1,opening,false,-3.29,3764.985)==PAPER_OPENED);
    assert(gold.PendingPolledOpening(opening+follow_up_ms));
    assert(!gold.PendingPolledOpening(opening+follow_up_ms+1));
    assert(gold.Observe(1,opening+follow_up_ms+1,true,-5.0,3766.00)==PAPER_INTERRUPTED);

    gold.ArmObservedOpening(1,180000);
    assert(gold.Observe(1,opening,false,-3.29,3764.985)==PAPER_OPENED);
    assert(gold.PendingPolledOpening(opening+180000));
    assert(gold.Observe(1,opening+180001,true,-5.0,3766.00)==PAPER_INTERRUPTED);
    std::puts("MT5 direction and trade-cycle logic: all assertions passed.");
}
