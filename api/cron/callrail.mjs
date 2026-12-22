import { main as recordingMain } from '../../cron-scripts/callrail_qualify_latest_call_recording_transcribe.mjs';
import { main as formMain } from '../../cron-scripts/callrail_qualify_latest_form_submission.mjs';

function isLAWindow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  return hour === 1;
}

function laDateStr(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function captureConsole(fn) {
  const lines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => { const line = args.join(' '); lines.push(line); origLog(...args); };
  console.error = (...args) => { const line = args.join(' '); lines.push(`[ERROR] ${line}`); origErr(...args); };
  const restore = () => { console.log = origLog; console.error = origErr; };
  return { lines, restore };
}

function parseBatchLine(lines) {
  for (const line of lines) {
    const m = line.match(
      /Batch complete\.\s*Processed=(\d+),\s*Skipped=(\d+)(?:,\s*Failed=(\d+))?,\s*TotalSeen=(\d+)/
    );
    if (m) return { processed: +m[1], skipped: +m[2], failed: +(m[3] || 0), totalSeen: +m[4] };
  }
  // Check for single-call processing or no-target messages
  const hasNoTarget = lines.some(l => /no .*(calls?|form).* found|nothing to process/i.test(l));
  if (hasNoTarget) return { processed: 0, skipped: 0, totalSeen: 0 };
  // If we saw processing but no batch line, it was a single item
  const hasProcessed = lines.some(l => /Update complete|classification|Decision:/i.test(l));
  if (hasProcessed) return { processed: 1, skipped: 0, totalSeen: 1 };
  return { processed: 0, skipped: 0, totalSeen: 0 };
}

async function runScript(main, scriptName, args) {
  const originalArgv = process.argv;
  const { lines, restore } = captureConsole();
  try {
    process.argv = ['node', scriptName, ...args];
    await main();
    return { ok: true, script: scriptName, ...parseBatchLine(lines) };
  } catch (error) {
    const message = String(error?.message || error);
    console.error(`[cron] ${scriptName} failed: ${message}`);
    return { ok: false, script: scriptName, error: message };
  } finally {
    restore();
    process.argv = originalArgv;
  }
}

export default async function handler(req, res) {
  // Auth
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers['authorization'];
    if (auth !== `Bearer ${secret}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  const force = req.query.force === '1';
  if (!force && !isLAWindow()) {
    return res.status(200).json({ skipped: true, reason: 'Outside LA 1am window' });
  }

  const accountIds = (process.env.CALLRAIL_ACCOUNT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (accountIds.length === 0) {
    return res.status(500).json({ error: 'CALLRAIL_ACCOUNT_IDS not configured' });
  }

  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const dateFromQ = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : null;
  const dateToQ = typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : null;
  const dateTo = dateToQ || laDateStr(now);
  const dateFrom = dateFromQ || laDateStr(sevenDaysAgo);
  if (dateFrom > dateTo) {
    return res.status(400).json({ error: '`from` must be on or before `to`' });
  }

  const results = [];

  for (const accountId of accountIds) {
    const accountResult = { accountId, calls: null, forms: null };
    console.log(`[cron] account ${accountId} start`, { dateFrom, dateTo });

    // --- Calls ---
    const callArgv = ['--apply', '--process-all', '--account-id', accountId, '--date-from', dateFrom, '--date-to', dateTo];
    accountResult.calls = await runScript(
      recordingMain,
      'callrail_qualify_latest_call_recording_transcribe.mjs',
      callArgv,
    );

    // --- Forms ---
    const formArgv = ['--apply', '--process-all', '--account-id', accountId, '--date-from', dateFrom, '--date-to', dateTo];
    accountResult.forms = await runScript(
      formMain,
      'callrail_qualify_latest_form_submission.mjs',
      formArgv,
    );

    results.push(accountResult);
    console.log(`[cron] account ${accountId} complete`, accountResult);
  }

  const hasErrors = results.some(r => !r.calls?.ok || !r.forms?.ok);
  return res.status(hasErrors ? 207 : 200).json({ results, dateFrom, dateTo });
}
