-- Checkout idempotency: ensure retries from a network timeout or double click
-- reuse the same internal order instead of creating duplicate records.
--
-- Additive and safe to re-run. Existing customer data is unchanged.

alter table public.orders
  add column if not exists idempotency_key text;

create unique index if not exists orders_idempotency_key_key
  on public.orders (idempotency_key)
  where idempotency_key is not null;

create index if not exists orders_idempotency_key_idx
  on public.orders (idempotency_key)
  where idempotency_key is not null;
