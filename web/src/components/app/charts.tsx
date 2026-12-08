"use client";
/**
 * Single-series time charts (one axis each: requests and cost are separate charts, never a dual
 * axis). Colours come from the theme's chart tokens; a hover tooltip shows exact values.
 */
import { useId } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

interface Point {
  start: number;
  value: number;
}

export function TimeChart({ data, label, format, bucketSeconds, color = "var(--chart-1)" }: { data: Point[]; label: string; format: (n: number) => string; bucketSeconds: number; color?: string }) {
  const gradient = `fill-${useId().replace(/:/g, "")}`;
  const tick = (t: number) =>
    new Intl.DateTimeFormat("en-US", bucketSeconds >= 86_400 ? { month: "short", day: "numeric" } : bucketSeconds >= 3600 ? { month: "short", day: "numeric", hour: "numeric" } : { hour: "numeric", minute: "2-digit" }).format(t);
  return (
    <figure className="h-56 w-full" aria-label={label}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.22} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 3" />
          <XAxis dataKey="start" tickFormatter={tick} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} tickLine={false} axisLine={false} minTickGap={40} />
          <YAxis tickFormatter={format} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} tickLine={false} axisLine={false} width={56} allowDecimals />
          <Tooltip
            labelFormatter={(t) => new Date(Number(t)).toLocaleString()}
            formatter={(v) => [format(Number(v)), label]}
            cursor={{ stroke: "var(--border)", strokeWidth: 1 }}
            contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 10, fontSize: 12, color: "var(--popover-foreground)", boxShadow: "var(--shadow-lg)" }}
          />
          <Area type="monotone" dataKey="value" stroke={color} strokeWidth={2} fill={`url(#${gradient})`} activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--background)" }} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </figure>
  );
}
