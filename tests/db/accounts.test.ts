import { PrismaAccountsStore } from '../../src/accounts/prismaStore.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import { defineAccountsContract } from '../contract/accounts.contract.js';
import { prisma, resetDatabases } from './helpers.js';

defineAccountsContract('postgres', async () => {
  await resetDatabases();
  return { store: new PrismaStore(prisma), accounts: new PrismaAccountsStore(prisma) };
});
