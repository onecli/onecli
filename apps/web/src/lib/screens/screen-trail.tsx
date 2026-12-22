import { Fragment } from "react";
import Link from "next/link";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@onecli/ui/components/breadcrumb";

export interface TrailStep {
  label: string;
  /** Where the step leads. The last step is the page itself: no link. */
  href?: string;
}

export interface ScreenTrailProps {
  steps: TrailStep[];
}

/** Where a page sits: "Vaults / Engineering / Stripe test key". */
export const ScreenTrail = ({ steps }: ScreenTrailProps) => (
  <Breadcrumb>
    <BreadcrumbList className="flex-nowrap">
      {steps.map((step, i) => (
        // The separator is a list item of its own, beside the step.
        <Fragment key={`${i}:${step.label}`}>
          {i > 0 ? <BreadcrumbSeparator /> : null}
          <BreadcrumbItem className="min-w-0">
            {step.href ? (
              <BreadcrumbLink
                asChild
                className="focus-visible:ring-ring truncate rounded-sm outline-none focus-visible:ring-2"
              >
                <Link href={step.href} title={step.label}>
                  {step.label}
                </Link>
              </BreadcrumbLink>
            ) : (
              <BreadcrumbPage className="truncate" title={step.label}>
                {step.label}
              </BreadcrumbPage>
            )}
          </BreadcrumbItem>
        </Fragment>
      ))}
    </BreadcrumbList>
  </Breadcrumb>
);
