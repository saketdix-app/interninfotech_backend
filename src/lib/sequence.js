// Atomic running numbers kept in the Sequence table. The UPDATE holds a row lock until the
// transaction ends, so two requests can never get the same number.
import { prisma } from './prisma.js';

export function nextSeq(name) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT IGNORE INTO \`Sequence\` (\`name\`, \`value\`) VALUES (${name}, 0)`;
    await tx.$executeRaw`UPDATE \`Sequence\` SET \`value\` = \`value\` + 1 WHERE \`name\` = ${name}`;
    const [row] = await tx.$queryRaw`SELECT \`value\` AS v FROM \`Sequence\` WHERE \`name\` = ${name}`;
    return Number(row.v);
  });
}
