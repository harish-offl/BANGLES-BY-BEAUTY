-- 0026_razorpay_payment_method.sql
--
-- Adds `payment_method` to the orders table so the Razorpay payment method
-- (card, upi, netbanking, wallet, etc.) can be recorded alongside the payment
-- id and signature. Additive and idempotent: never deletes or rewrites an
-- existing order row.
--
-- Also refreshes the `payment_status` check constraint so every value used by
-- the application (`pending`, `authorized`, `paid`, `failed`, `refund_initiated`,
-- `refunded`, `partially_refunded`) is accepted.

alter table public.orders
  add column if not exists payment_method text;

-- Rebuild the payment_status check constraint to include every application
-- value. Safe to re-run: existing constraints with the same definition are
-- replaced; `NOT VALID` avoids re-checking legacy rows.
do $$
declare
  constraint_row record;
begin
  for constraint_row in
    select conname
    from pg_constraint
    where conrelid = 'public.orders'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%payment_status%'
  loop
    execute format('alter table public.orders drop constraint %I', constraint_row.conname);
  end loop;
end $$;

alter table public.orders
  add constraint orders_payment_status_check
  check (
    payment_status in (
      'pending',
      'authorized',
      'paid',
      'failed',
      'refund_initiated',
      'refunded',
      'partially_refunded'
    )
  ) not valid;

create index if not exists orders_payment_method_idx
  on public.orders (payment_method);

comment on column public.orders.payment_method is
  'Razorpay payment method (card, upi, netbanking, wallet, etc.) captured from the payment record.';
