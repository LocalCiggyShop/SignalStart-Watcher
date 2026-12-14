#ifndef SIGNALSTART_MIXED_DIRECTION_ESTIMATOR
#define SIGNALSTART_MIXED_DIRECTION_ESTIMATOR

#define MIXED_BASELINE_LIMIT 20
#define MIXED_REFERENCE_LIMIT 4

struct MixedPriceMoves
{
   double price[MIXED_REFERENCE_LIMIT];
   double pl;
};

struct MixedDirectionModel
{
   double sensitivity[MIXED_REFERENCE_LIMIT];
   double error;
};

struct MixedBaselineChanges
{
   MixedPriceMoves moves[MIXED_BASELINE_LIMIT];
   int count;
};

bool FitMixedDirectionModel(const MixedBaselineChanges &baseline,const int references,MixedDirectionModel &model)
{
   const int count=baseline.count;
   if(references<1 || references>MIXED_REFERENCE_LIMIT || count<references+4 || count>=MIXED_BASELINE_LIMIT) return false;
   // Reserve the last two changes to test whether the fitted exposure predicts new observations.
   const int training=count-2;
   double scale[MIXED_REFERENCE_LIMIT];
   double equations[MIXED_REFERENCE_LIMIT][MIXED_REFERENCE_LIMIT+1];
   for(int col=0;col<references;col++)
   {
      double sum=0;
      for(int i=0;i<training;i++) sum+=baseline.moves[i].price[col]*baseline.moves[i].price[col];
      scale[col]=MathSqrt(sum);
      if(!(scale[col]>0) || !MathIsValidNumber(scale[col])) return false;
   }
   for(int row=0;row<references;row++)
   {
      for(int col=0;col<=references;col++) equations[row][col]=0;
      for(int i=0;i<training;i++)
      {
         const double value=baseline.moves[i].price[row]/scale[row];
         for(int col=0;col<references;col++) equations[row][col]+=value*baseline.moves[i].price[col]/scale[col];
         equations[row][references]+=value*baseline.moves[i].pl;
      }
   }
   for(int col=0;col<references;col++)
   {
      int pivot=col;
      for(int row=col+1;row<references;row++)
         if(MathAbs(equations[row][col])>MathAbs(equations[pivot][col])) pivot=row;
      const double divisor=equations[pivot][col];
      if(MathAbs(divisor)<0.08 || !MathIsValidNumber(divisor)) return false;
      for(int j=col;j<=references;j++)
      {
         const double value=equations[pivot][j];
         equations[pivot][j]=equations[col][j];
         equations[col][j]=value/divisor;
      }
      for(int row=0;row<references;row++)
      {
         if(row==col) continue;
         const double factor=equations[row][col];
         for(int j=col;j<=references;j++) equations[row][j]-=factor*equations[col][j];
      }
   }
   for(int j=0;j<references;j++)
   {
      model.sensitivity[j]=equations[j][references]/scale[j];
      if(!MathIsValidNumber(model.sensitivity[j])) return false;
   }
   double observed=0;
   model.error=0;
   for(int i=0;i<count;i++)
   {
      double predicted=0;
      for(int j=0;j<references;j++) predicted+=baseline.moves[i].price[j]*model.sensitivity[j];
      const double error=MathAbs(baseline.moves[i].pl-predicted);
      if(!MathIsValidNumber(error)) return false;
      if(error>model.error) model.error=error;
      if(MathAbs(baseline.moves[i].pl)>observed) observed=MathAbs(baseline.moves[i].pl);
   }
   return model.error<=0.03+0.25*observed;
}

class MixedDirectionEvidence
{
private:
   int side,agreements;
   bool up,down;
   double lowest,highest;

public:
   void Reset()
   {
      side=0; agreements=0; up=false; down=false; lowest=0; highest=0;
   }

   int Observe(const MixedPriceMoves &move,const MixedDirectionModel &model,const int references,
               const double candidate_move,const double price_step)
   {
      double residual=move.pl,exposure=0;
      for(int j=0;j<references;j++)
      {
         const double contribution=move.price[j]*model.sensitivity[j];
         residual-=contribution;
         exposure+=MathAbs(contribution);
      }
      if(!MathIsValidNumber(residual) || !MathIsValidNumber(exposure) || price_step<=0 ||
         MathAbs(candidate_move)<0.99*price_step || MathAbs(residual)<=0.03+3*model.error+0.10*exposure)
      { Reset(); return 0; }
      const int vote=(candidate_move>0)==(residual>0) ? 1 : -1;
      const double sensitivity=MathAbs(residual/candidate_move);
      if(!MathIsValidNumber(sensitivity)) { Reset(); return 0; }
      if(vote!=side || sensitivity>3*lowest || highest>3*sensitivity)
      {
         Reset();
         side=vote;
         lowest=sensitivity;
         highest=sensitivity;
      }
      if(sensitivity<lowest) lowest=sensitivity;
      if(sensitivity>highest) highest=sensitivity;
      agreements++;
      up=up || candidate_move>0;
      down=down || candidate_move<0;
      return agreements>=3 && up && down ? side : 0;
   }
};

#endif
