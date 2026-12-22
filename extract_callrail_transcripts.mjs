#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_ACCOUNT_ID = '435146390';
const DEFAULT_TRANSCRIPTION_MODEL = 'gpt-4o-mini-transcribe';
const CALL_FIELDS = [
  'transcription',
  'recording',
  'lead_status',
  'tags',
  'note',
  'company_id',
  'customer_phone_number',
  'customer_name',
  'start_time',
  'duration',
  'answered',
  'voicemail',
  'first_call',
  'recording_duration',
  'direction',
  'tracking_phone_number',
  'business_phone_number',
];

function parseArgs(argv) {
  const parsed = {
    callIds: [],
    output: 'callrail_transcripts.json',
    envFile: '.env.local',
    accountIds: [],
    callrailApiKey: '',
    openAiApiKey: '',
    transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
    recordingMinSeconds: 0,
    skipRecordingTranscribe: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--call-id') {
      parsed.callIds.push((argv[i + 1] || '').trim());
      i += 1;
    } else if (arg === '--call-ids') {
      parsed.callIds.push(...String(argv[i + 1] || '').split(',').map((x) => x.trim()).filter(Boolean));
      i += 1;
    } else if (arg === '--output') {
      parsed.output = (argv[i + 1] || '').trim() || parsed.output;
      i += 1;
    } else if (arg === '--env-file') {
      parsed.envFile = (argv[i + 1] || '').trim() || parsed.envFile;
      i += 1;
    } else if (arg === '--account-id') {
      parsed.accountIds.push((argv[i + 1] || '').trim());
      i += 1;
    } else if (arg === '--account-ids') {
      parsed.accountIds.push(...String(argv[i + 1] || '').split(',').map((x) => x.trim()).filter(Boolean));
      i += 1;
    } else if (arg === '--callrail-api-key') {
      parsed.callrailApiKey = (argv[i + 1] || '').trim();
      i += 1;
    } else if (arg === '--openai-api-key') {
      parsed.openAiApiKey = (argv[i + 1] || '').trim();
      i += 1;
    } else if (arg === '--transcription-model') {
      parsed.transcriptionModel = (argv[i + 1] || '').trim() || parsed.transcriptionModel;
      i += 1;
    } else if (arg === '--recording-min-seconds') {
      parsed.recordingMinSeconds = Number(argv[i + 1] || 0);
      i += 1;
    } else if (arg === '--skip-recording-transcribe') {
      parsed.skipRecordingTranscribe = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  parsed.callIds = [...new Set(parsed.callIds.filter(Boolean))];
  parsed.accountIds = [...new Set(parsed.accountIds.filter(Boolean).map(normalizeAccountId))];
  return parsed;
}

function printUsage() {
  console.log(`Usage:
  node extract_callrail_transcripts.mjs --call-ids CAL1,CAL2 --output transcripts.json

Options:
  --call-id <id>                 Add one CallRail call ID
  --call-ids <id,id>             Add comma-separated CallRail call IDs
  --output <path>                Output JSON path
  --env-file <path>              Env file to load, default .env.local
  --account-id <id>              CallRail account ID
  --account-ids <id,id>          Candidate CallRail account IDs
  --skip-recording-transcribe    Do not transcribe recordings when CallRail transcript is empty`);
}

function normalizeAccountId(input) {
  return String(input || '')
    .replace(/#/g, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .trim();
}

function parseEnvText(text) {
  const env = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

async function loadEnvFile(file) {
  try {
    const text = await fs.readFile(file, 'utf8');
    return parseEnvText(text);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function toJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function callrailRequest(config, accountId, endpoint) {
  const url = `https://api.callrail.com/v3/a/${encodeURIComponent(accountId)}${endpoint}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Token token=${config.callrailApiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  });

  const raw = await response.text();
  const parsed = toJsonSafe(raw);
  if (!response.ok) {
    const detail = parsed ? JSON.stringify(parsed) : raw.slice(0, 500);
    const error = new Error(`CallRail API failed (${response.status}) ${endpoint}: ${detail}`);
    error.status = response.status;
    throw error;
  }
  if (parsed == null) {
    throw new Error(`CallRail API returned non-JSON response for ${endpoint}`);
  }
  return parsed;
}

async function fetchCall(config, accountId, callId) {
  const params = new URLSearchParams();
  params.set('fields', CALL_FIELDS.join(','));
  const single = await callrailRequest(config, accountId, `/calls/${encodeURIComponent(callId)}.json?${params}`);
  return single.call ?? single;
}

async function fetchCallFromAnyAccount(config, callId) {
  const failures = [];
  for (const accountId of config.accountIds) {
    try {
      const call = await fetchCall(config, accountId, callId);
      return { accountId, call };
    } catch (error) {
      failures.push({ accountId, message: error.message, status: error.status ?? null });
      if (error.status && ![401, 403, 404].includes(error.status)) break;
    }
  }
  return { accountId: null, call: null, failures };
}

function shouldAttemptRecordingTranscription(config, call) {
  if (config.skipRecordingTranscribe) return false;
  const existing = String(call?.transcription ?? '').trim();
  if (existing) return false;
  if (!config.openAiApiKey) return false;
  const duration = Number(call?.duration ?? 0);
  if (!Number.isFinite(duration) || duration < config.recordingMinSeconds) return false;
  return Boolean(String(call?.recording || '').trim());
}

async function downloadRecordingBytes(config, recordingUrl) {
  const response = await fetch(recordingUrl, {
    method: 'GET',
    headers: {
      Authorization: `Token token=${config.callrailApiKey}`,
      Accept: 'audio/mpeg,application/octet-stream,*/*',
    },
  });

  if (!response.ok) {
    const snippet = await response.text().catch(() => '');
    throw new Error(`Recording download failed (${response.status}): ${snippet.slice(0, 300)}`);
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const raw = await response.text();
    const parsed = toJsonSafe(raw);
    const redirectUrl = String(parsed?.url || '').trim();
    if (!redirectUrl) throw new Error(`Recording JSON payload missing url field: ${raw.slice(0, 300)}`);
    const audioResp = await fetch(redirectUrl, {
      method: 'GET',
      headers: { Accept: 'audio/mpeg,application/octet-stream,*/*' },
    });
    if (!audioResp.ok) {
      const snippet = await audioResp.text().catch(() => '');
      throw new Error(`Recording redirect download failed (${audioResp.status}): ${snippet.slice(0, 300)}`);
    }
    return {
      bytes: Buffer.from(await audioResp.arrayBuffer()),
      contentType: audioResp.headers.get('content-type') || 'audio/mpeg',
    };
  }

  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get('content-type') || 'audio/mpeg',
  };
}

async function transcribeAudioWithOpenAI(config, audioBytes, contentType, filename) {
  const body = new FormData();
  body.append('model', config.transcriptionModel);
  body.append('file', new Blob([audioBytes], { type: contentType || 'audio/mpeg' }), filename);
  body.append('response_format', 'json');

  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.openAiApiKey}`,
    },
    body,
  });

  const raw = await response.text();
  const parsed = toJsonSafe(raw);
  if (!response.ok) {
    throw new Error(`OpenAI transcription failed (${response.status}): ${raw.slice(0, 500)}`);
  }
  return String(parsed?.text ?? '').trim();
}

async function enrichTranscript(config, call) {
  const existing = String(call?.transcription ?? '').trim();
  if (existing) {
    return { transcription: existing, transcription_source: 'callrail' };
  }
  if (!shouldAttemptRecordingTranscription(config, call)) {
    return { transcription: '', transcription_source: '' };
  }

  const recordingUrl = String(call.recording || '').trim();
  const { bytes, contentType } = await downloadRecordingBytes(config, recordingUrl);
  if (!bytes || bytes.length === 0) {
    return { transcription: '', transcription_source: '' };
  }
  const text = await transcribeAudioWithOpenAI(config, bytes, contentType, `${call.id}.mp3`);
  return { transcription: text, transcription_source: text ? 'recording_transcribe' : '' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.callIds.length === 0) throw new Error('Pass at least one --call-id or --call-ids value.');

  const env = await loadEnvFile(args.envFile);
  const accountIdsFromEnv = String(env.CALLRAIL_ACCOUNT_IDS || process.env.CALLRAIL_ACCOUNT_IDS || '')
    .split(',')
    .map((x) => normalizeAccountId(x))
    .filter(Boolean);
  const accountIds = [...new Set([...args.accountIds, ...accountIdsFromEnv, DEFAULT_ACCOUNT_ID])];
  const config = {
    callrailApiKey: args.callrailApiKey || process.env.CALLRAIL_API_KEY || env.CALLRAIL_API_KEY || '',
    openAiApiKey: args.openAiApiKey || process.env.OPENAI_API_KEY || env.OPENAI_API_KEY || '',
    transcriptionModel:
      process.env.OPENAI_TRANSCRIPTION_MODEL ||
      env.OPENAI_TRANSCRIPTION_MODEL ||
      args.transcriptionModel ||
      DEFAULT_TRANSCRIPTION_MODEL,
    recordingMinSeconds: args.recordingMinSeconds,
    skipRecordingTranscribe: args.skipRecordingTranscribe,
    accountIds,
  };

  if (!config.callrailApiKey) throw new Error('Missing CallRail API key.');

  const results = [];
  for (const callId of args.callIds) {
    console.error(`Fetching ${callId}...`);
    const { accountId, call, failures } = await fetchCallFromAnyAccount(config, callId);
    if (!call) {
      results.push({ call_id: callId, status: 'not_found', failures });
      continue;
    }

    let transcriptInfo;
    try {
      transcriptInfo = await enrichTranscript(config, call);
    } catch (error) {
      transcriptInfo = {
        transcription: String(call?.transcription ?? '').trim(),
        transcription_source: call?.transcription ? 'callrail' : '',
        transcription_error: error.message,
      };
    }

    results.push({
      call_id: callId,
      status: 'ok',
      account_id: accountId,
      start_time: call.start_time ?? '',
      customer_name: call.customer_name ?? '',
      customer_phone_number: call.customer_phone_number ?? '',
      duration: call.duration ?? '',
      recording_duration: call.recording_duration ?? '',
      lead_status: call.lead_status ?? '',
      tags: call.tags ?? [],
      note: call.note ?? '',
      has_recording: Boolean(call.recording),
      transcription_source: transcriptInfo.transcription_source || '',
      transcription_error: transcriptInfo.transcription_error || '',
      transcription: transcriptInfo.transcription || '',
    });
  }

  await fs.mkdir(path.dirname(args.output) || '.', { recursive: true });
  await fs.writeFile(args.output, JSON.stringify({ generated_at: new Date().toISOString(), results }, null, 2));
  console.log(`Wrote ${args.output}`);
  console.log(`Calls=${results.length}; ok=${results.filter((r) => r.status === 'ok').length}; transcript=${results.filter((r) => r.transcription).length}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
