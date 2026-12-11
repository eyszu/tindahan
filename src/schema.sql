create table if not exists settings (key text primary key, value text not null);

create table if not exists products (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text not null default '',
  price_cents integer not null check (price_cents >= 0),
  stock integer not null default 0 check (stock >= 0),
  published boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists products_listing on products (published, created_at desc);

create table if not exists product_images (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references products(id) on delete cascade,
  mime text not null,
  data bytea not null,
  position integer not null default 0
);
create index if not exists product_images_product on product_images (product_id, position);

create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  checkout_token uuid not null unique,
  customer_name text not null,
  email text not null,
  phone text not null,
  address text not null,
  note text not null default '',
  status text not null default 'pending'
    check (status in ('pending','confirmed','shipped','completed','cancelled')),
  currency text not null,
  subtotal_cents bigint not null,
  shipping_cents bigint not null,
  total_cents bigint not null,
  created_at timestamptz not null default now()
);

create table if not exists order_items (
  id bigserial primary key,
  order_id uuid not null references orders(id) on delete cascade,
  product_id uuid references products(id) on delete set null,
  title text not null,
  price_cents integer not null,
  quantity integer not null check (quantity > 0)
);
create index if not exists order_items_order on order_items (order_id);

create table if not exists posts (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  title text not null,
  body text not null,
  published boolean not null default false,
  published_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists themes (
  id text primary key,
  name text not null,
  revision uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now()
);
create table if not exists theme_files (
  theme_id text not null references themes(id) on delete cascade,
  path text not null,
  content bytea not null,
  primary key (theme_id, path)
);

create table if not exists mail_outbox (
  id bigserial primary key,
  recipient text not null,
  subject text not null,
  body text not null,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  sent_at timestamptz,
  last_error text
);

create table if not exists sessions (token_hash text primary key, expires_at timestamptz not null);

create unlogged table if not exists rate_limits (
  key text primary key,
  count integer not null,
  reset_at timestamptz not null
);
