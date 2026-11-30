-- The credit ledger is append-only: once written, an entry can never be
-- changed or removed. Mistakes are corrected with a new 'adjustment' entry,
-- the same way accountants never erase a line in the books.
CREATE FUNCTION credit_ledger_reject_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'credit_ledger is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER credit_ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON credit_ledger
  FOR EACH ROW EXECUTE FUNCTION credit_ledger_reject_change();
--> statement-breakpoint
-- Row triggers don't fire on TRUNCATE, so it needs its own statement trigger.
CREATE TRIGGER credit_ledger_no_truncate
  BEFORE TRUNCATE ON credit_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION credit_ledger_reject_change();
