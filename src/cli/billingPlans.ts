/**
 * Creates the Team plans in Razorpay from PLAN_TEAM_MONTHLY_PAISE / PLAN_TEAM_YEARLY_PAISE.
 * Needs RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET. Run: npm run billing:plans [-- --live]
 */
import { DEFAULT_TEAM_PRICES } from '../billing/plans.js';
import { RazorpayClient } from '../billing/razorpay.js';
import { billingPlansCommand } from './billingPlansCommand.js';

const fail = (line: string) => process.stderr.write(`${line}\n`);
const keyId = process.env.RAZORPAY_KEY_ID;
const keySecret = process.env.RAZORPAY_KEY_SECRET;
if (!keyId || !keySecret) {
  fail('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required.');
  process.exit(2);
}
const paise = (v: string | undefined, fallback: number) => {
  const n = v === undefined || v === '' ? fallback : Number(v);
  if (!Number.isInteger(n) || n < 100) {
    fail('Plan prices must be whole paise of at least 100.');
    process.exit(2);
  }
  return n;
};
try {
  const client = new RazorpayClient({ keyId, keySecret, baseUrl: process.env.RAZORPAY_API_URL ?? 'https://api.razorpay.com/v1' });
  const result = await billingPlansCommand(client, {
    keyId,
    monthlyPaise: paise(process.env.PLAN_TEAM_MONTHLY_PAISE, DEFAULT_TEAM_PRICES.monthly),
    yearlyPaise: paise(process.env.PLAN_TEAM_YEARLY_PAISE, DEFAULT_TEAM_PRICES.yearly),
    argv: process.argv.slice(2),
  });
  (result.exitCode === 0 ? (l: string) => process.stdout.write(`${l}\n`) : fail)(result.message);
  process.exitCode = result.exitCode;
} catch (err) {
  fail(`Failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
