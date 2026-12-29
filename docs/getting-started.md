---
title: Getting Started
description: First run walkthrough for Paperless NGX Dedupe — sync documents, run analysis, and review duplicates
kind: guide
reader: user
---

# Getting Started

!!! warning "Early Development"
    Paperless NGX Dedupe is in early development and is **not production-ready**. Features are incomplete, APIs will change, and data loss may occur. Do not use this against a Paperless-NGX instance you care about without backups.

This guide walks you through your first session with Paperless NGX Dedupe after [installation](installation.md). By the end, you will have synced your documents, identified duplicates, and reviewed them.

## First Run Walkthrough

### 1. Check the Dashboard

The dashboard at `/` shows the current state of your Paperless NGX Dedupe instance. On first launch, all counters will be zero.
The Paperless readiness check runs after the dashboard loads. While it runs, the badge shows
**Checking Paperless**; an unavailable connection shows a failure category and a link to Settings.

### 2. Verify Connection

Navigate to **Settings** in the sidebar. Click **Test Connection** to verify Paperless NGX Dedupe can reach your Paperless-NGX instance. You should see the Paperless-NGX version and document count.

If the connection fails, see the [Troubleshooting Guide](troubleshooting.md#paperless-ngx-connection-issues).

### 3. Sync Documents

Navigate to **Settings** or the **Dashboard** and click **Sync**. This starts a background job that:

- Fetches all documents from your Paperless-NGX instance
- Extracts and normalizes text content
- Computes change fingerprints for incremental sync

Progress is shown in real-time via a progress bar. The first sync fetches all documents and may take a few minutes for large libraries.

### 4. Run Analysis

Once sync completes, click **Analyze** to run the deduplication pipeline. This:

- Generates MinHash signatures for eligible documents and finds [exact short-text matches](how-it-works.md#step-2-shingling)
- Uses LSH (Locality-Sensitive Hashing) to find candidate pairs
- Scores candidates using Jaccard and fuzzy text similarity with a discriminative penalty
- Groups duplicates using union-find clustering

Start analysis from the dashboard, or enable the Analysis schedule in Settings > Automation to run it automatically after each sync.

### 5. Review Duplicates

Navigate to **Duplicates** in the sidebar. You will see a list of duplicate groups sorted by confidence score. For each group:

- Click to open the detail view with side-by-side comparison
- View text diffs between documents
- Set the primary document (the one to keep)
- Dismiss as a false positive, keep all copies, or delete duplicates

In the OCR text comparison, additions are underlined and prefixed with `+`; removals are struck
through and prefixed with `-`.

**Set as Primary** stays busy while the group refreshes. If **Failed to set primary document. Try
again.** appears, reload the page, check which document is primary and try again if needed. If the
OCR comparison fails to load, select **Retry OCR text**.

The **Remove from Group** and **Delete from Paperless** confirmations name the compared document.
Removing it from the group leaves it in Paperless-NGX. Deleting it moves it to the Paperless-NGX
recycle bin and removes it from the group; you can restore it while it remains in the recycle bin.
Deletion is refused if the document is primary in another group that is not deleted. Review its
group memberships and primary selections before retrying. A concurrent operation can also block
deletion; wait for it to finish before retrying.

The duplicate list accepts minimum and maximum confidence filters as percentages. Values outside
`0` to `100` are clamped to that range. If a new minimum exceeds the maximum, or a new maximum
is below the minimum, the other filter is cleared. The similarity graph also accepts a minimum
confidence percentage and clamps it to the same range.

In direct links to the list or graph, `minConfidence` and `maxConfidence` use values from `0` to
`1`. An out-of-range or non-numeric confidence value returns HTTP 400. Check the link's query
parameters and use values in that range; in the review inbox, the minimum must not exceed the maximum.
In the legacy list, choosing **All** under **Status** keeps you in that list. Deleted groups are
excluded by default; use the **Deleted** review queue to see them.

To change the number of groups shown, choose a value under **Groups per page** and select
**Apply**. Applying it returns to the first page and clears selected groups. A group preview's
**Open Full Detail** link preserves the list context for returning to the inbox.

Changing a filter or switching list mode clears the selected groups. In a group detail view,
**Previous** and **Skip** move through the review queue without changing the current group. They
respect the queue, correspondent and confidence filters from the review inbox. **Previous** is
disabled at the start of the filtered queue; **Skip** is absent at the end. If you opened the group
from Documents, **Back to Documents** retains the original Documents page and its filters after
**Previous** or **Skip**.

### 6. Batch Operations

For large numbers of duplicates, use the **Bulk Operations Wizard** (button on the Duplicates page) to dismiss, ignore, or delete non-primary documents in batch.

For dismiss and ignore actions, the wizard collects the selected group IDs when you reach
confirmation and submits those IDs when you execute. If the matching group count has changed,
select **Review groups again** and repeat your selection; any previous exclusions are cleared.
The count check does not detect a change in group IDs when the count stays the same. If fewer
groups are updated than selected, the result shows a warning with the updated count. If a request
fails, it reports the number already processed and stops submitting further groups. For a conflict
with another operation, wait for it to finish before trying again.

Before deleting, review the list of primary documents to keep and non-primary documents to remove,
including their titles, correspondents and dates. Use the page controls to review large lists.
If the plan expires, select **Refresh preview** and review it again before confirming. The bulk
delete dialog on the duplicate list uses the same review and expiry flow.
If another batch or restore job blocks deletion in the duplicate list or group detail, the dialog
keeps your reviewed plan. Wait for that job to finish, then retry while the plan remains valid. If
the plan expires or conflicts with current data, review a fresh preview before deleting.
While deletion is running from the duplicate list, opening a group detail, similarity graph or bulk
wizard asks for confirmation. If you leave, deletion continues but its progress and completion are
no longer shown on the list.

!!! danger "Destructive Action"
    The "Delete Non-Primary Documents" batch operation moves documents to the Paperless-NGX recycle bin. Emptying that bin permanently removes them. Always verify your primary document selections before deleting.

## Use the interface with a keyboard

In duplicate detail or AI review, select **Keyboard shortcuts (?)** to see the available actions.
You can also press `?`, including with Shift when your keyboard layout needs it. Single-key
shortcuts are on by default. Turn them off in the help dialog or **Settings > Accessibility** to
avoid accidental actions from stray keystrokes or speech input. The choice is saved per browser;
if browser storage is blocked, it lasts for the current page session. Shortcuts pause while typing or
when a modal dialog is open. The help button remains available when shortcuts are off.

Use the left and right arrow keys to move between Settings tabs, or Home and End to reach the
first and last tab. Focus an information button, confidence badge, skipped-job count or wizard
thumbnail to show its help or enlarged preview; press Escape to dismiss it.
Modal dialogs keep focus inside until you close them. Escape closes the active dialog when dismissal
is enabled. For example, deletion confirmations cannot be closed while the duplicate list or group
detail submits the request. In the bulk wizard, focus moves to the heading of each step as you
navigate, execute or reset it.
In duplicate detail, focus the OCR text comparison or deletion plan to scroll it with the keyboard.

Charts on the dashboard, Documents page and bulk wizard offer **View data** when data is
available. On the similarity graph, use **Keyboard graph explorer** to select a document or
connection and inspect its details. Its document and connection lists have separate page controls.

## Manage jobs

Open **Jobs** to see progress and safe failure summaries. You can pause a running job, resume a
paused job, or cancel a pending, running or paused job after confirmation. Cancellation stops work
at the next checkpoint and does not undo completed work. The Activity panel also offers these
controls for active jobs.

Eligible failed jobs can be retried; failed dead-letter jobs can be dismissed without retrying.
Read-only mode blocks retries that write to Paperless, and disabling AI blocks retries of AI jobs.
See the [job API](api-reference.md#jobs) for the control contract.

## Undo a completed deletion

Use **Undo** on a completed deletion result or a row in the **Deleted** queue. The confirmation
shows the document and group counts for the entire deletion run: restoring from one row also
restores the other documents deleted by that same run. No restore starts until you confirm.

Restore runs as a background job. It reports how many documents were restored and how many are
no longer in the recycle bin. If the bin was already emptied, the result is **Nothing to restore**.
If another document mutation is running, wait for it to finish and retry. A restore cannot overlap
a delete job. Read-only deployments disable Undo.

Restored documents and their text return to the local database immediately, even if Paperless
keeps their original modified timestamp. Deleted groups remain as history. Run analysis again to
review the restored documents. Undo is available while the deletion checkpoints are retained and
the documents remain in the Paperless recycle bin; it does not cover individual document deletes
that bypassed a reviewed deletion plan.

## Trigger on consumption

To sync shortly after Paperless-NGX consumes documents:

1. Configure `APP_API_TOKEN` in the dedupe app's deployment environment and restart the app.
2. Open **Settings > Automation > Webhook sync**, enable **Sync when Paperless sends a webhook**,
   choose the quiet period and save. The default waits 60 seconds after the latest request.
3. In Paperless-NGX, create a workflow with trigger **Document Added** and action **Webhook**.
   Use the following action fields:

   | Field | Value |
   | --- | --- |
   | URL | `<dedupe-base-url>/api/v1/hooks/paperless` |
   | Body | `{}` |
   | Encoding | JSON |
   | Headers | `Authorization: Bearer <APP_API_TOKEN value>` and `Content-Type: application/json` |

   Use the dedupe app's API token, not the Paperless API credential. These fields match the
   [upstream Webhook action documentation](https://docs.paperless-ngx.com/usage/#webhook).
   Paperless may restrict webhook ports and local URLs; check its
   [workflow webhook configuration](https://docs.paperless-ngx.com/configuration/#workflow-webhooks)
   if it cannot reach your chosen URL.

Each accepted webhook returns 202 and restarts the quiet period. A burst produces one sync after
requests become quiet and the operation lease is available. A request arriving during a sync
remains pending for a later run. Jobs use the existing manual trigger. Run analysis manually or
use its configured schedule afterward. The ordinary Sync button and scheduled sync remain available.

For a document-specific request, send JSON with a numeric Paperless ID, for example
`{"documentId": 123}`. This fetches and refreshes that document directly, even if its modified
timestamp is older than the last sync. A burst combines IDs; a generic payload such as `{}`
requests a normal library sync instead. Selected-document refreshes do not advance the library
sync cursor. Missing documents are reported as skipped. See the
[webhook API](api-reference.md#post-apiv1hookspaperless) for the burst limit and
[Webhook Sync configuration](configuration.md#webhook-sync-optional) for timing settings.

## What's Next

Now that you have completed your first run:

- [Configuration Reference](configuration.md) -- tune algorithm parameters and confidence weights
- [How It Works](how-it-works.md) -- understand the deduplication pipeline in detail
- [API Reference](api-reference.md) -- automate workflows with the REST API
- [Troubleshooting](troubleshooting.md) -- common issues and solutions
