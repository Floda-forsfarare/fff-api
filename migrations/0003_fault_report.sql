-- The clubhouse's fault reports (src/reports.ts), each as it was sent. The board's spreadsheet holds the
-- status the board sets; this is the copy that stays if a row there is changed or deleted. The
-- reporter's name and email are optional, and the hourly cron clears them here after 360 days
-- (src/reports.ts, KEEP_REPORTER_DAYS); the spreadsheet's copy is the board's to clear (fff-site's
-- docs/drift.md).
create table fault_report (
  id             uuid primary key,
  reference      text not null unique,
  what           text not null,
  description    text not null,
  -- The photos' addresses (GET /api/reports/photos/<key>), in the order sent.
  photo_urls     jsonb not null,
  name           text,
  email          text,
  created_at     timestamptz not null,
  -- When the report was written to the board's spreadsheet; null until then, and the cron retries.
  in_sheet_at    timestamptz,
  -- When a person was told the report is still not in the spreadsheet after a day; once per report.
  alerted_at     timestamptz
);

-- What the cron looks for: reports not yet in the spreadsheet.
create index fault_report_not_in_sheet on fault_report (created_at) where in_sheet_at is null;
