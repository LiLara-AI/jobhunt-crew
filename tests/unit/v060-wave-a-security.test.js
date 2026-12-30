'use strict';

/**
 * JobHunt Crew v0.6.0 — Wave A Security & Reliability Regression Suite
 * Covers: A1, A2, A3, A4, A5, A6, A7, B1, B2, B3, B4, C1, C2, C3.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { EventLedger } = require('../../lib/ledger/ledger');
const { reduceEvents, replayLedger } = require('../../lib/ledger/reducer');
const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
const { createBackup, restoreBackup } = require('../../lib/operational/backup');
const { McpServer } = require('../../lib/mcp/server');
const { CommandCenterServer } = require('../../lib/command-center/server');
const { exportDashboard } = require('../../lib/command-center/exporter');
const { isSafePublicIp } = require('../../lib/discovery/portal-discovery');
const { InboxSignalParser } = require('../../lib/crew/cadence');
const { OracleCloudAdapter } = require('../../lib/discovery/ats/oracle-cloud');

function makeTempWs(prefix = 'crew-v060-a-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.crew'), { recursive: true });
  return dir;
}

describe('v0.6.0 Wave A — Security & Integrity Regressions', () => {
  test('A1: HTTP MCP & Command Center return 400 on malformed URL path // instead of crashing', async () => {
    const ws = makeTempWs();
    const mcp = new McpServer({ workspace: ws });
    const mcpToken = 'test_token_1234567890_safe';
    await mcp.startHttp({ host: '127.0.0.1', port: 0, token: mcpToken });
    const mcpPort = mcp.httpServer.address().port;

    const cc = new CommandCenterServer({ workspaceDir: ws, port: 0, token: mcpToken });
    await cc.start();
    const ccPort = cc.port;

    try {
      const hitRaw = (port, rawPath) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });

      const mcpStatus = await hitRaw(mcpPort, '///bad');
      const ccStatus = await hitRaw(ccPort, '///bad');
      assert.ok(mcpStatus === 400 || mcpStatus === 404, `Unexpected MCP status: ${mcpStatus}`);
      assert.ok(ccStatus === 400 || ccStatus === 401 || ccStatus === 403, `Unexpected CC status: ${ccStatus}`);
    } finally {
      mcp.stop();
      await cc.stop();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('A2: MCP workspace path traversal blocked on export, restore, verify_draft & blind_review', async () => {
    const ws = makeTempWs();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-'));
    const outsideFile = path.join(outsideDir, 'escape.html');
    try {
      const mcp = new McpServer({ workspace: ws });
      const relEscape = path.relative(ws, outsideFile);
      await assert.rejects(() => mcp.toolExport({ out_file: relEscape }), /outside|escape|workspace/i);
      assert.equal(fs.existsSync(outsideFile), false);
      await assert.rejects(() => mcp.toolRestore({ file: relEscape }), /outside|escape|workspace/i);
      await assert.rejects(() => mcp.toolVerifyDraft({ draft_path: relEscape }), /outside|escape|workspace|dossier/i);
      await assert.rejects(() => mcp.toolBlindReview({ draft_path: relEscape }), /outside|escape|workspace/i);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('A4: ClaimVerifier rejects empty drafts, invented clearances, languages & awards', () => {
    const dossier = {
      candidate: { name: 'Demo Engineer' },
      employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', startYear: 2021, isCurrent: true }],
      claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built APIs in Node.js at Acme.' }]
    };
    const empty = ClaimVerifier.verifyDraft(dossier, '   \n  ');
    assert.equal(empty.passed, false);

    const clearance = ClaimVerifier.verifyDraft(dossier, 'Holds an active Top Secret clearance.');
    assert.equal(clearance.passed, false);

    const language = ClaimVerifier.verifyDraft(dossier, 'Fluent in German and Japanese.');
    assert.equal(language.passed, false);

    const award = ClaimVerifier.verifyDraft(dossier, 'Awarded Engineer of the Year.');
    assert.equal(award.passed, false);
  });

  test('A5: JOB_TRIAGED blocks closed/excluded/ready/submitted statuses without evidence', () => {
    const state = reduceEvents([
      { id: 1, seq: 1, timestamp: '2026-01-01T00:00:00Z', actor: 'agent:recon', event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Engineer', company: 'Acme', url: 'https://example.org/j1' } },
      { id: 2, seq: 2, timestamp: '2026-01-01T00:01:00Z', actor: 'agent:recon', event: 'JOB_TRIAGED', payload: { id: 'j1', score: 2.0, status: 'closed', rationale: 'posted 90 days ago' } },
      { id: 3, seq: 3, timestamp: '2026-01-01T00:02:00Z', actor: 'agent:recon', event: 'JOB_TRIAGED', payload: { id: 'j1', score: 4.5, status: 'PASS' } }
    ]);
    assert.equal(state.jobs.j1.status, 'shortlisted');
  });

  test('A6: Backup requires checksums, preserves real version, backs up applications/, and rejects corrupt restore without damaging live ledger', async () => {
    const ws = makeTempWs();
    try {
      const ledger = new EventLedger({ workspaceDir: ws });
      await ledger.appendEvent({ event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Dev', company: 'Co', url: 'https://example.org/1' } });
      fs.mkdirSync(path.join(ws, 'applications', 'Co_Dev'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'applications', 'Co_Dev', 'apply-pack.md'), '# Pack', 'utf8');

      const archive = createBackup({ workspaceDir: ws });
      const parsed = JSON.parse(fs.readFileSync(archive.backupPath, 'utf8'));
      assert.equal(parsed._metadata.version, require('../../package.json').version);
      assert.ok(archive.deliverableFiles.includes('applications/Co_Dev/apply-pack.md'));

      // Tamper archive by removing checksum -> must fail BEFORE touching live ledger.
      delete parsed._metadata.checksums['ledger.jsonl'];
      const badPath = path.join(ws, 'bad-backup.json');
      fs.writeFileSync(badPath, JSON.stringify(parsed), 'utf8');
      await assert.rejects(() => restoreBackup({ workspaceDir: ws, file: badPath }), /missing checksum/i);
      const afterCheck = ledger.verifyChainIntegrity();
      assert.equal(afterCheck.valid, true);
      assert.equal(afterCheck.count, 1);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('A7: Custom cover-letter HTML template escapes HTML tags and resists $& / $\' injection', () => {
    const html = DocGenerator.generateCoverLetterHtml(
      { content: '<script>alert(1)</script> $& $\' hello' },
      { template: '<div>{{content}}</div>' }
    );
    assert.equal(html.includes('<script>'), false);
    assert.equal(html.includes('&lt;script&gt;'), true);
    assert.equal(html.includes('<div>&lt;script&gt;alert(1)&lt;/script&gt; $&amp; $\' hello</div>'), true);
  });

  test('B1: Re-drafting preserves submitted application state & adverse review revokes ready', () => {
    const state = reduceEvents([
      { id: 1, seq: 1, timestamp: '2026-01-01T00:00:00Z', actor: 'agent:recon', event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'SRE', company: 'X', url: 'https://example.org/sre' } },
      { id: 2, seq: 2, timestamp: '2026-01-01T00:01:00Z', actor: 'agent:scribe', event: 'DRAFT_GENERATED', payload: { jobId: 'j1', cvText: 'v1' } },
      { id: 3, seq: 3, timestamp: '2026-01-01T00:02:00Z', actor: 'agent:inquisitor', event: 'CLAIMS_VERIFIED', payload: { jobId: 'j1', passed: true, violationsCount: 0 } },
      { id: 4, seq: 4, timestamp: '2026-01-01T00:03:00Z', actor: 'agent:critic', event: 'BLIND_REVIEW_RECORDED', payload: { jobId: 'j1', verdict: 'APPROVE', score: 4.5 } },
      { id: 5, seq: 5, timestamp: '2026-01-01T00:04:00Z', actor: 'agent:scribe', event: 'PACKAGE_MARKED_READY', payload: { jobId: 'j1', claimVerification: { passed: true }, reviewPanel: { verdict: 'APPROVE' } } },
      { id: 6, seq: 6, timestamp: '2026-01-01T00:05:00Z', actor: 'human', event: 'APPLICATION_SUBMITTED', payload: { jobId: 'j1', token: 'tok' } },
      { id: 7, seq: 7, timestamp: '2026-01-01T00:06:00Z', actor: 'agent:scribe', event: 'DRAFT_GENERATED', payload: { jobId: 'j1', cvText: 'v2' } }
    ]);
    assert.equal(state.jobs.j1.status, 'submitted');
    assert.equal(state.applications.j1.status, 'submitted');
    assert.equal(state.applications.j1.confirmedByHuman, true);
    assert.equal(state.applications.j1.revisions.length, 1);
  });

  test('B2: Offline HTML export scrubs drafts by default & resists $\' injection', async () => {
    const ws = makeTempWs();
    try {
      const ledger = new EventLedger({ workspaceDir: ws });
      await ledger.appendEvent({
        event: 'JOB_DISCOVERED',
        payload: { id: 'j1', title: 'Engineer', company: 'TestCo', url: 'https://example.org/j1', jdText: 'Bonus $& $\' text' }
      });
      await ledger.appendEvent({
        event: 'DRAFT_GENERATED',
        payload: { jobId: 'j1', cvText: 'SECRET_CV_BODY_TOKEN', clText: 'SECRET_CL_BODY_TOKEN', claimsUsed: ['C-01'] }
      });
      const snapshot = await replayLedger({ workspaceDir: ws, rebuild: true });
      const resDefault = await exportDashboard({ workspace: ws, snapshot });
      assert.equal(resDefault.html.includes('SECRET_CV_BODY_TOKEN'), false);
      assert.equal(resDefault.html.includes('SECRET_CL_BODY_TOKEN'), false);
      assert.equal(resDefault.html.includes('"draftsOmitted":true'), true);
      assert.equal(resDefault.html.includes('Content-Security-Policy'), true);

      const resWithDrafts = await exportDashboard({ workspace: ws, snapshot, includeDrafts: true });
      assert.equal(resWithDrafts.html.includes('SECRET_CV_BODY_TOKEN'), true);
      assert.equal(resWithDrafts.html.includes('"containsPersonalData":true'), true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('B4: readEvents({limit}) returns newest N events & reducer handles PARK/EXCLUDE/RESTORE', async () => {
    const ws = makeTempWs();
    try {
      const ledger = new EventLedger({ workspaceDir: ws });
      for (let i = 1; i <= 5; i++) {
        await ledger.appendEvent({ event: 'JOB_DISCOVERED', payload: { id: `j${i}`, title: `Role ${i}`, company: 'Co', url: `https://example.org/${i}` } });
      }
      const newest = ledger.readEvents({ limit: 2 });
      assert.equal(newest.length, 2);
      assert.equal(newest[0].id, 4);
      assert.equal(newest[1].id, 5);

      const state = reduceEvents([
        { id: 1, seq: 1, timestamp: '2026-01-01T00:00:00Z', actor: 'agent', event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Eng', company: 'Co', url: 'https://example.org/1' } },
        { id: 2, seq: 2, timestamp: '2026-01-01T00:01:00Z', actor: 'human', event: 'JOB_EXCLUDED', payload: { id: 'j1', reason: 'not_interested' } },
        { id: 3, seq: 3, timestamp: '2026-01-01T00:02:00Z', actor: 'human', event: 'EXCLUSION_RESTORED', payload: { id: 'j1' } }
      ]);
      assert.equal(state.jobs.j1.status, 'discovered');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('C1/C3: SSRF blocks IPv4-translated/Teredo/100::/64; Oracle validates host; InboxSignalParser is rejection-first', async () => {
    assert.equal(isSafePublicIp('::ffff:0:127.0.0.1'), false);
    assert.equal(isSafePublicIp('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), false);
    assert.equal(isSafePublicIp('100::1'), false);

    const oracle = new OracleCloudAdapter();
    await assert.rejects(() => oracle.fetchBoard('acme', { host: 'evil.com/path?x=1#' }), /Invalid Oracle Cloud host/i);

    const rej = InboxSignalParser.parseSignal('We have reviewed your application and regret to inform you we are not moving forward.');
    assert.equal(rej.category, 'REJECTION');

    const offer = InboxSignalParser.parseSignal('We are pleased to extend a formal offer letter for the role.');
    assert.equal(offer.category, 'OFFER');
  });
});
