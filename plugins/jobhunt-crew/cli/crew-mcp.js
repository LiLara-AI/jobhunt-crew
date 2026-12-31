#!/usr/bin/env node
'use strict';

/**
 * JobHunt Crew — Native MCP Server Executable
 *
 * Runs the JobHunt Crew Model Context Protocol (MCP) server.
 * Usage:
 *   node bin/crew-mcp.js [--workspace <dir>] [--profile full|compact]
 *   node bin/crew-mcp.js --http [--port 8787] [--token <secret>] [--workspace <dir>] [--profile full|compact]
 * The workspace defaults to $CREW_WORKSPACE, then the current directory.
 * The profile defaults to $CREW_MCP_PROFILE, then "full" (54 tools).
 */

const crypto = require('crypto');
const { McpServer } = require('../lib/mcp/server');
const { parseArgs, resolveWorkspace } = require('../lib/cli/shared');

function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  const profile = typeof flags.profile === 'string'
    ? flags.profile
    : (process.env.CREW_MCP_PROFILE || 'full');
  const server = new McpServer({ workspace: resolveWorkspace(flags), profile });

  if (!flags.http) {
    server.start();
    return;
  }

  const token = typeof flags.token === 'string' ? flags.token : (process.env.CREW_MCP_TOKEN || crypto.randomBytes(24).toString('hex'));
  const port = flags.port === undefined ? 8787 : Number(flags.port);
  server.startHttp({ port, token }).then((srv) => {
    const url = `http://127.0.0.1:${srv.address().port}/mcp/${token}`;
    process.stderr.write(`[MCP] Workspace: ${server.workspace}\n[MCP] Profile: ${server.profile}\n[MCP] Local URL (keep the token secret): ${url}\n`);
  }).catch((err) => {
    process.stderr.write(`[MCP] Failed to start HTTP transport: ${err.message}\n`);
    process.exit(1);
  });
}

if (require.main === module) {
  main();
}

module.exports = { main };
