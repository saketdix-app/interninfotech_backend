// One-time switch from `prisma db push` to migrations. A database whose tables were made
// with db push already matches prisma/migrations/0_init, so mark that migration as applied
// (without running it). On a new, empty database it does nothing and `migrate deploy` runs
// 0_init for real. Safe to run any number of times.
import { execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const tableExists = async (name) => {
  const rows = await prisma.$queryRaw`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ${name}`;
  return Number(rows[0].n) > 0;
};

try {
  const hasTables = await tableExists('User');
  let baselined = false;
  if (await tableExists('_prisma_migrations')) {
    const rows = await prisma.$queryRaw`SELECT COUNT(*) AS n FROM _prisma_migrations WHERE migration_name = '0_init'`;
    baselined = Number(rows[0].n) > 0;
  }
  await prisma.$disconnect();
  if (hasTables && !baselined) {
    console.log('Existing database found: marking 0_init as applied');
    execFileSync('npx', ['prisma', 'migrate', 'resolve', '--applied', '0_init'], { stdio: 'inherit' });
  } else {
    console.log(hasTables ? 'Baseline already recorded' : 'Empty database: migrate deploy will create the tables');
  }
} catch (e) {
  await prisma.$disconnect();
  console.error(e.message);
  process.exit(1);
}
