-- Leave credits: HR (Francis Yu), admin and owner can change an employee's yearly VL/SL allowance and add or remove
-- credits for the year, with a reason. Balance = allowance (hub_users.annual_pto_days / annual_sick_days)
-- + this year's credits − approved leave. Every change lands in hub_leave_adjustments as the history.
-- kind 'credit'    → counts toward that year's balance (days can be + or −, half days allowed).
-- kind 'allowance' → log only: the yearly allowance moved from from_days to to_days (already on hub_users).
-- Allowance edits go through set_leave_allowance() so HR can change those two numbers without being able to edit
-- the rest of another person's profile. Safe to run more than once.

create table if not exists hub_leave_adjustments (
  id bigint generated always as identity primary key,
  user_id uuid not null references hub_users(id) on delete cascade,
  year int not null default extract(year from (now() at time zone 'Asia/Manila'))::int,
  leave_type text not null check (leave_type in ('vl', 'sl')),
  kind text not null default 'credit' check (kind in ('credit', 'allowance')),
  days numeric(5,1) not null check (days <> 0 and days between -365 and 365),
  from_days int,
  to_days int,
  reason text not null default '',
  created_by uuid references hub_users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint hub_leave_adjustments_reason_required check (kind = 'allowance' or length(trim(reason)) > 0)
);

create index if not exists hub_leave_adjustments_user_year on hub_leave_adjustments (user_id, year);

alter table hub_leave_adjustments enable row level security;

drop policy if exists "Leave admins read all, employees read own" on hub_leave_adjustments;
create policy "Leave admins read all, employees read own" on hub_leave_adjustments for select to authenticated
  using (
    user_id = auth.uid()
    or exists (select 1 from hub_users me where me.id = auth.uid() and me.role in ('owner', 'admin', 'hr'))
  );

drop policy if exists "Leave admins add credits" on hub_leave_adjustments;
create policy "Leave admins add credits" on hub_leave_adjustments for insert to authenticated
  with check (
    kind = 'credit'
    and created_by = auth.uid()
    and exists (select 1 from hub_users me where me.id = auth.uid() and me.role in ('owner', 'admin', 'hr'))
  );

drop policy if exists "Leave admins remove credits" on hub_leave_adjustments;
create policy "Leave admins remove credits" on hub_leave_adjustments for delete to authenticated
  using (
    kind = 'credit'
    and exists (select 1 from hub_users me where me.id = auth.uid() and me.role in ('owner', 'admin', 'hr'))
  );

revoke all on hub_leave_adjustments from anon;
grant select, insert, delete on hub_leave_adjustments to authenticated;

-- Change one employee's yearly VL or SL allowance. Owner/admin/HR only; anyone else (or no session) is refused.
create or replace function set_leave_allowance(p_user_id uuid, p_type text, p_days int)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_old int;
begin
  select role into v_role from hub_users where id = auth.uid();
  if coalesce(v_role, '') not in ('owner', 'admin', 'hr') then
    raise exception 'Not authorised';
  end if;
  if p_type is null or p_type not in ('vl', 'sl') then
    raise exception 'Leave type must be vl or sl';
  end if;
  if p_days is null or p_days < 0 or p_days > 365 then
    raise exception 'Allowance must be between 0 and 365 days';
  end if;

  select case when p_type = 'vl' then coalesce(annual_pto_days, 15) else coalesce(annual_sick_days, 10) end
    into v_old from hub_users where id = p_user_id;
  if not found then
    raise exception 'Employee not found';
  end if;
  if v_old = p_days then
    return;
  end if;

  if p_type = 'vl' then
    update hub_users set annual_pto_days = p_days, updated_at = now() where id = p_user_id;
  else
    update hub_users set annual_sick_days = p_days, updated_at = now() where id = p_user_id;
  end if;

  insert into hub_leave_adjustments (user_id, leave_type, kind, days, from_days, to_days, created_by)
  values (p_user_id, p_type, 'allowance', p_days - v_old, v_old, p_days, auth.uid());
end;
$$;

revoke all on function set_leave_allowance(uuid, text, int) from public, anon;
grant execute on function set_leave_allowance(uuid, text, int) to authenticated;
