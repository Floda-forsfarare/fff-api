-- Whether the site's page may list the report: the reporter's choice in the form. Kept here because
-- the hourly cron writes a report to the board's spreadsheet from this table when Google did not
-- take it at first; from there the spreadsheet's column "Visas på sidan" decides. The default is for
-- the Worker still running while this is applied, whose form had no such choice.
alter table fault_report add column listed boolean not null default true;
