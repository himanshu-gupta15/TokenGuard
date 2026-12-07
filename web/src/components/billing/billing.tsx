"use client";
/**
 * The org owner's billing page: plan, status, renewal, upgrade (Razorpay Checkout), monthly ↔
 * yearly at the next cycle, cancel at period end, payment history and invoice PDFs.
 *
 * The plan changes only when the gateway has the verified webhook: after Checkout reports success
 * this page just polls until the gateway says Team.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useMe } from "@/components/app/me-context";
import { useOrg } from "@/components/app/org-context";
import { Confirm } from "@/components/app/confirm";
import { ErrorState, LoadingRows, PageHeader, RoleNotice } from "@/components/app/states";
import { IntervalToggle } from "@/components/billing/pricing-plans";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, isApiError } from "@/lib/api";
import { inr, PLAN_NAMES, STATUS_LABEL, type BillingInfo, type CheckoutResponse, type Interval, type OrgPlan } from "@/lib/billing";
import { dateTime } from "@/lib/format";

interface RazorpayOptions {
  key: string;
  subscription_id: string;
  name: string;
  description: string;
  prefill?: { email?: string };
  notes?: Record<string, string>;
  theme?: { color?: string };
  handler: (response: { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string }) => void;
  modal?: { ondismiss?: () => void };
}
type RazorpayCtor = new (options: RazorpayOptions) => { open: () => void };
declare global {
  interface Window {
    Razorpay?: RazorpayCtor;
  }
}

const CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js";

/** Loads Razorpay Checkout once (allowed by the billing page's CSP). */
function loadCheckout(): Promise<RazorpayCtor> {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = CHECKOUT_JS;
    s.async = true;
    s.onload = () => (window.Razorpay ? resolve(window.Razorpay) : reject(new Error("Razorpay Checkout did not load.")));
    s.onerror = () => reject(new Error("Razorpay Checkout could not be loaded. Check your connection or ad blocker, then try again."));
    document.head.appendChild(s);
  });
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—");
const message = (err: unknown, fallback: string) => (isApiError(err) ? err.message : err instanceof Error ? err.message : fallback);

export function Billing({ initialInterval }: { initialInterval: Interval }) {
  const org = useOrg();
  if (!org.can("OWNER")) return <PlanOnly />;
  return <OwnerBilling initialInterval={initialInterval} />;
}

/** Admins and members see the plan; only the owner manages billing. */
function PlanOnly() {
  const org = useOrg();
  const plan = useQuery({ queryKey: ["plan", org.id], queryFn: () => api<OrgPlan>(`/api/app/orgs/${org.id}/plan`) });
  return (
    <>
      <PageHeader title="Billing" description="Your organization's plan." />
      {plan.data ? <p className="mb-4 text-sm">This organization is on the {PLAN_NAMES[plan.data.plan]} plan.</p> : null}
      <RoleNotice>Only the organization&apos;s owner can upgrade, change or cancel the plan and see invoices.</RoleNotice>
    </>
  );
}

function OwnerBilling({ initialInterval }: { initialInterval: Interval }) {
  const org = useOrg();
  const me = useMe();
  const qc = useQueryClient();
  const router = useRouter();
  const [interval, setInterval] = useState<Interval>(initialInterval);
  const [waiting, setWaiting] = useState(false);
  const billing = useQuery({ queryKey: ["billing", org.id], queryFn: () => api<BillingInfo>(`/api/app/orgs/${org.id}/billing`) });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["billing", org.id] });
    await qc.invalidateQueries({ queryKey: ["plan", org.id] });
    router.refresh();
  };

  /** After Checkout reports success: poll until the gateway (from the verified webhook) says Team. */
  const waitForTeam = async () => {
    setWaiting(true);
    const until = Date.now() + 120_000;
    while (alive.current && Date.now() < until) {
      try {
        const b = await api<BillingInfo>(`/api/app/orgs/${org.id}/billing`);
        qc.setQueryData(["billing", org.id], b);
        if (b.plan === "team") {
          setWaiting(false);
          toast.success("Your organization is now on Team.");
          await refresh();
          return;
        }
      } catch {
        // keep polling
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (alive.current) {
      setWaiting(false);
      toast.info("Payment received. Activation is taking longer than usual; this page updates when it is done.");
    }
  };

  const subscribe = useMutation({
    mutationFn: async () => {
      const res = await api<CheckoutResponse>(`/api/app/orgs/${org.id}/billing/subscribe`, { method: "POST", body: { interval } });
      const Razorpay = await loadCheckout();
      return { res, Razorpay };
    },
    onSuccess: ({ res, Razorpay }) => {
      const checkout = new Razorpay({
        key: res.checkout.key_id,
        subscription_id: res.checkout.subscription_id,
        name: res.checkout.name,
        description: res.checkout.description,
        prefill: { email: me.user.email },
        notes: { org_id: org.id },
        // Checkout's success callback is not proof of payment: wait for the gateway.
        handler: () => void waitForTeam(),
        modal: { ondismiss: () => void qc.invalidateQueries({ queryKey: ["billing", org.id] }) },
      });
      checkout.open();
    },
    onError: (err) => toast.error(message(err, "Could not start the checkout.")),
  });

  const changeInterval = useMutation({
    mutationFn: (to: Interval) => api(`/api/app/orgs/${org.id}/billing/interval`, { method: "POST", body: { interval: to } }),
    onSuccess: async () => {
      toast.success("Saved. The change applies at your next renewal.");
      await refresh();
    },
    onError: (err) => toast.error(message(err, "Could not change the billing period.")),
  });

  if (billing.isError) return <ErrorState error={billing.error} retry={() => billing.refetch()} />;
  if (billing.isPending) return <LoadingRows />;
  const b = billing.data;
  const s = b.subscription;
  const live = s && !["cancelled", "completed", "expired"].includes(s.status) ? s : null;
  const paidUp = live && ["active", "authenticated", "pending", "halted", "paused"].includes(live.status);
  const price = (i: Interval) => (i === "monthly" ? b.prices.monthly_paise : b.prices.yearly_paise);
  const saving = Math.max(0, b.prices.monthly_paise * 12 - b.prices.yearly_paise);

  return (
    <>
      <PageHeader
        title="Billing"
        description="Your plan, payments and invoices."
        actions={b.test_mode ? <Badge variant="outline">Razorpay test mode</Badge> : null}
      />
      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2" data-testid="current-plan">
              {`${PLAN_NAMES[b.plan]} plan`}
              {s ? <Badge variant={s.status === "active" ? "secondary" : s.status === "pending" || s.status === "halted" ? "destructive" : "outline"}>{STATUS_LABEL[s.status]}</Badge> : null}
            </CardTitle>
            <CardDescription>
              {b.plan_override === "enterprise"
                ? "Enterprise: billed by contract. Contact us to change it."
                : waiting
                  ? "Payment received. Activating your plan…"
                  : s?.status === "active" && s.renews_at
                    ? `Renews on ${day(s.renews_at)} for ${inr(price(s.pending_interval ?? s.interval))} (${s.pending_interval ?? s.interval}).`
                    : s?.cancel_at_period_end && s.current_period_end && b.plan === "team"
                      ? `Cancelled. You keep Team until ${day(s.current_period_end)}, then move to Free.`
                      : s?.grace_until
                        ? `The last payment failed. Razorpay retries it; Team stays on until ${day(s.grace_until)}.`
                        : b.plan === "free"
                          ? "Upgrade for unlimited members, 90-day retention, custom PII detectors and SSO."
                          : null}
            </CardDescription>
          </CardHeader>
          {s?.pending_interval ? (
            <CardContent className="text-sm">
              Switching to {s.pending_interval} billing at the next renewal ({day(s.current_period_end)}).
            </CardContent>
          ) : null}
          <CardFooter className="flex flex-wrap gap-3">
            {b.plan_override === "enterprise" ? null : !b.configured ? (
              <p className="text-sm text-muted-foreground">Online payment is not available right now.</p>
            ) : !paidUp ? (
              <>
                <IntervalToggle value={interval} onChange={setInterval} savingPercent={saving > 0 ? Math.floor((saving * 100) / (b.prices.monthly_paise * 12)) : null} />
                <Button onClick={() => subscribe.mutate()} disabled={subscribe.isPending || waiting}>
                  {subscribe.isPending ? "Opening checkout…" : `Upgrade to Team: ${inr(price(interval))} / ${interval === "monthly" ? "month" : "year"}`}
                </Button>
              </>
            ) : live?.status === "active" && !live.cancel_at_period_end ? (
              <>
                <Button
                  variant="outline"
                  disabled={changeInterval.isPending}
                  onClick={() => changeInterval.mutate(live.pending_interval ? live.interval : live.interval === "monthly" ? "yearly" : "monthly")}
                >
                  {live.pending_interval ? `Keep ${live.interval} billing` : live.interval === "monthly" ? "Switch to yearly at renewal" : "Switch to monthly at renewal"}
                </Button>
                <Confirm
                  trigger={<Button variant="ghost" className="text-destructive">Cancel subscription</Button>}
                  title="Cancel your Team subscription?"
                  body={
                    <>
                      <p>You keep Team until {day(live.current_period_end)}. Then the organization moves to Free: nothing is deleted, but invites stop above 5 members, custom PII detectors stop applying, and usage logs older than 7 days are deleted after a 7-day warning.</p>
                    </>
                  }
                  action="Cancel subscription"
                  onConfirm={async () => {
                    try {
                      await api(`/api/app/orgs/${org.id}/billing/cancel`, { method: "POST" });
                      toast.success("Cancelled. You keep Team until the end of the period.");
                      await refresh();
                    } catch (err) {
                      toast.error(message(err, "Could not cancel."));
                    }
                  }}
                />
              </>
            ) : live && (live.status === "pending" || live.status === "halted") ? (
              <Confirm
                trigger={<Button variant="ghost" className="text-destructive">Cancel subscription</Button>}
                title="Cancel now?"
                body="The renewal payment failed, so cancelling ends the subscription now and the organization moves to Free."
                action="Cancel now"
                onConfirm={async () => {
                  try {
                    await api(`/api/app/orgs/${org.id}/billing/cancel`, { method: "POST" });
                    await refresh();
                  } catch (err) {
                    toast.error(message(err, "Could not cancel."));
                  }
                }}
              />
            ) : null}
          </CardFooter>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Payments</CardTitle>
            <CardDescription>Invoices include GST. Download them for your records.</CardDescription>
          </CardHeader>
          <CardContent>
            {b.payments.length === 0 ? (
              <p className="text-sm text-muted-foreground">No payments yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date</TableHead>
                      <TableHead>Amount</TableHead>
                      <TableHead className="hidden sm:table-cell">Period</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>
                        <span className="sr-only">Invoice</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {b.payments.map((p) => (
                      <TableRow key={p.id}>
                        <TableCell className="text-sm">{dateTime(p.paid_at)}</TableCell>
                        <TableCell>{inr(p.amount_paise)}</TableCell>
                        <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">
                          {p.period_start && p.period_end ? `${day(p.period_start)} – ${day(p.period_end)}` : p.interval}
                        </TableCell>
                        <TableCell>
                          <Badge variant={p.status === "captured" ? "secondary" : "destructive"}>{p.status === "captured" ? "Paid" : p.status === "failed" ? "Failed" : "Refunded"}</Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          {p.invoice_url ? (
                            <a href={p.invoice_url} download className="text-sm font-medium underline underline-offset-4">
                              {p.invoice_number}
                            </a>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
