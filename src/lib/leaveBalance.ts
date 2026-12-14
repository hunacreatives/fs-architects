import { supabase } from './supabase';

// One place for VL/SL balance math, shared by the admin Leave Balances tab, the
// admin review modal and the employee Time Off page so they never disagree.
// Balance = yearly allowance (hub_users.annual_pto_days / annual_sick_days)
//         + this year's credits HR added or removed (hub_leave_adjustments, kind 'credit')
//         − approved VL/SL taken this year.

export const DEFAULT_VL = 15;
export const DEFAULT_SL = 10;

export type LeaveKind = 'vl' | 'sl';

export interface LeaveAdjustment {
  id: number;
  user_id: string;
  year: number;
  leave_type: LeaveKind;
  kind: 'credit' | 'allowance';
  days: number;
  from_days: number | null;
  to_days: number | null;
  reason: string;
  created_by: string | null;
  created_at: string;
}

const WEEKDAY_TOKENS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DEFAULT_WORK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];

// Count scheduled work days in an inclusive range, skipping the employee's rest
// days (weekends or whatever their work_days exclude). DOLE leave entitlements are
// measured in working days, so a leave spanning a weekend must not over-deduct.
export const workingDaysBetween = (start: string, end: string, workDays?: string[] | null) => {
  const set = new Set((workDays && workDays.length ? workDays : DEFAULT_WORK_DAYS).map((d) => d.toLowerCase()));
  const s = new Date(start + 'T12:00:00');
  const e = new Date(end + 'T12:00:00');
  if (isNaN(s.getTime()) || isNaN(e.getTime()) || e < s) return 0;
  let count = 0;
  for (const d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
    if (set.has(WEEKDAY_TOKENS[d.getDay()])) count++;
  }
  return count;
};

type LeaveRow = { type: string; start_date: string; end_date: string; half_day?: boolean | null };

// Approved VL and SL days taken, from rows already filtered to one person, one year, approved.
export const leaveDaysUsed = (leaves: LeaveRow[], workDays?: string[] | null) => {
  let vl = 0, sl = 0;
  for (const l of leaves) {
    const d = l.half_day ? 0.5 : workingDaysBetween(l.start_date, l.end_date, workDays);
    if (l.type === 'pto' || l.type === 'vacation') vl += d;
    else if (l.type === 'sick') sl += d;
  }
  return { vl, sl };
};

export const allowanceOf = (u: { annual_pto_days?: number | null; annual_sick_days?: number | null } | null | undefined) => ({
  vl: Number(u?.annual_pto_days ?? DEFAULT_VL),
  sl: Number(u?.annual_sick_days ?? DEFAULT_SL),
});

// Net credits per leave type from a person's adjustment rows for one year.
export const creditTotals = (rows: LeaveAdjustment[]) => {
  let vl = 0, sl = 0;
  for (const r of rows) {
    if (r.kind !== 'credit') continue;
    if (r.leave_type === 'vl') vl += Number(r.days);
    else sl += Number(r.days);
  }
  return { vl, sl };
};

// Adjustment rows (credits + allowance edits) for one year, grouped by employee,
// newest first. Pass userIds to limit the read; omit it to read everyone the
// caller can see (admins: all; employees: their own).
export async function fetchLeaveAdjustments(year: number, userIds?: string[]) {
  let q = supabase.from('hub_leave_adjustments').select('*').eq('year', year).order('created_at', { ascending: false });
  if (userIds) q = q.in('user_id', userIds);
  const { data, error } = await q;
  // Before the SQL is run the table won't exist; treat that as "no credits" so balances still show.
  if (error) return {} as Record<string, LeaveAdjustment[]>;
  const byUser: Record<string, LeaveAdjustment[]> = {};
  for (const r of (data as LeaveAdjustment[]) || []) (byUser[r.user_id] ||= []).push(r);
  return byUser;
}

// "+2", "−0.5" — signed day counts for credit chips and history lines.
export const signedDays = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)}`;
