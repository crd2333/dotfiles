#!/usr/bin/env node
import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const key = process.env.VIDEO_API_KEY;
const endpoint = new URL(process.env.VIDEO_BASE_URL);
if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search ||
    endpoint.hash || !key || key.length < 40) throw Error('Invalid private video settings');
const tools = [
  {
    name: 'get_metadata',
    description: 'Upload a video the user requested via an absolute path, ~/ path or session-relative path. Returns video_id, duration, dimensions and FPS. Format support depends on the connector. Only pass video files.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['path'],
      properties: { path: { type: 'string', minLength: 1 } } },
  },
  {
    name: 'video_view',
    description: 'Inspect ordered video frames with timestamps. First call get_metadata. Supply video_id and optionally an exclusive end in seconds. Start with sparse samples, then focus on shorter windows. If next_cursor is present, call with just video_id and cursor to continue. No audio.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['video_id'], properties: {
      video_id: { type: 'string' }, start: { type: 'number', minimum: 0, default: 0 },
      end: { type: 'number', exclusiveMinimum: 0 }, fps: { type: 'number', exclusiveMinimum: 0, maximum: 60, default: 1 },
      resolution: { type: 'integer', minimum: 1, default: 360, description: 'Maximum short side in pixels.' },
      cursor: { type: 'string' },
    } },
  },
];

class UserError extends Error {}
const text = value => ({ type: 'text', text: JSON.stringify(value) });

async function post(path, body, headers = { 'Content-Type': 'application/json' }) {
  const url = endpoint.href.replace(/\/$/, '') + '/' + path;
  const signal = AbortSignal.timeout(250000);
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, { method: 'POST', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + key, ...headers }, body });
      break;
    } catch (err) {
      const code = err.cause?.code;
      // Never replay an upload that might already have reached the gateway.
      const beforeSend = ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ENETUNREACH'].includes(code);
      if (attempt || (path !== 'view' && !beforeSend) || signal.aborted) {
        const label = /^[A-Z_0-9]{1,48}$/.test(code || '') ? code : 'network error';
        throw new UserError('Video ' + path + ' failed: ' + label);
      }
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }
  if (res.status === 413) throw new UserError('Upload exceeds the size limit of the gateway or network edge');
  const result = await res.json().catch(() => null);
  if (!res.ok || !result) {
    const reason = /^[a-z0-9_]{1,64}$/.test(result?.error ?? '') ? result.error : 'gateway_error';
    throw new UserError('Video HTTP ' + res.status + ': ' + reason);
  }
  return result;
}

async function upload(path) {
  const file = resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
  const info = await stat(file);
  if (!info.isFile() || !info.size) throw new UserError('Expected a non-empty regular file');
  if (info.size > 256 * 1024 * 1024) throw new UserError('Video exceeds 256 MiB');
  // File-backed Blob gives fetch a known Content-Length without loading the entire video.
  const body = await openAsBlob(file);
  const suffix = extname(file).slice(1).toLowerCase();
  const meta = await post('upload', body, {
    'Content-Type': 'application/octet-stream',
    'X-Video-Extension': /^[a-z0-9]+$/.test(suffix) ? suffix : 'bin',
  });
  return { content: [text(meta)] };
}

async function call({ name, arguments: args }) {
  if (name === 'get_metadata') return upload(args.path);
  if (name !== 'video_view') throw new UserError('Unknown video tool');
  // Strict function schemas may fill unused optional fields with empty strings.
  const params = args.cursor ? { video_id: args.video_id, cursor: args.cursor }
    : { video_id: args.video_id, start: args.start ?? 0, end: args.end,
      fps: args.fps ?? 1, resolution: args.resolution ?? 360 };
  const { frames, next_cursor } = await post('view', JSON.stringify(params));
  return { content: [text({ video_id: args.video_id, next_cursor,
    images: frames.map(({ seconds }, i) => ({ index: i + 1, seconds })) }),
    ...frames.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))] };
}

async function dispatch({ id, method, params }) {
  if (id == null) return;
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params.protocolVersion)
      ? params.protocolVersion : '2025-11-25', capabilities: { tools: {} },
      serverInfo: { name: 'pi-video', version: '1.0.0' } };
  } else if (method === 'tools/list') result = { tools };
  else if (method === 'ping') result = {};
  else if (method === 'tools/call') {
    try { result = await call(params); } catch (err) {
      const message = err instanceof UserError ? err.message : err.code === 'ENOENT' ? 'Video file not found' : 'Video request failed; check local file access and gateway connectivity';
      result = { isError: true, content: [{ type: 'text', text: message }] };
    }
  } else return { id, error: { code: -32601, message: 'Method not found' } };
  return { id, result };
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const response = await dispatch(JSON.parse(line));
    if (response) console.log(JSON.stringify({ jsonrpc: '2.0', ...response }));
  } catch {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid request' } }));
  }
}
