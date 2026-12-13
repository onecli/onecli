"use client";

import { Bar, BarChart, CartesianGrid, XAxis } from "recharts";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@onecli/ui/components/chart";

const DAYS = [
  { day: "Mon", allowed: 182, asked: 24, blocked: 6 },
  { day: "Tue", allowed: 240, asked: 31, blocked: 4 },
  { day: "Wed", allowed: 205, asked: 18, blocked: 11 },
  { day: "Thu", allowed: 268, asked: 40, blocked: 3 },
];

const CONFIG = {
  allowed: { label: "Allowed", color: "var(--chart-1)" },
  asked: { label: "Asked first", color: "var(--chart-2)" },
  blocked: { label: "Blocked", color: "var(--chart-3)" },
} satisfies ChartConfig;

/** The overview's stacked bars: requests a day by result. Fixed data. */
export const RequestsChart = ({ empty = false }: { empty?: boolean }) => (
  <ChartContainer config={CONFIG} className="h-52 w-full">
    <BarChart data={empty ? [] : DAYS} accessibilityLayer>
      <CartesianGrid vertical={false} />
      <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={8} />
      <ChartTooltip content={<ChartTooltipContent />} />
      <ChartLegend content={<ChartLegendContent />} />
      <Bar dataKey="allowed" stackId="r" fill="var(--color-allowed)" />
      <Bar dataKey="asked" stackId="r" fill="var(--color-asked)" />
      <Bar dataKey="blocked" stackId="r" fill="var(--color-blocked)" />
    </BarChart>
  </ChartContainer>
);
