-- A preview now stores where the order will go, so placement can refuse if the address has changed since.

ALTER TABLE order_previews
  ADD COLUMN delivery_address text,
  ADD COLUMN delivery_lat     double precision NOT NULL,
  ADD COLUMN delivery_lng     double precision NOT NULL;
