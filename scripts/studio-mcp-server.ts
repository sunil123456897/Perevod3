#!/usr/bin/env node
/**
 * Zero-dependency Studio MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Exposes Perevod3's deterministic SQLite storage, ENG/RUS folder sync,
 * external translation audit, 20-rule QA linter, 12-invariant PROSE_GATE,
 * and 5-invariant blind-stylist rollback guard to Google Antigravity
 * (`agy`, Antigravity App, and Dynamic Workflows `/run-workflow`).
 */

import readline from 'node:readline';
import {
  dispatchStudioMcpTool,
  STUDIO_MCP_TOOL_DEFINITIONS,
} from '../lib/studio-mcp-tools-server.ts';
import { closeStudioSqliteDb } from '../lib/sqlite-db-server.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const SERVER_INFO = {
  name: 'perevod3-studio',
  version: '1.0.0',
};

const PROTOCOL_VERSION = '2024-11-05';

function writeMessage(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeError(id: string | number | null, code: number, message: string): void {
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const id = req.id ?? null;
  const isNotification = req.id === undefined;

  if (req.method === 'initialize') {
    if (!isNotification) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        },
      });
    }
    return;
  }

  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return;
  }

  if (req.method === 'ping') {
    if (!isNotification) {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
    }
    return;
  }

  if (req.method === 'tools/list') {
    if (!isNotification) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          tools: STUDIO_MCP_TOOL_DEFINITIONS,
        },
      });
    }
    return;
  }

  if (req.method === 'tools/call') {
    const params = (req.params || {}) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    const toolName = String(params.name || '').trim();
    const toolArgs = (params.arguments || {}) as Record<string, unknown>;

    if (!toolName) {
      if (!isNotification) writeError(id, -32602, 'Missing tool name in tools/call');
      return;
    }

    try {
      const result = await dispatchStudioMcpTool(toolName, toolArgs);
      if (!isNotification) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result, null, 2),
              },
            ],
            structuredContent: result,
            isError: false,
          },
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isNotification) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ ok: false, error: msg }),
              },
            ],
            isError: true,
          },
        });
      }
    }
    return;
  }

  if (!isNotification) {
    writeError(id, -32601, `Method not found: ${req.method}`);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let chain = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    try {
      const parsed = JSON.parse(trimmed) as JsonRpcRequest;
      await handleRequest(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON-RPC payload';
      writeError(null, -32700, msg);
    }
  });
});

const shutdown = () => {
  try {
    closeStudioSqliteDb();
  } catch {
    // Ignore close errors on exit
  }
  process.exit(0);
};

rl.on('close', () => {
  chain.finally(shutdown);
});
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
