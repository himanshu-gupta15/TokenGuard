/**
 * Plain-text emails. Values that come from users (names, org names, messages) only ever appear
 * as text, never as HTML, so they cannot inject markup or links that look like ours.
 */
import { formatInr, PLAN_NAMES, type PlanId } from '../billing/plans.js';
import type { EmailMessage } from './mailer.js';

const day = (d: Date) => d.toISOString().slice(0, 10);
/** Org and user names in subjects: one line, bounded. */
const oneLine = (s: string, max = 80) => s.replace(/[\r\n\t]+/g, ' ').slice(0, max);

export function inviteEmail(to: string, p: { orgName: string; role: string; link: string; invitedBy: string }): EmailMessage {
  return {
    to,
    tag: 'invite',
    subject: `You're invited to ${oneLine(p.orgName)} on TokenGuard`,
    text: [
      `${p.invitedBy} invited you to join ${p.orgName} on TokenGuard as ${p.role.toLowerCase()}.`,
      '',
      `Accept the invitation: ${p.link}`,
      '',
      'The link works once and expires in 7 days. If you did not expect this, ignore this email.',
    ].join('\n'),
  };
}

export function paymentFailedEmail(to: string, p: { orgName: string; graceUntil: Date; billingUrl: string }): EmailMessage {
  return {
    to,
    tag: 'payment_failed',
    subject: `Payment failed for ${oneLine(p.orgName)}: action needed`,
    text: [
      `We could not collect the renewal payment for ${p.orgName}'s Team plan.`,
      '',
      `Your organization keeps the Team plan until ${day(p.graceUntil)} (UTC). Razorpay will retry the payment; you can also update your payment method from the billing page:`,
      p.billingUrl,
      '',
      'If the payment still fails by then, the organization moves to the Free plan. Nothing is deleted when that happens.',
    ].join('\n'),
  };
}

export function downgradedEmail(to: string, p: { orgName: string; from: PlanId; to: PlanId; retentionDays: number; retentionStartsAt: Date | null; billingUrl: string }): EmailMessage {
  const lines = [
    `${p.orgName} is now on the ${PLAN_NAMES[p.to]} plan (was ${PLAN_NAMES[p.from]}).`,
    '',
    'Nothing has been deleted:',
    '- members stay, but new invitations are paused while you are above the plan limit;',
    '- custom PII detectors stay saved but are not applied;',
  ];
  if (p.retentionStartsAt) {
    lines.push(`- usage logs: from ${day(p.retentionStartsAt)} (UTC), logs older than ${p.retentionDays} days will be deleted. Export anything you need before then.`);
  }
  lines.push('', `Upgrade again at any time: ${p.billingUrl}`);
  return { to, tag: 'downgraded', subject: `${oneLine(p.orgName)} moved to the ${PLAN_NAMES[p.to]} plan`, text: lines.join('\n') };
}

export function contactRequestEmail(
  to: string,
  r: { id: string; name: string; email: string; company: string; teamSize: string; monthlyRequests: string; message: string; adminUrl: string },
): EmailMessage {
  return {
    to,
    tag: 'contact_request',
    replyTo: r.email,
    subject: `Enterprise enquiry: ${oneLine(r.company)}`,
    text: [
      `Name: ${r.name}`,
      `Work email: ${r.email}`,
      `Company: ${r.company}`,
      `Team size: ${r.teamSize}`,
      `Expected monthly requests: ${r.monthlyRequests}`,
      '',
      r.message,
      '',
      `In the admin area: ${r.adminUrl}`,
    ].join('\n'),
  };
}

export const priceLine = (paise: number, interval: 'monthly' | 'yearly') => `${formatInr(paise)} / ${interval === 'monthly' ? 'month' : 'year'}`;
