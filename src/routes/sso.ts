/**
 * SSO for Team orgs (Phase 11, behind SSO_ENABLED): Identity Platform OIDC/SAML providers and
 * DNS-verified email domains.
 *
 *   GET    /api/auth/sso?email=                     which provider signs this email in (or 404)
 *   GET    /api/app/orgs/:orgId/sso                 admin: domains + connection
 *   POST   /api/app/orgs/:orgId/sso/domains         owner: claim a domain (gives the TXT record)
 *   POST   /api/app/orgs/:orgId/sso/domains/:domainId/verify   owner: check the TXT record
 *   DELETE /api/app/orgs/:orgId/sso/domains/:id     owner
 *   PUT    /api/app/orgs/:orgId/sso/connection      owner: OIDC or SAML settings
 *   DELETE /api/app/orgs/:orgId/sso/connection      owner
 *
 * Trust rules:
 * - A domain is proven with a TXT record `tokenguard-verification=<token>` at
 *   `_tokenguard-verification.<domain>`, and can be verified by one org only.
 * - A sign-in through an SSO provider is accepted only for emails of a domain that the
 *   provider's own org verified, while SSO is on, the connection enabled and the plan includes
 *   SSO. Otherwise any org could configure an IdP that asserts someone else's email address.
 * - Such a sign-in joins that org as a member (within the plan's member cap).
 */
import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import type { Request } from 'express';
import { z } from 'zod';
import type { Identity, IdentityClaims } from '../accounts/identity.js';
import type { AccountsStore, SsoDomain, User } from '../accounts/store.js';
import { limitsOf } from '../billing/plans.js';
import type { Store, Tenant } from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import type { Logger } from '../logger.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { isSsoProvider, store, type AccountsKit } from './accounts.js';
import { parse } from './admin.js';

export type TxtResolver = (name: string) => Promise<string[][]>;

export interface SsoDeps {
  accounts: AccountsStore;
  store: Store;
  identity: Identity;
  logger: Logger;
  /** DNS TXT lookup (tests pass a fake). */
  resolveTxt?: TxtResolver;
  /** Firebase auth domain's handler, for SAML (https://<project>.firebaseapp.com/__/auth/handler). */
  samlCallbackUrl: string;
  /** SAML service-provider entity id. */
  samlRpEntityId: string;
}

export const TXT_PREFIX = '_tokenguard-verification';
export const txtValue = (token: string) => `tokenguard-verification=${token}`;
/** One provider per org; Identity Platform ids are "oidc.<x>" / "saml.<x>". */
export const providerIdFor = (type: 'oidc' | 'saml', tenantId: string) => `${type}.tg-${tenantId}`;

const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const domainBody = z.object({ domain: z.string().trim().toLowerCase().max(253).regex(DOMAIN, 'must be a domain like example.com') });
const pem = z.string().trim().min(100).max(10_000).regex(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/, 'must be a PEM certificate');
const connectionBody = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('oidc'),
    display_name: z.string().trim().min(1).max(100),
    issuer: z.url({ protocol: /^https$/ }).max(500),
    client_id: z.string().trim().min(1).max(500),
    client_secret: z.string().min(1).max(2000),
    enabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('saml'),
    display_name: z.string().trim().min(1).max(100),
    idp_entity_id: z.string().trim().min(1).max(500),
    sso_url: z.url({ protocol: /^https$/ }).max(1000),
    x509_certificates: z.array(pem).min(1).max(3),
    enabled: z.boolean().default(true),
  }),
]);

const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

const domainJson = (d: SsoDomain) => ({
  id: d.id,
  domain: d.domain,
  verified: d.verifiedAt !== null,
  verified_at: d.verifiedAt?.toISOString() ?? null,
  txt_name: `${TXT_PREFIX}.${d.domain}`,
  txt_value: txtValue(d.verificationToken),
});

const ssoRefused = () => new ApiError(403, 'This sign-in method is not allowed for your email address.', 'permission_error', 'sso_not_allowed');

export function ssoRoutes(deps: SsoDeps) {
  const lookupTxt = deps.resolveTxt ?? resolveTxt;

  /** The org whose SSO may sign this email in, with its provider, or null. */
  const ssoFor = async (email: string): Promise<{ tenant: Tenant; providerId: string; type: 'oidc' | 'saml'; displayName: string } | null> => {
    const domain = await deps.accounts.findVerifiedSsoDomain(domainOf(email));
    if (!domain) return null;
    const [tenant, conn] = await Promise.all([deps.store.getTenant(domain.tenantId), deps.accounts.getSsoConnection(domain.tenantId)]);
    if (!tenant || tenant.deletedAt || tenant.status !== 'active' || !conn || !conn.enabled || !limitsOf(tenant).sso) return null;
    return { tenant, providerId: conn.providerId, type: conn.type, displayName: conn.displayName };
  };

  /** accounts' checkSignIn: SSO providers only for their own org's verified domains. */
  const checkSignIn = async (claims: IdentityClaims): Promise<void> => {
    if (!isSsoProvider(claims.signInProvider)) return;
    if (!claims.email) throw ssoRefused();
    const sso = await ssoFor(claims.email);
    if (!sso || sso.providerId !== claims.signInProvider) throw ssoRefused();
  };

  /** accounts' afterSignIn: an SSO sign-in joins the org (and the IdP vouches for the email). */
  const afterSignIn = async ({ user, signInProvider }: { user: User; signInProvider: string | null }): Promise<void> => {
    if (!isSsoProvider(signInProvider)) return;
    const sso = await ssoFor(user.email);
    if (!sso || sso.providerId !== signInProvider) return;
    if (!user.emailVerified) await deps.accounts.setEmailVerified(user.id, true);
    try {
      if (await deps.accounts.joinViaSso(sso.tenant.id, user.id)) {
        await deps.accounts.audit({ actor: { type: 'user', userId: user.id }, tenantId: sso.tenant.id, action: 'member.join_sso', targetType: 'user', targetId: user.id });
      }
    } catch (err) {
      deps.logger.warn({ error: err instanceof Error ? err.message : String(err), tenant_id: sso.tenant.id }, 'sso sign-in could not join the organization');
    }
  };

  const extend = (kit: AccountsKit): void => {
    const { auth, app, orgPath: o, org, need } = kit;
    const planAllows = (req: Request) => {
      if (!limitsOf(org(req).org).sso) throw new ApiError(403, 'Single sign-on is part of the Team plan.', 'permission_error', 'plan_required');
    };
    const domainIn = async (req: Request) => {
      const d = (await deps.accounts.listSsoDomains(org(req).tenantId)).find((x) => x.id === req.params.domainId);
      if (!d) throw errors.notFound('Domain not found.', 'domain_not_found');
      return d;
    };

    auth.get(
      '/api/auth/sso',
      asyncHandler(async (req, res) => {
        const q = parse(z.object({ email: z.email().max(254) }), req.query);
        const sso = await ssoFor(q.email);
        if (!sso) throw errors.notFound('Single sign-on is not set up for this email domain.', 'sso_not_configured');
        res.set('cache-control', 'no-store').json({ provider_id: sso.providerId, type: sso.type, display_name: sso.displayName });
      }),
    );

    app.get(
      `${o}/sso`,
      asyncHandler(async (req, res) => {
        need(req, 'ADMIN');
        const { tenantId } = org(req);
        const [domains, conn] = await Promise.all([deps.accounts.listSsoDomains(tenantId), deps.accounts.getSsoConnection(tenantId)]);
        res.json({
          available: limitsOf(org(req).org).sso,
          domains: domains.map(domainJson),
          connection: conn ? { provider_id: conn.providerId, type: conn.type, display_name: conn.displayName, enabled: conn.enabled } : null,
          saml: { acs_url: deps.samlCallbackUrl, entity_id: deps.samlRpEntityId },
        });
      }),
    );

    app.post(
      `${o}/sso/domains`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        planAllows(req);
        const b = parse(domainBody, req.body);
        const { tenantId } = org(req);
        if ((await deps.accounts.listSsoDomains(tenantId)).length >= 10) throw new ApiError(409, 'An organization can claim at most 10 domains.', 'invalid_request_error', 'domain_limit');
        const d = await deps.accounts.addSsoDomain(tenantId, b.domain, randomBytes(24).toString('base64url'));
        await kit.audit(req, { tenantId, action: 'sso.domain_add', targetType: 'sso_domain', targetId: d.id, metadata: { domain: d.domain } });
        res.status(201).json(domainJson(d));
      }),
    );

    app.post(
      `${o}/sso/domains/:domainId/verify`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const d = await domainIn(req);
        planAllows(req);
        if (d.verifiedAt) return void res.json(domainJson(d));
        await kit.limit(`sso-verify:${d.tenantId}`, 10, 60_000);
        let records: string[][];
        try {
          records = await lookupTxt(`${TXT_PREFIX}.${d.domain}`);
        } catch {
          records = [];
        }
        // A TXT record can be split into several strings; join them before comparing.
        if (!records.some((parts) => parts.join('').trim() === txtValue(d.verificationToken))) {
          throw new ApiError(400, `No matching TXT record at ${TXT_PREFIX}.${d.domain} yet. DNS changes can take a while to appear.`, 'invalid_request_error', 'dns_record_not_found');
        }
        const verified = await store(deps.accounts.markSsoDomainVerified(d.tenantId, d.id, new Date(kit.now())));
        if (!verified) throw errors.notFound('Domain not found.', 'domain_not_found');
        await kit.audit(req, { tenantId: d.tenantId, action: 'sso.domain_verify', targetType: 'sso_domain', targetId: d.id, metadata: { domain: d.domain } });
        res.json(domainJson(verified));
      }),
    );

    app.delete(
      `${o}/sso/domains/:domainId`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const d = await domainIn(req);
        await deps.accounts.deleteSsoDomain(d.tenantId, d.id);
        await kit.audit(req, { tenantId: d.tenantId, action: 'sso.domain_remove', targetType: 'sso_domain', targetId: d.id, metadata: { domain: d.domain } });
        res.status(204).end();
      }),
    );

    app.put(
      `${o}/sso/connection`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        planAllows(req);
        const b = parse(connectionBody, req.body);
        const { tenantId } = org(req);
        if (!(await deps.accounts.listSsoDomains(tenantId)).some((d) => d.verifiedAt)) {
          throw new ApiError(409, 'Verify at least one email domain first.', 'invalid_request_error', 'domain_not_verified');
        }
        const existing = await deps.accounts.getSsoConnection(tenantId);
        const providerId = providerIdFor(b.type, tenantId);
        try {
          if (existing && existing.providerId !== providerId) await deps.identity.deleteSsoProvider(existing.providerId);
          await deps.identity.upsertSsoProvider(
            b.type === 'oidc'
              ? { type: 'oidc', providerId, displayName: b.display_name, issuer: b.issuer, clientId: b.client_id, clientSecret: b.client_secret }
              : { type: 'saml', providerId, displayName: b.display_name, idpEntityId: b.idp_entity_id, ssoUrl: b.sso_url, x509Certificates: b.x509_certificates, rpEntityId: deps.samlRpEntityId, callbackUrl: deps.samlCallbackUrl },
          );
        } catch (err) {
          deps.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'identity platform provider update failed');
          throw new ApiError(502, 'Identity Platform refused the SSO settings. Check them, and that Identity Platform is enabled for the project.', 'server_error', 'sso_provider_error');
        }
        const conn = await deps.accounts.setSsoConnection({ tenantId, providerId, type: b.type, displayName: b.display_name, enabled: b.enabled });
        // The client secret and certificates go to Identity Platform only; never logged or stored here.
        await kit.audit(req, { tenantId, action: 'sso.connection_set', targetType: 'sso_connection', targetId: providerId, metadata: { type: b.type, enabled: b.enabled } });
        res.json({ provider_id: conn.providerId, type: conn.type, display_name: conn.displayName, enabled: conn.enabled });
      }),
    );

    app.delete(
      `${o}/sso/connection`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const { tenantId } = org(req);
        const conn = await deps.accounts.getSsoConnection(tenantId);
        if (!conn) throw errors.notFound('No SSO connection.', 'sso_connection_not_found');
        try {
          await deps.identity.deleteSsoProvider(conn.providerId);
        } catch {
          throw new ApiError(502, 'Identity Platform did not remove the provider. Please retry.', 'server_error', 'sso_provider_error');
        }
        await deps.accounts.deleteSsoConnection(tenantId);
        await kit.audit(req, { tenantId, action: 'sso.connection_remove', targetType: 'sso_connection', targetId: conn.providerId });
        res.status(204).end();
      }),
    );
  };

  return { extend, checkSignIn, afterSignIn };
}
