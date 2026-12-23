# Lead Desk incidents

## 1. Leads missing from the morning summary

**How I found it:** Traced the digest's date-window calculation and compared its UTC query bounds with the documented IST reporting day.

**Cause:** The start of the day was parsed as server-local time while the end included an explicit IST offset. On UTC hosts, those bounds did not describe the same IST calendar day, so records late in the day could fall outside the query.

**Fix:** Build both bounds from explicit `+05:30` midnight instants and use a half-open interval (`created_at >= start AND created_at < end`). The date label is also derived from the current IST day before moving back one day.

**Regression test:** `digest includes leads from the full previous IST day, including late night` checks both day boundaries and a lead submitted late at night.

## 2. The “Leads today” counter resets on the live site

**How I found it:** Followed `/api/stats` and the enquiry creation path. The count was a module-local variable initialized to zero in each API process.

**Cause:** Lambda can route requests to different workers, each with its own counter. A worker restart also discards its value.

**Fix:** Calculate the count from persisted leads in SQLite for the current IST day. This makes the endpoint consistent across workers and restarts. A `created_at` index was added in migration 004 to support the range query.

**Regression test:** `dashboard stats are shared across API instances and use the IST calendar day` reads the count from a second app instance sharing the database and checks the IST midnight boundary.

## 3. The leads list slows down as data grows

**How I found it:** Inspected the list handler and found two extra queries inside its per-lead mapping: one for the owner name and one for note count.

**Cause:** Listing a few hundred leads produced hundreds of network round trips to the hosted SQLite service.

**Fix:** Fetch leads, owner names, and note counts in one grouped query with left joins. Migration 004 adds an index on `notes.lead_id` for the join and aggregation.

**Regression test:** `lead list includes owners and note counts without losing leads with no notes` checks the returned values and asserts the endpoint issues one lead data query regardless of the number of leads.

## 4. Sales managers can see Accounts leads

**How I found it:** Checked the role branches in `leadScope` used by the list route.

**Cause:** Both admins and managers received the unrestricted scope, even though managers should only see their own team's leads.

**Fix:** Keep admins unrestricted and constrain managers by `leads.team = their team`. Member assignment rules remain unchanged.

**Regression test:** `sales managers only see sales leads while admins still see all leads` verifies both sides of the policy.

## 5. Existing notes appear empty after migration 003

**How I found it:** Compared migration 003's `UPDATE` condition with the just-added column's initial values.

**Cause:** `content` is added as a nullable column, so every existing row starts with `content IS NULL`. Migration 003 updated rows only when `content IS NOT NULL`, and therefore copied no note bodies.

**Fix:** Added migration 004 to copy `body` into `content` for rows where `content IS NULL`. Migration 003 is already applied in production and remains unchanged.

**Regression test:** `migration 004 restores notes skipped by migration 003` builds the pre-fix schema, reproduces the unpopulated column, applies migration 004, and checks the original text.

## 6. Duplicate leads and thank-you messages

**How I found it:** Traced the public form submission. The form already keeps a `submission_id` across retries, but the API ignored it and sent the email before inserting the lead.

**Cause:** Each retry inserted another lead and sent another thank-you message. Concurrent requests could do the same.

**Fix:** Migration 004 adds a unique partial index for non-null submission IDs. The API inserts with conflict handling and only sends the thank-you after a new lead is inserted. A repeated submission returns the existing lead instead.

**Regression test:** `duplicate submission ids create one lead and send one thank-you` sends concurrent retries and checks the lead and outbox counts.

## Production rollout

Deploy the code and run the normal migration command before routing traffic to the new version. Migration 004 backfills existing notes and creates the supporting indexes and submission ID uniqueness constraint. Migration 003 is not edited because it has already run in production.
