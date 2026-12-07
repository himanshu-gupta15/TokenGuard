import { PrismaAccountsStore } from '../../src/accounts/prismaStore.js';
import { PrismaBillingStore } from '../../src/billing/prismaStore.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import { defineAccountsPhase11Contract, defineBillingContract } from '../contract/billing.contract.js';
import { prisma, resetDatabases } from './helpers.js';

const fixture = async () => {
  await resetDatabases();
  return { store: new PrismaStore(prisma), accounts: new PrismaAccountsStore(prisma), billing: new PrismaBillingStore(prisma) };
};
defineBillingContract('postgres', fixture);
defineAccountsPhase11Contract('postgres', fixture);
