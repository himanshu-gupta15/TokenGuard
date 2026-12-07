"use client";
import { useQuery } from "@tanstack/react-query";
import { createContext, use, type ReactNode } from "react";
import { api } from "@/lib/api";
import type { Me } from "@/lib/types";

const MeContext = createContext<Me | null>(null);

/** The signed-in user, loaded on the server by the layout and kept fresh on the client. */
export function MeProvider({ initial, children }: { initial: Me; children: ReactNode }) {
  const { data } = useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/api/app/me"), initialData: initial });
  return <MeContext value={data}>{children}</MeContext>;
}

export function useMe(): Me {
  const me = use(MeContext);
  if (!me) throw new Error("useMe outside MeProvider");
  return me;
}
