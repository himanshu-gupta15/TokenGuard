"use client";
import { PlaygroundView } from "@/components/app/playground";
import { streamDemo } from "@/lib/playground";

export function DemoPlayground({ models, maxChars }: { models: string[]; maxChars: number }) {
  return <PlaygroundView models={models} stream={streamDemo} maxChars={maxChars} />;
}
