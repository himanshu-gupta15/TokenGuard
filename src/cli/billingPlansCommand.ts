/**
 * `npm run billing:plans`: creates the Team monthly and yearly Razorpay plans from the
 * configured prices and prints the env lines to set. Razorpay plans cannot change price, so a
 * new price means new plans (existing subscribers stay on their old plan until they switch).
 * Live keys are refused unless --live is passed.
 */
import { formatInr } from '../billing/plans.js';
import type { RazorpayClient } from '../billing/razorpay.js';

export interface BillingPlansInput {
  keyId: string;
  monthlyPaise: number;
  yearlyPaise: number;
  argv: string[];
}

export async function billingPlansCommand(client: Pick<RazorpayClient, 'createPlan'>, input: BillingPlansInput): Promise<{ exitCode: number; message: string }> {
  const live = input.keyId.startsWith('rzp_live_');
  if (live && !input.argv.includes('--live')) {
    return { exitCode: 2, message: 'RAZORPAY_KEY_ID is a live key. Pass --live to create live plans.' };
  }
  const monthly = await client.createPlan({ period: 'monthly', amount: input.monthlyPaise, name: 'TokenGuard Team (monthly)', description: `${formatInr(input.monthlyPaise)} per month` });
  const yearly = await client.createPlan({ period: 'yearly', amount: input.yearlyPaise, name: 'TokenGuard Team (yearly)', description: `${formatInr(input.yearlyPaise)} per year` });
  return {
    exitCode: 0,
    message: [
      `Created ${live ? 'LIVE' : 'test'} plans. Set these in the gateway's environment:`,
      `RAZORPAY_PLAN_TEAM_MONTHLY=${monthly.id}`,
      `RAZORPAY_PLAN_TEAM_YEARLY=${yearly.id}`,
      `PLAN_TEAM_MONTHLY_PAISE=${input.monthlyPaise}`,
      `PLAN_TEAM_YEARLY_PAISE=${input.yearlyPaise}`,
    ].join('\n'),
  };
}
