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
CREATE TRIGGER credit_ledger_no_truncate
  BEFORE TRUNCATE ON credit_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION credit_ledger_reject_change();
--> statement-breakpoint
-- Accounts created before credits existed (during part 2) start with 0.
-- Give each of them the free plan's sign-up grant, recorded in the ledger,
-- so balance = sum(ledger) holds for every account. 100 = PLANS.free.monthlyCredits.
UPDATE accounts SET credit_balance = 100
  WHERE NOT EXISTS (SELECT 1 FROM credit_ledger l WHERE l.account_id = accounts.id);
--> statement-breakpoint
INSERT INTO credit_ledger (account_id, amount, reason, reference_id, balance_after)
  SELECT id, 100, 'plan_grant', 'signup', 100 FROM accounts a
  WHERE NOT EXISTS (SELECT 1 FROM credit_ledger l WHERE l.account_id = a.id);
