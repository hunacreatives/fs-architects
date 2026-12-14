import { useEffect, useState } from 'react';
import AdminLayout from '@/pages/hub/components/AdminLayout';
import HubAvatar from '@/pages/hub/components/HubAvatar';
import { useAuth } from '@/contexts/AuthContext';
import { useDemo } from '@/contexts/DemoContext';
import { supabase } from '@/lib/supabase';
import { HubTimeOff, HubUser } from '@/lib/types';
import { logAudit } from '@/lib/audit';
import { DEMO_TIME_OFF } from '@/lib/demoData';
import { fetchUserFinanceMap } from '@/lib/userFinance';
import { isPaidLeaveType } from '@/lib/payrollUtils';
import {
  allowanceOf, creditTotals, fetchLeaveAdjustments, leaveDaysUsed, signedDays, workingDaysBetween,
  type LeaveAdjustment, type LeaveKind,
} from '@/lib/leaveBalance';

const typeLabels: Record<string, string> = {
  pto: 'Vacation (VL)', vacation: 'Vacation (VL)', sick: 'Sick (SL)',
  birthday: 'Birthday', sil: 'SIL',
  emergency: 'Emergency', unpaid: 'Unpaid',
  maternity: 'Maternity', paternity: 'Paternity',
  solo_parent: 'Solo Parent', women_special: "Women's Special", vawc: 'VAWC',
  other: 'Other',
};
const typeColors: Record<string, string> = {
  pto: 'bg-sky-100 text-sky-700', vacation: 'bg-sky-100 text-sky-700',
  sick: 'bg-rose-100 text-rose-700',
  birthday: 'bg-pink-100 text-pink-700',
  sil: 'bg-teal-100 text-teal-700',
  emergency: 'bg-slate-100 text-[#1c2b3a]',
  unpaid: 'bg-gray-100 text-gray-600',
  maternity: 'bg-purple-100 text-purple-700',
  paternity: 'bg-indigo-100 text-indigo-700',
  solo_parent: 'bg-orange-100 text-orange-700',
  women_special: 'bg-fuchsia-100 text-fuchsia-700',
  vawc: 'bg-rose-100 text-rose-800',
  other: 'bg-purple-100 text-purple-700',
};
const statusColors: Record<string, string> = {
  pending: 'bg-amber-100 text-amber-700',
  forwarded: 'bg-purple-100 text-purple-700',
  approved: 'bg-emerald-100 text-emerald-700',
  rejected: 'bg-rose-100 text-rose-700',
};
const statusLabels: Record<string, string> = {
  pending: 'Pending', forwarded: 'Forwarded', approved: 'Approved', rejected: 'Rejected',
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Semi-monthly pay periods (1–15, 16–end) a date range touches, as short labels.
const payPeriodsSpanned = (start: string, end: string): string[] => {
  const s = new Date(start + 'T12:00:00');
  const e = new Date(end + 'T12:00:00');
  if (isNaN(s.getTime()) || isNaN(e.getTime()) || e < s) return [];
  const labels: string[] = [];
  const cur = new Date(s.getFullYear(), s.getMonth(), 1);
  while (cur <= e) {
    const y = cur.getFullYear(), m = cur.getMonth();
    const lastDay = new Date(y, m + 1, 0).getDate();
    if (s <= new Date(y, m, 15, 12) && e >= new Date(y, m, 1, 12)) labels.push(`${MONTHS_SHORT[m]} 1–15`);
    if (s <= new Date(y, m, lastDay, 12) && e >= new Date(y, m, 16, 12)) labels.push(`${MONTHS_SHORT[m]} 16–${lastDay}`);
    cur.setMonth(cur.getMonth() + 1);
  }
  return labels;
};

// One employee's row on the Leave Balances tab. Totals = allowance + this year's credits.
type BalanceRow = {
  id: string; full_name: string; avatar_url: string | null; department: string | null; role: string;
  vlAllowance: number; slAllowance: number; vlCredit: number; slCredit: number;
  vlTotal: number; slTotal: number; ptoUsed: number; sickUsed: number; ptoLeft: number; sickLeft: number;
  history: LeaveAdjustment[];
};

const money = (n: number, currency: string) => `${currency === 'USD' ? '$' : '₱'}${Math.round(n).toLocaleString()}`;

export default function AdminTimeOffPage() {
  const { hubUser } = useAuth();
  const { isDemo } = useDemo();
  // HR/admin (Francis Yu) is the leave approver and decides directly — the old
  // "HR forwards to owner (Fretz) for final approval" step was removed Dec 2026
  // at FS's request. Anyone who can open this admin page can approve/reject.

  const [tab, setTab] = useState<'requests' | 'blackouts' | 'balances'>('requests');
  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [balancesLoading, setBalancesLoading] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});
  // Leave credits modal (edit allowance / add credits / history) for one employee
  const [managingId, setManagingId] = useState<string | null>(null);
  const [allowanceForm, setAllowanceForm] = useState({ vl: '', sl: '' });
  const [creditForm, setCreditForm] = useState<{ type: LeaveKind; sign: 1 | -1; days: string; reason: string }>({ type: 'vl', sign: 1, days: '', reason: '' });
  const [creditSaving, setCreditSaving] = useState<null | 'allowance' | 'credit' | number>(null);
  const [creditError, setCreditError] = useState('');
  const managing = balances.find((b) => b.id === managingId) || null;
  const [requests, setRequests] = useState<HubTimeOff[]>([]);
  const [statusFilter, setStatusFilter] = useState('pending');
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<HubTimeOff | null>(null);
  const [modalInfo, setModalInfo] = useState<null | {
    currency: string; dailyRate: number; paid: boolean; estPay: number;
    vlUsed: number; slUsed: number; vlLimit: number; slLimit: number;
    teamOverlap: { name: string; start: string; end: string }[];
    blackout: { reason: string | null; start_date: string; end_date: string } | null;
    periods: string[];
  }>(null);
  const [hrNotes, setHrNotes] = useState('');
  const [updating, setUpdating] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkUpdating, setBulkUpdating] = useState(false);

  // Blackout dates
  const [blackouts, setBlackouts] = useState<any[]>([]);
  const [bdForm, setBdForm] = useState({ start_date: '', end_date: '', reason: '' });
  const [bdSaving, setBdSaving] = useState(false);

  const fetchRequests = async () => {
    setLoading(true);
    let q = supabase
      .from('hub_time_off')
      .select('*, hub_users!contractor_id(full_name, avatar_url, department, start_date, work_days, annual_pto_days, annual_sick_days, currency, payment_type)')
      .order('created_at', { ascending: false });
    // 'forwarded' is a legacy status from the old HR→owner step; those rows
    // still need a decision, so they live in the Pending queue.
    if (statusFilter === 'pending') q = q.in('status', ['pending', 'forwarded']);
    else if (statusFilter !== 'all') q = q.eq('status', statusFilter);
    const { data } = await q;
    setRequests((data as HubTimeOff[]) ?? []);
    setLoading(false);
  };

  const fetchBlackouts = async () => {
    const { data } = await supabase.from('hub_blackout_dates').select('*').order('start_date');
    setBlackouts(data ?? []);
  };

  const fetchBalances = async (quiet = false) => {
    if (!quiet) setBalancesLoading(true);
    const year = new Date().getFullYear();
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    // Everyone who files leave: employees plus admin/HR staff (Francis Yu included).
    // Developer and test accounts stay out.
    const [usersRes, leavesRes, adjByUser, namesRes] = await Promise.all([
      supabase.from('hub_users').select('id, full_name, role, avatar_url, department, start_date, annual_pto_days, annual_sick_days, work_days')
        .eq('status', 'active').in('role', ['contractor', 'admin', 'hr']).neq('is_developer', true).order('full_name'),
      supabase.from('hub_time_off').select('contractor_id, type, status, start_date, end_date, half_day').gte('start_date', yearStart).lte('start_date', yearEnd).eq('status', 'approved'),
      fetchLeaveAdjustments(year),
      supabase.from('hub_users').select('id, full_name'),
    ]);

    const leavesByUser: Record<string, any[]> = {};
    for (const l of leavesRes.data || []) {
      if (!leavesByUser[l.contractor_id]) leavesByUser[l.contractor_id] = [];
      leavesByUser[l.contractor_id].push(l);
    }

    const result: BalanceRow[] = (usersRes.data || [])
      .filter((u: any) => !(u.full_name || '').toLowerCase().includes('testing'))
      .map((u: any) => {
        const allowance = allowanceOf(u);
        const history = adjByUser[u.id] || [];
        const credit = creditTotals(history);
        const used = leaveDaysUsed(leavesByUser[u.id] || [], u.work_days);
        const vlTotal = allowance.vl + credit.vl;
        const slTotal = allowance.sl + credit.sl;
        return {
          id: u.id, full_name: u.full_name, avatar_url: u.avatar_url ?? null, department: u.department ?? null, role: u.role,
          vlAllowance: allowance.vl, slAllowance: allowance.sl, vlCredit: credit.vl, slCredit: credit.sl,
          vlTotal, slTotal, ptoUsed: used.vl, sickUsed: used.sl,
          // Left can go negative when leave was approved past the balance — shown in red so HR can fix it.
          ptoLeft: vlTotal - used.vl, sickLeft: slTotal - used.sl,
          history,
        };
      });

    const nameMap: Record<string, string> = {};
    for (const n of namesRes.data || []) nameMap[n.id] = n.full_name;
    setNames(nameMap);
    setBalances(result);
    setBalancesLoading(false);
  };

  const openManage = (b: BalanceRow) => {
    setManagingId(b.id);
    setAllowanceForm({ vl: String(b.vlAllowance), sl: String(b.slAllowance) });
    setCreditForm({ type: 'vl', sign: 1, days: '', reason: '' });
    setCreditError('');
  };

  // Yearly allowance: goes through set_leave_allowance() so HR can change just these two numbers.
  const saveAllowance = async () => {
    if (!managing) return;
    const vl = Number(allowanceForm.vl), sl = Number(allowanceForm.sl);
    if (!Number.isInteger(vl) || !Number.isInteger(sl) || vl < 0 || sl < 0 || vl > 365 || sl > 365) {
      setCreditError('Allowances must be whole days between 0 and 365.');
      return;
    }
    setCreditSaving('allowance');
    setCreditError('');
    const changes: { type: LeaveKind; from: number; to: number }[] = [];
    if (vl !== managing.vlAllowance) changes.push({ type: 'vl', from: managing.vlAllowance, to: vl });
    if (sl !== managing.slAllowance) changes.push({ type: 'sl', from: managing.slAllowance, to: sl });
    for (const c of changes) {
      const { error } = await supabase.rpc('set_leave_allowance', { p_user_id: managing.id, p_type: c.type, p_days: c.to });
      if (error) { setCreditError(error.message); setCreditSaving(null); return; }
      logAudit({
        actor_id: hubUser?.id, actor_name: hubUser?.full_name, action: 'leave_allowance_changed',
        entity_type: 'hub_users', entity_id: managing.id,
        description: `${managing.full_name}: yearly ${c.type.toUpperCase()} allowance ${c.from} → ${c.to} days`,
      }).catch(() => {});
    }
    await fetchBalances(true);
    setCreditSaving(null);
  };

  const addCredit = async () => {
    if (!managing || !hubUser) return;
    const n = Number(creditForm.days);
    if (!creditForm.days || !isFinite(n) || n <= 0 || n > 365 || Math.round(n * 2) !== n * 2) {
      setCreditError('Enter days in whole or half days, e.g. 1, 2 or 0.5.');
      return;
    }
    if (!creditForm.reason.trim()) { setCreditError('Add a reason so the employee knows why.'); return; }
    const days = n * creditForm.sign;
    setCreditSaving('credit');
    setCreditError('');
    const { error } = await supabase.from('hub_leave_adjustments').insert({
      user_id: managing.id, year: new Date().getFullYear(), leave_type: creditForm.type, kind: 'credit',
      days, reason: creditForm.reason.trim(), created_by: hubUser.id,
    });
    if (error) { setCreditError(error.message); setCreditSaving(null); return; }
    logAudit({
      actor_id: hubUser.id, actor_name: hubUser.full_name, action: 'leave_credit_added',
      entity_type: 'hub_users', entity_id: managing.id,
      description: `${managing.full_name}: ${signedDays(days)} ${creditForm.type.toUpperCase()} — ${creditForm.reason.trim()}`,
    }).catch(() => {});
    setCreditForm({ type: creditForm.type, sign: 1, days: '', reason: '' });
    await fetchBalances(true);
    setCreditSaving(null);
  };

  const removeCredit = async (a: LeaveAdjustment) => {
    if (!managing) return;
    if (!window.confirm(`Remove ${signedDays(Number(a.days))} ${a.leave_type.toUpperCase()} (${a.reason})?`)) return;
    setCreditSaving(a.id);
    setCreditError('');
    const { error } = await supabase.from('hub_leave_adjustments').delete().eq('id', a.id);
    if (error) { setCreditError(error.message); setCreditSaving(null); return; }
    logAudit({
      actor_id: hubUser?.id, actor_name: hubUser?.full_name, action: 'leave_credit_removed',
      entity_type: 'hub_users', entity_id: managing.id,
      description: `${managing.full_name}: removed ${signedDays(Number(a.days))} ${a.leave_type.toUpperCase()} — ${a.reason}`,
    }).catch(() => {});
    await fetchBalances(true);
    setCreditSaving(null);
  };

  useEffect(() => {
    if (isDemo) {
      const filtered = statusFilter === 'all' ? DEMO_TIME_OFF
        : statusFilter === 'pending' ? DEMO_TIME_OFF.filter(r => r.status === 'pending' || r.status === 'forwarded')
        : DEMO_TIME_OFF.filter(r => r.status === statusFilter);
      setRequests(filtered);
      setLoading(false);
      return;
    }
    fetchRequests();
  }, [isDemo, statusFilter]);
  useEffect(() => { fetchBlackouts(); }, []);
  useEffect(() => { if (tab === 'balances') fetchBalances(); }, [tab]);

  const days = (r: HubTimeOff) =>
    r.half_day ? 0.5 : workingDaysBetween(r.start_date, r.end_date, (r.hub_users as any)?.work_days);

  // Load the review-modal context (pay impact, leave balance, blackout & team
  // overlaps) whenever a request is opened.
  useEffect(() => {
    if (!selected) { setModalInfo(null); return; }
    let cancelled = false;
    const u = selected.hub_users as any;
    const cid = selected.contractor_id as string;
    const wd = days(selected);
    const year = new Date(selected.start_date + 'T12:00:00').getFullYear();
    (async () => {
      const [finMap, ownLeaves, teamLeaves, adj] = await Promise.all([
        fetchUserFinanceMap([cid]).catch(() => ({} as any)),
        supabase.from('hub_time_off').select('type, start_date, end_date, half_day')
          .eq('contractor_id', cid).eq('status', 'approved')
          .gte('start_date', `${year}-01-01`).lte('start_date', `${year}-12-31`),
        supabase.from('hub_time_off').select('start_date, end_date, hub_users!contractor_id(full_name)')
          .eq('status', 'approved').neq('contractor_id', cid)
          .lte('start_date', selected.end_date).gte('end_date', selected.start_date),
        fetchLeaveAdjustments(year, [cid]),
      ]);
      if (cancelled) return;
      const fin = (finMap as any)[cid] || {};
      const paymentType = fin.payment_type || u?.payment_type || 'hourly';
      const isFixed = paymentType === 'fixed' || paymentType === 'fixed_flexible';
      // Daily rate: fixed → monthly / 22 working days (code uses 176 monthly hrs);
      // hourly → hourly_rate × 8 paid hours.
      const dailyRate = isFixed ? (Number(fin.monthly_rate) || 0) / 22 : (Number(fin.hourly_rate) || 0) * 8;
      const currency = fin.currency || u?.currency || 'PHP';
      const { vl: vlUsed, sl: slUsed } = leaveDaysUsed(ownLeaves.data || [], u?.work_days);
      const allowance = allowanceOf(u);
      const credit = creditTotals(adj[cid] || []);
      const teamOverlap = (teamLeaves.data || []).map((t: any) => ({
        name: t.hub_users?.full_name || 'Someone', start: t.start_date, end: t.end_date,
      }));
      const blackout = (blackouts || []).find((b: any) =>
        selected.start_date <= b.end_date && selected.end_date >= b.start_date) || null;
      setModalInfo({
        currency, dailyRate, paid: isPaidLeaveType(selected.type), estPay: dailyRate * wd,
        vlUsed, slUsed,
        vlLimit: allowance.vl + credit.vl, slLimit: allowance.sl + credit.sl,
        teamOverlap, blackout, periods: payPeriodsSpanned(selected.start_date, selected.end_date),
      });
    })();
    return () => { cancelled = true; };
  }, [selected, blackouts]);

  const openReview = (r: HubTimeOff) => {
    setSelected(r);
    setHrNotes(r.hr_notes || r.admin_notes || '');
  };

  // HR/admin approves/rejects
  const decide = async (status: 'approved' | 'rejected') => {
    if (!selected) return;
    setUpdating(true);
    const { error } = await supabase.from('hub_time_off').update({
      status,
      admin_notes: hrNotes,
      hr_notes: hrNotes,
    }).eq('id', selected.id);
    if (error) {
      console.error('decide failed', error);
      alert(`Could not ${status === 'approved' ? 'approve' : 'reject'} this request. Please try again.`);
      setUpdating(false);
      return;
    }
    logAudit({ actor_id: hubUser?.id, actor_name: hubUser?.full_name, action: status === 'approved' ? 'approve' : 'reject', entity_type: 'time_off', entity_id: String(selected.id), description: `${status === 'approved' ? 'Approved' : 'Rejected'} ${selected.type} request from ${(selected as any).hub_users?.full_name} (${selected.start_date} – ${selected.end_date})` });
    if (selected?.contractor_id) {
      supabase.functions.invoke('notify-timeoff-decision', {
        body: {
          contractor_id: selected.contractor_id,
          leave_type: selected.type,
          start_date: selected.start_date,
          end_date: selected.end_date,
          decision: status,
        },
      }).catch(console.error);
    }
    setUpdating(false);
    setSelected(null);
    fetchRequests();
  };

  const addBlackout = async () => {
    if (!bdForm.start_date || !bdForm.end_date) return;
    setBdSaving(true);
    await supabase.from('hub_blackout_dates').insert({
      ...bdForm,
      created_by: hubUser?.id,
    });
    setBdForm({ start_date: '', end_date: '', reason: '' });
    setBdSaving(false);
    fetchBlackouts();
  };

  const deleteBlackout = async (id: number) => {
    await supabase.from('hub_blackout_dates').delete().eq('id', id);
    fetchBlackouts();
  };

  const bulkDecide = async (status: 'approved' | 'rejected') => {
    if (selectedIds.size === 0) return;
    setBulkUpdating(true);
    await supabase.from('hub_time_off').update({ status, admin_notes: null }).in('id', Array.from(selectedIds));
    logAudit({ actor_id: hubUser?.id, actor_name: hubUser?.full_name, action: status === 'approved' ? 'approve' : 'reject', entity_type: 'time_off', description: `Bulk ${status} ${selectedIds.size} leave request(s)` });
    const selectedRequests = requests.filter(r => r.id != null && selectedIds.has(r.id));
    for (const r of selectedRequests) {
      if (r.contractor_id) {
        supabase.functions.invoke('notify-timeoff-decision', {
          body: {
            contractor_id: r.contractor_id,
            leave_type: r.type,
            start_date: r.start_date,
            end_date: r.end_date,
            decision: status,
          },
        }).catch(console.error);
      }
    }
    setSelectedIds(new Set());
    setBulkUpdating(false);
    fetchRequests();
  };

  const toggleSelect = (id: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === requests.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(requests.map(r => r.id!)));
    }
  };

  const filterTabs = ['pending', 'approved', 'rejected', 'all'];

  return (
    <AdminLayout title="Time Off">
      <div className="space-y-4">

        {/* Tab: Requests / Blackouts / Balances */}
        <div className="overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0">
        <div className="flex gap-1 bg-gray-100 p-1 rounded-xl w-max sm:w-fit">
          {[{ key: 'requests', label: 'Leave Requests' }, { key: 'blackouts', label: 'Blackout Dates' }, { key: 'balances', label: 'Leave Balances' }].map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key as any)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer whitespace-nowrap ${
                tab === t.key ? 'bg-white text-[#111827] shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        </div>

        {tab === 'requests' && (
          <>
            {/* Status filter */}
            <div className="flex items-center justify-between gap-3">
              <div className="overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0 flex-1">
                <div className="flex gap-1 bg-gray-100 p-1 rounded-xl w-max sm:w-fit">
                  {filterTabs.map((s) => (
                    <button key={s} onClick={() => { setStatusFilter(s); setSelectedIds(new Set()); }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer whitespace-nowrap capitalize ${
                        statusFilter === s ? 'bg-white text-[#111827] shadow-sm' : 'text-gray-500 hover:text-gray-700'
                      }`}>
                      {s === 'all' ? 'All' : statusLabels[s]}
                    </button>
                  ))}
                </div>
              </div>
              <span className="text-xs text-gray-400 flex-shrink-0">{requests.length} request{requests.length !== 1 ? 's' : ''}</span>
            </div>

            {/* Bulk action bar */}
            {selectedIds.size > 0 && (
              <div className="flex items-center gap-3 px-4 py-2.5 bg-[#111827] rounded-xl">
                <span className="text-xs text-white/60 flex-1">{selectedIds.size} selected</span>
                <button onClick={() => bulkDecide('approved')} disabled={bulkUpdating}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-500 text-white rounded-lg hover:bg-emerald-600 disabled:opacity-50 cursor-pointer transition-colors">
                  <i className="ri-check-line"></i> Approve All
                </button>
                <button onClick={() => bulkDecide('rejected')} disabled={bulkUpdating}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-rose-500 text-white rounded-lg hover:bg-rose-600 disabled:opacity-50 cursor-pointer transition-colors">
                  <i className="ri-close-line"></i> Reject All
                </button>
                <button onClick={() => setSelectedIds(new Set())} className="text-white/40 hover:text-white cursor-pointer transition-colors">
                  <i className="ri-close-line text-sm"></i>
                </button>
              </div>
            )}

            {loading ? (
              <div className="flex justify-center py-12"><i className="ri-loader-4-line animate-spin text-xl text-gray-400"></i></div>
            ) : requests.length === 0 ? (
              <div className="bg-white border border-gray-100 rounded-xl p-10 text-center">
                <i className="ri-calendar-check-line text-3xl text-gray-200 mb-2 block"></i>
                <p className="text-sm text-gray-400">No {statusFilter !== 'all' ? statusFilter : ''} requests</p>
              </div>
            ) : (
              <div className="bg-white border border-gray-100 rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-gray-100">
                      <th className="px-4 py-3 w-8">
                        <input type="checkbox" checked={requests.length > 0 && selectedIds.size === requests.length} onChange={toggleSelectAll} className="cursor-pointer" />
                      </th>
                      {['Employee', 'Type', 'Dates', 'Days', 'Status', 'Filed', ''].map((h) => (
                        <th key={h} className="text-left text-xs font-medium text-gray-400 px-4 py-3">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {requests.map((r) => {
                      const u = r.hub_users as HubUser;
                      return (
                        <tr key={r.id} className={`hover:bg-gray-50/50 transition-colors ${selectedIds.has(r.id!) ? 'bg-slate-50/50' : ''}`}>
                          <td className="px-4 py-3.5 w-8">
                            <input type="checkbox" checked={selectedIds.has(r.id!)} onChange={() => toggleSelect(r.id!)} className="cursor-pointer" />
                          </td>
                          <td className="px-4 py-3.5">
                            <div className="flex items-center gap-2.5">
                              <HubAvatar fullName={u?.full_name || '?'} avatarUrl={u?.avatar_url ?? null} size="w-7 h-7" />
                              <div>
                                <p className="text-sm font-medium text-[#111827]">{u?.full_name}</p>
                                <p className="text-xs text-gray-400">{u?.department}</p>
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3.5">
                            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${typeColors[r.type] || 'bg-gray-100 text-gray-600'}`}>
                              {typeLabels[r.type] || r.type}
                            </span>
                          </td>
                          <td className="px-4 py-3.5 text-sm text-gray-600 whitespace-nowrap">
                            {new Date(r.start_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                            {!r.half_day && r.start_date !== r.end_date && (
                              <> – {new Date(r.end_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</>
                            )}
                          </td>
                          <td className="px-4 py-3.5 text-sm text-gray-600">
                            {r.half_day ? '½' : `${days(r)}d`}
                          </td>
                          <td className="px-4 py-3.5">
                            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusColors[r.status]}`}>
                              {statusLabels[r.status] || r.status}
                            </span>
                          </td>
                          <td className="px-4 py-3.5 text-xs text-gray-400 whitespace-nowrap">
                            {new Date(r.created_at!).toLocaleDateString()}
                          </td>
                          <td className="px-4 py-3.5">
                            <button onClick={() => openReview(r)}
                              className="text-xs text-gray-500 hover:text-[#1c2b3a] cursor-pointer transition-colors font-medium whitespace-nowrap">
                              {r.status === 'pending' || r.status === 'forwarded' ? 'Decide' : 'Review'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'blackouts' && (
          <div className="space-y-4">
            {/* Add blackout */}
            <div className="bg-white border border-gray-100 rounded-xl p-5 space-y-4">
              <h3 className="text-sm font-semibold text-[#111827]">Add Blackout Period</h3>
              <p className="text-xs text-gray-400">Employees cannot file PTO or sick leave during blackout dates. Emergencies are exempt.</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700">Start Date</label>
                  <input type="date" value={bdForm.start_date} onChange={(e) => setBdForm({ ...bdForm, start_date: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a]" />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700">End Date</label>
                  <input type="date" value={bdForm.end_date} min={bdForm.start_date} onChange={(e) => setBdForm({ ...bdForm, end_date: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a]" />
                </div>
                <div className="col-span-1 sm:col-span-2 space-y-1">
                  <label className="text-xs font-medium text-gray-700">Reason <span className="text-gray-400 font-normal">(shown to employees)</span></label>
                  <input value={bdForm.reason} onChange={(e) => setBdForm({ ...bdForm, reason: e.target.value })}
                    placeholder="e.g. Client launch period, Q4 crunch"
                    className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a]" />
                </div>
              </div>
              <button onClick={addBlackout} disabled={bdSaving || !bdForm.start_date || !bdForm.end_date}
                className="px-4 py-2 text-sm bg-[#111827] text-white rounded-lg hover:bg-gray-800 disabled:opacity-40 cursor-pointer transition-colors whitespace-nowrap">
                {bdSaving ? 'Adding...' : 'Add Blackout Period'}
              </button>
            </div>

            {/* Blackout list */}
            {blackouts.length === 0 ? (
              <div className="bg-white border border-gray-100 rounded-xl p-8 text-center">
                <i className="ri-calendar-close-line text-3xl text-gray-200 mb-2 block"></i>
                <p className="text-sm text-gray-400">No blackout dates set</p>
              </div>
            ) : (
              <div className="space-y-2">
                {blackouts.map((b) => (
                  <div key={b.id} className="bg-white border border-gray-100 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-[#111827]">
                        {new Date(b.start_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {new Date(b.end_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                      </p>
                      {b.reason && <p className="text-xs text-gray-400 mt-0.5">{b.reason}</p>}
                    </div>
                    <button onClick={() => deleteBlackout(b.id)}
                      className="text-gray-300 hover:text-rose-400 transition-colors cursor-pointer flex-shrink-0">
                      <i className="ri-delete-bin-line text-sm"></i>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'balances' && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-xs text-gray-400">Leave balances for {new Date().getFullYear()} · yearly allowance + credits − approved leave</p>
              <button onClick={() => fetchBalances()} className="text-xs text-gray-400 hover:text-gray-600 cursor-pointer flex items-center gap-1">
                <i className="ri-refresh-line text-xs"></i> Refresh
              </button>
            </div>
            {balancesLoading ? (
              <div className="flex justify-center py-10"><i className="ri-loader-4-line animate-spin text-xl text-gray-400"></i></div>
            ) : balances.length === 0 ? (
              <div className="bg-white border border-gray-100 rounded-xl p-10 text-center">
                <i className="ri-user-line text-3xl text-gray-200 mb-2 block"></i>
                <p className="text-sm text-gray-400">No active employees found</p>
              </div>
            ) : (
              <div className="bg-white border border-gray-100 rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100 bg-gray-50">
                      {['Employee', 'VL Used', 'VL Left', 'SL Used', 'SL Left', ''].map((h, i) => (
                        <th key={i} className="text-left text-xs font-medium text-gray-400 px-4 py-3">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {balances.map((b) => (
                      <tr key={b.id} onClick={() => openManage(b)} className="hover:bg-gray-50/50 cursor-pointer">
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-2.5">
                            <HubAvatar fullName={b.full_name || '?'} avatarUrl={b.avatar_url ?? null} size="w-7 h-7" />
                            <div>
                              <p className="text-sm font-medium text-[#111827]">{b.full_name}</p>
                              {(b.department || b.role !== 'contractor') && (
                                <p className="text-xs text-gray-400">{b.department || (b.role === 'hr' ? 'HR' : 'Admin')}</p>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-2">
                            <div className="w-20 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                              <div className="h-full bg-sky-400 rounded-full" style={{ width: `${b.vlTotal > 0 ? Math.min(100, (b.ptoUsed / b.vlTotal) * 100) : 0}%` }} />
                            </div>
                            <span className="text-xs text-gray-600">{b.ptoUsed}<span className="text-gray-400">/{b.vlTotal}</span></span>
                            {b.vlCredit !== 0 && (
                              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${b.vlCredit > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`} title="Credits added this year">{signedDays(b.vlCredit)}</span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          <span className={`text-sm font-semibold ${b.ptoLeft < 0 ? 'text-rose-600' : b.ptoLeft === 0 ? 'text-gray-300' : 'text-sky-600'}`}>{b.ptoLeft}d</span>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-2">
                            <div className="w-16 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                              <div className="h-full bg-rose-400 rounded-full" style={{ width: `${b.slTotal > 0 ? Math.min(100, (b.sickUsed / b.slTotal) * 100) : 0}%` }} />
                            </div>
                            <span className="text-xs text-gray-600">{b.sickUsed}<span className="text-gray-400">/{b.slTotal}</span></span>
                            {b.slCredit !== 0 && (
                              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${b.slCredit > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`} title="Credits added this year">{signedDays(b.slCredit)}</span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          <span className={`text-sm font-semibold ${b.sickLeft < 0 ? 'text-rose-600' : b.sickLeft === 0 ? 'text-gray-300' : 'text-rose-600'}`}>{b.sickLeft}d</span>
                        </td>
                        <td className="px-4 py-3.5 text-right">
                          <button
                            onClick={(e) => { e.stopPropagation(); openManage(b); }}
                            className="text-xs font-medium text-[#1c2b3a] border border-gray-200 hover:bg-gray-50 rounded-lg px-2.5 py-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <i className="ri-edit-line mr-1"></i>Edit / add
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Leave credits modal: yearly allowance, add/remove credits, history */}
      {managing && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 sm:p-4" onClick={() => setManagingId(null)}>
          <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-5 border-b border-gray-100">
              <div className="flex items-center gap-2.5">
                <HubAvatar fullName={managing.full_name || '?'} avatarUrl={managing.avatar_url} size="w-8 h-8" />
                <div>
                  <h2 className="font-semibold text-[#111827]">{managing.full_name}</h2>
                  <p className="text-xs text-gray-400 mt-0.5">
                    VL {managing.ptoLeft} of {managing.vlTotal} left · SL {managing.sickLeft} of {managing.slTotal} left
                  </p>
                </div>
              </div>
              <button onClick={() => setManagingId(null)} className="text-gray-400 hover:text-gray-600 cursor-pointer w-7 h-7 flex items-center justify-center">
                <i className="ri-close-line text-lg"></i>
              </button>
            </div>

            <div className="p-5 space-y-6">
              {/* Yearly allowance */}
              <div className="space-y-2">
                <div>
                  <p className="text-sm font-semibold text-[#111827]">Yearly allowance</p>
                  <p className="text-xs text-gray-400">Their standing number of days each year.</p>
                </div>
                <div className="flex items-end gap-2">
                  {(['vl', 'sl'] as const).map((k) => (
                    <label key={k} className="flex-1 space-y-1">
                      <span className="text-xs font-medium text-gray-600">{k === 'vl' ? 'Vacation (VL)' : 'Sick (SL)'}</span>
                      <input
                        type="number" min={0} max={365} step={1} inputMode="numeric"
                        value={allowanceForm[k]}
                        onChange={(e) => setAllowanceForm({ ...allowanceForm, [k]: e.target.value })}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a]"
                      />
                    </label>
                  ))}
                  <button
                    onClick={saveAllowance}
                    disabled={creditSaving !== null || (Number(allowanceForm.vl) === managing.vlAllowance && Number(allowanceForm.sl) === managing.slAllowance)}
                    className="px-4 py-2 text-sm font-medium bg-[#1c2b3a] text-white rounded-lg hover:bg-[#2a3d50] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {creditSaving === 'allowance' ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </div>

              {/* Add / remove credits */}
              <div className="space-y-2">
                <div>
                  <p className="text-sm font-semibold text-[#111827]">Add or remove credits</p>
                  <p className="text-xs text-gray-400">Counts for {new Date().getFullYear()} only. The employee sees the reason.</p>
                </div>
                <div className="flex gap-2">
                  <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs font-medium">
                    {(['vl', 'sl'] as const).map((k) => (
                      <button key={k} onClick={() => setCreditForm({ ...creditForm, type: k })}
                        className={`px-3 py-2 cursor-pointer ${creditForm.type === k ? 'bg-[#1c2b3a] text-white' : 'text-gray-600 hover:bg-gray-50'}`}>
                        {k.toUpperCase()}
                      </button>
                    ))}
                  </div>
                  <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs font-medium">
                    {([1, -1] as const).map((sg) => (
                      <button key={sg} onClick={() => setCreditForm({ ...creditForm, sign: sg })}
                        className={`px-3 py-2 cursor-pointer ${creditForm.sign === sg ? (sg > 0 ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white') : 'text-gray-600 hover:bg-gray-50'}`}>
                        {sg > 0 ? 'Add' : 'Remove'}
                      </button>
                    ))}
                  </div>
                  <input
                    type="number" min={0.5} max={365} step={0.5} inputMode="decimal" placeholder="Days"
                    value={creditForm.days}
                    onChange={(e) => setCreditForm({ ...creditForm, days: e.target.value })}
                    className="w-20 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a]"
                  />
                </div>
                <input
                  type="text" placeholder="Reason, e.g. Dec 24 office closure" maxLength={200}
                  value={creditForm.reason}
                  onChange={(e) => setCreditForm({ ...creditForm, reason: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Enter') addCredit(); }}
                  className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a]"
                />
                <button
                  onClick={addCredit}
                  disabled={creditSaving !== null}
                  className="w-full px-4 py-2 text-sm font-medium bg-[#1c2b3a] text-white rounded-lg hover:bg-[#2a3d50] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                >
                  {creditSaving === 'credit' ? 'Saving…'
                    : `${creditForm.sign > 0 ? 'Add' : 'Remove'} ${creditForm.days || '…'} ${creditForm.type.toUpperCase()} day${Number(creditForm.days) === 1 ? '' : 's'}`}
                </button>
              </div>

              {creditError && <p className="text-xs text-rose-600">{creditError}</p>}

              {/* History */}
              <div className="space-y-2">
                <p className="text-sm font-semibold text-[#111827]">History · {new Date().getFullYear()}</p>
                {managing.history.length === 0 ? (
                  <p className="text-xs text-gray-400">No changes yet this year.</p>
                ) : (
                  <ul className="divide-y divide-gray-50 border border-gray-100 rounded-lg">
                    {managing.history.map((a) => (
                      <li key={a.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-xs text-gray-700">
                            {a.kind === 'allowance' ? (
                              <>Yearly {a.leave_type.toUpperCase()} allowance <span className="font-semibold">{a.from_days} → {a.to_days}</span></>
                            ) : (
                              <><span className={`font-semibold ${a.days > 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{signedDays(Number(a.days))} {a.leave_type.toUpperCase()}</span> · {a.reason}</>
                            )}
                          </p>
                          <p className="text-[11px] text-gray-400">
                            {(a.created_by && names[a.created_by]) || 'Someone'} · {new Date(a.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                          </p>
                        </div>
                        {a.kind === 'credit' && (
                          <button
                            onClick={() => removeCredit(a)}
                            disabled={creditSaving !== null}
                            title="Delete this credit"
                            className="text-gray-300 hover:text-rose-600 cursor-pointer disabled:opacity-40 shrink-0"
                          >
                            <i className={creditSaving === a.id ? 'ri-loader-4-line animate-spin' : 'ri-delete-bin-line'}></i>
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Review modal */}
      {selected && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 sm:p-4">
          <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-5 border-b border-gray-100">
              <div>
                <h2 className="font-semibold text-[#111827]">{(selected.hub_users as HubUser)?.full_name}</h2>
                <p className="text-xs text-gray-400 mt-0.5">{typeLabels[selected.type] || selected.type} · {days(selected) === 0.5 ? 'Half day' : `${days(selected)} day${days(selected) !== 1 ? 's' : ''}`}</p>
              </div>
              <button onClick={() => setSelected(null)} className="text-gray-400 hover:text-gray-600 cursor-pointer w-7 h-7 flex items-center justify-center">
                <i className="ri-close-line text-lg"></i>
              </button>
            </div>
            <div className="p-5 space-y-4">
              {/* Dates */}
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-gray-50 rounded-lg p-3">
                  <p className="text-xs text-gray-400 mb-1">Start</p>
                  <p className="text-sm font-medium text-[#111827]">
                    {new Date(selected.start_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                    {selected.half_day && <span className="block text-xs text-gray-400 font-normal capitalize">{selected.half_day_period}</span>}
                  </p>
                </div>
                <div className="bg-gray-50 rounded-lg p-3">
                  <p className="text-xs text-gray-400 mb-1">{selected.half_day ? 'Type' : 'End'}</p>
                  <p className="text-sm font-medium text-[#111827]">
                    {selected.half_day ? 'Half day' : new Date(selected.end_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </p>
                </div>
              </div>

              <div className="flex gap-2 flex-wrap">
                <span className={`text-xs px-2 py-1 rounded-full font-medium ${typeColors[selected.type]}`}>{typeLabels[selected.type] || selected.type}</span>
                <span className={`text-xs px-2 py-1 rounded-full font-medium ${statusColors[selected.status]}`}>{statusLabels[selected.status]}</span>
              </div>

              {/* Decision context: payroll impact, balance, conflicts */}
              {modalInfo && (
                <div className="space-y-2">
                  {/* Payroll impact */}
                  <div className={`rounded-lg p-3 border ${modalInfo.paid ? 'bg-emerald-50 border-emerald-100' : 'bg-amber-50 border-amber-100'}`}>
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-gray-700">
                        <i className={`mr-1 ${modalInfo.paid ? 'ri-money-dollar-circle-line text-emerald-500' : 'ri-error-warning-line text-amber-500'}`}></i>
                        {modalInfo.paid ? 'Paid leave' : 'Unpaid leave'}
                      </span>
                      {modalInfo.dailyRate > 0 && (
                        <span className={`text-xs font-bold ${modalInfo.paid ? 'text-emerald-700' : 'text-amber-700'}`}>
                          ≈ {money(modalInfo.estPay, modalInfo.currency)} {modalInfo.paid ? 'paid' : 'deducted'}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-gray-500 mt-1">
                      {days(selected)} working day{days(selected) !== 1 ? 's' : ''}
                      {modalInfo.dailyRate > 0 ? ` (≈ ${money(modalInfo.dailyRate, modalInfo.currency)}/day)` : ''}
                      {modalInfo.paid ? ' — paid as normal, reflected automatically in payroll.' : ' — not paid; reduces pay for the period.'}
                      {modalInfo.periods.length > 0 && ` Pay period${modalInfo.periods.length > 1 ? 's' : ''}: ${modalInfo.periods.join(', ')}.`}
                    </p>
                  </div>

                  {/* VL / SL balance */}
                  {(selected.type === 'pto' || selected.type === 'vacation' || selected.type === 'sick') && (() => {
                    const isVL = selected.type !== 'sick';
                    const used = isVL ? modalInfo.vlUsed : modalInfo.slUsed;
                    const limit = isVL ? modalInfo.vlLimit : modalInfo.slLimit;
                    const after = limit - used - days(selected);
                    const over = after < 0;
                    return (
                      <div className={`rounded-lg p-3 border ${over ? 'bg-rose-50 border-rose-100' : 'bg-gray-50 border-gray-100'}`}>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-gray-600">{isVL ? 'Vacation (VL)' : 'Sick (SL)'} balance</span>
                          <span className={`font-semibold ${over ? 'text-rose-700' : 'text-gray-800'}`}>
                            {Math.max(0, limit - used)} of {limit} left → {after} after
                          </span>
                        </div>
                        {over && <p className="text-[11px] text-rose-600 mt-1">Exceeds their remaining balance by {Math.abs(after)} day{Math.abs(after) !== 1 ? 's' : ''}.</p>}
                      </div>
                    );
                  })()}

                  {/* Blackout overlap */}
                  {modalInfo.blackout && (
                    <div className="rounded-lg p-3 bg-rose-50 border border-rose-100">
                      <p className="text-xs text-rose-700"><i className="ri-calendar-close-line mr-1"></i>Overlaps a blackout period{modalInfo.blackout.reason ? `: "${modalInfo.blackout.reason}"` : ''}.</p>
                    </div>
                  )}

                  {/* Team overlap */}
                  {modalInfo.teamOverlap.length > 0 && (
                    <div className="rounded-lg p-3 bg-amber-50 border border-amber-100">
                      <p className="text-xs text-amber-700">
                        <i className="ri-team-line mr-1"></i>
                        {modalInfo.teamOverlap.length} other{modalInfo.teamOverlap.length > 1 ? 's' : ''} off on overlapping dates: {modalInfo.teamOverlap.slice(0, 4).map((t) => t.name).join(', ')}{modalInfo.teamOverlap.length > 4 ? '…' : ''}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {selected.reason && (
                <div>
                  <p className="text-xs font-medium text-gray-700 mb-1">Employee's Reason</p>
                  <p className="text-sm text-gray-600 bg-gray-50 rounded-lg p-3">{selected.reason}</p>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-700">
                  Notes (visible to employee)
                </label>
                <textarea value={hrNotes} onChange={(e) => setHrNotes(e.target.value)} rows={3}
                  placeholder="Add notes for the employee..."
                  className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1c2b3a]/30 focus:border-[#1c2b3a] resize-none" />
              </div>

              <div className="flex gap-2">
                <button onClick={() => decide('approved')} disabled={updating || selected.status === 'approved'}
                  className="flex-1 py-2.5 text-sm bg-emerald-500 text-white rounded-lg font-medium hover:bg-emerald-600 disabled:opacity-40 cursor-pointer transition-colors whitespace-nowrap">
                  Approve
                </button>
                <button onClick={() => decide('rejected')} disabled={updating || selected.status === 'rejected'}
                  className="flex-1 py-2.5 text-sm bg-rose-500 text-white rounded-lg font-medium hover:bg-rose-600 disabled:opacity-40 cursor-pointer transition-colors whitespace-nowrap">
                  Reject
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </AdminLayout>
  );
}
