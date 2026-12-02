import { PlanSkeleton } from "./_components/plan-skeleton";

/** The plan page while it loads (it checks the person's role first). */
export default function PlanLoading() {
  return <PlanSkeleton />;
}
