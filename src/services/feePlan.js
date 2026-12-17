// Turns a fee plan chosen at enrollment into due dates.
// Lump sum: the whole fee, due on the date given (default today).
// Installments: a down payment due today, then equal monthly installments, each to be paid
// between the 1st and the FEE_DUE_DAY (default 10th) of its month.
import { z } from 'zod';
import { HttpError } from '../lib/http.js';

// Fields an enrollment form sends for its fee plan (all optional: no plan means no due dates).
export const PlanFields = {
  feePlan: z.enum(['LUMP_SUM', 'INSTALLMENTS']).optional().nullable(),
  downPayment: z.coerce.number().nonnegative().optional().nullable(),
  installmentCount: z.coerce.number().int().optional().nullable(),
  firstMonth: z.string().regex(/^\d{4}-\d{2}$/).optional().nullable(),
  lumpSumDue: z.string().optional().nullable(),
};

export const dueDay = () => Math.min(28, Math.max(1, Number(process.env.FEE_DUE_DAY || 10)));

// "2027-01" -> Date for the due day of that month (local noon, so time zones never shift the day).
function dueIn(year, month) {
  return new Date(year, month, dueDay(), 12);
}

export function firstMonthDefault(from = new Date()) {
  const d = new Date(from.getFullYear(), from.getMonth() + 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function buildPlan({ net, feePlan, downPayment = 0, installmentCount, firstMonth, lumpSumDue, downPaymentDue }) {
  net = Math.round(Number(net) * 100) / 100;
  if (!feePlan || net <= 0) return [];
  const today = new Date(); today.setHours(12, 0, 0, 0);
  if (feePlan === 'LUMP_SUM') {
    return [{ amount: net, dueDate: lumpSumDue ? new Date(`${String(lumpSumDue).slice(0, 10)}T12:00:00`) : today, note: 'Full fee (lump sum)' }];
  }
  const down = Math.round(Number(downPayment || 0) * 100) / 100;
  const n = Number(installmentCount);
  if (!Number.isInteger(n) || n < 1 || n > 24) throw new HttpError(400, 'Choose between 1 and 24 monthly installments');
  if (down < 0 || down >= net) throw new HttpError(400, 'The down payment must be less than the net fee');
  const [y, m] = String(firstMonth || firstMonthDefault()).split('-').map(Number);
  if (!y || !m) throw new HttpError(400, 'Pick the month of the first installment');
  const rows = [];
  if (down > 0) rows.push({ amount: down, dueDate: downPaymentDue ? new Date(downPaymentDue) : today, note: 'Down payment' });
  const rest = net - down;
  const each = Math.floor(rest / n);
  for (let k = 0; k < n; k += 1) {
    const amount = k === n - 1 ? Math.round((rest - each * (n - 1)) * 100) / 100 : each;
    rows.push({ amount, dueDate: dueIn(y, m - 1 + k), note: `Installment ${k + 1} of ${n}` });
  }
  return rows;
}
