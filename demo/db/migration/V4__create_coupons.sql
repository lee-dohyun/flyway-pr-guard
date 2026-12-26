create table coupons (
  id bigint primary key,
  code varchar(30) not null unique
);
