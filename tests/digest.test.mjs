// Run with Node 24+: node --test tests/digest.test.mjs
// Execute the actual cron, sender and generator with in-memory dependencies.
// No database, LLM or email credentials are required.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';

const user = { id: 'user-1', email: 'test@example.invalid' };
const oldBrief = { id: 'old', userId: user.id, content: 'OLD STALE BODY', createdAt: new Date('2026-12-07T12:00:00Z') };
const freshDate = new Date('2026-12-24T12:00:00Z');
let findings, saved, sent, acknowledged, events, aiReply, mailReply, onAI, onSend, oldReads;

function finding(id, severity = 3, userId = user.id) {
  return {
    id, holdingId: userId + '-holding', severity, createdAt: freshDate,
    delivered: false, direction: 'Neutral', confidence: 80, summary: id,
    holding: { userId, ticker: 'TEST', company: 'Test', kind: 'WATCHLIST', thesis: 'test' },
    article: { title: id, url: 'https://example.invalid', source: 'test' },
  };
}

const prisma = {
  user: { async findMany() { return [user]; } },
  dailyBrief: {
    async findFirst() { oldReads++; return oldBrief; },
    async create({ data }) {
      const brief = { id: 'fresh', createdAt: freshDate, ...data };
      saved.push(brief);
      return brief;
    },
  },
  finding: {
    async findMany({ where }) {
      return findings.filter(f => f.holding.userId === where.holding.userId && !f.delivered);
    },
    async updateMany({ where, data }) {
      events.push('ack');
      const matched = findings.filter(f =>
        (!where.id || where.id.in.includes(f.id)) &&
        (!where.holding || where.holding.userId === f.holding.userId) &&
        (where.delivered === undefined || where.delivered === f.delivered));
      matched.forEach(f => { f.delivered = data.delivered; });
      acknowledged.push(...matched.map(f => f.id));
      return { count: matched.length };
    },
  },
};
globalThis.__digestTestMocks = {
  prisma,
  async askAI() {
    events.push('generate');
    onAI();
    if (aiReply instanceof Error) throw aiReply;
    return aiReply;
  },
  Resend: class {
    emails = {
      async send(payload) {
        sent.push(payload);
        events.push('send');
        onSend();
        if (mailReply instanceof Error) throw mailReply;
        return mailReply;
      },
    };
  },
};
const mockSource = {
  'next/server': 'export const NextRequest = Request; export const NextResponse = Response;',
  '@/lib/db': 'export const prisma = globalThis.__digestTestMocks.prisma;',
  './db': 'export const prisma = globalThis.__digestTestMocks.prisma;',
  './ai': 'export const askAI = globalThis.__digestTestMocks.askAI; export class LlmQuotaExhaustedError extends Error {}',
  './quote': 'export const fetchQuote = () => { throw Error("Unexpected quote request"); };',
  '@/lib/entity': 'export const resolveEntity = () => { throw Error("Unexpected entity lookup"); };',
  '@google/genai': 'export const Type = { OBJECT: "OBJECT", STRING: "STRING", ARRAY: "ARRAY", INTEGER: "INTEGER", BOOLEAN: "BOOLEAN" };',
  resend: 'export const Resend = globalThis.__digestTestMocks.Resend;',
  marked: 'export const marked = { parse: async (content) => content };',
};
const root = new URL('../src/', import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(mockSource, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(mockSource[specifier]), shortCircuit: true };
    }
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(specifier.slice(2) + '.ts', root).href, context);
    }
    if (specifier === './providers/summary') {
      return nextResolve(new URL(specifier + '.ts', context.parentURL).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { GET, POST } = await import('../src/app/api/cron/digest/route.ts');

beforeEach(() => {
  process.env.CRON_SECRET = 'fake-cron-secret';
  process.env.RESEND_API_KEY = 'fake-resend-key';
  findings = []; saved = []; sent = []; acknowledged = []; events = []; oldReads = 0;
  aiReply = JSON.stringify({ brief: 'FRESH REPORT' });
  mailReply = { data: { id: 'email-1' }, error: null };
  onAI = () => {}; onSend = () => {};
});
function request(method = 'GET', authenticated = true) {
  return new Request('https://example.invalid/api/cron/digest', {
    method, headers: authenticated ? { authorization: 'Bearer fake-cron-secret' } : {},
  });
}
function assertNoDelivery() {
  assert.deepEqual(sent, []);
  assert.deepEqual(acknowledged, []);
  assert.equal(oldReads, 0);
}

test('unauthenticated cron returns 401 without generating or sending', async () => {
  assert.equal((await GET(request('GET', false))).status, 401);
  assert.deepEqual(events, []);
  assertNoDelivery();
});
test('no findings plus existing stale brief returns skipped without sending', async () => {
  const response = await GET(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.results[0].result, { success: true, skipped: true, reason: 'no_new_findings' });
  assert.deepEqual(saved, []);
  assert.deepEqual(events, []);
  assertNoDelivery();
});
test('fresh brief delivered, not the old saved row; only supplied findings acknowledged after acceptance', async () => {
  findings = [finding('top1', 5), finding('top2', 4), finding('top3', 3), finding('capped-out', 2),
    finding('other-user', 5, 'user-2')];
  onAI = () => findings.push(finding('during-generation', 5));
  onSend = () => findings.push(finding('during-send', 5));
  const response = await POST(request('POST'));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results[0].result, { success: true, skipped: false, emailId: 'email-1' });
  assert.equal(saved.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].html, /FRESH REPORT/);
  assert.doesNotMatch(sent[0].html, /OLD STALE BODY/);
  assert.equal(sent[0].subject, 'coranto Dispatch - ' + freshDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
  assert.equal(oldReads, 0);
  assert.deepEqual(events, ['generate', 'send', 'ack']);
  assert.deepEqual(acknowledged, ['top1', 'top2', 'top3']);
  assert.deepEqual(findings.filter(f => !f.delivered).map(f => f.id), ['capped-out', 'other-user', 'during-generation', 'during-send']);
});
test('empty/whitespace generation fails without sending or acknowledging', async () => {
  findings = [finding('f1')];
  aiReply = JSON.stringify({ brief: '   ' });
  assert.equal((await GET(request())).status, 500);
  assert.deepEqual(saved, []);
  assertNoDelivery();
  assert.equal(findings[0].delivered, false);
});
test('LLM failure leaves findings pending', async () => {
  findings = [finding('f1')];
  aiReply = new Error('mock LLM failure');
  assert.equal((await GET(request())).status, 500);
  assertNoDelivery();
  assert.equal(findings[0].delivered, false);
});
test('Resend rejection leaves findings pending', async () => {
  findings = [finding('f1')];
  mailReply = { data: null, error: { message: 'mock provider rejection' } };
  assert.equal((await GET(request())).status, 500);
  assert.equal(sent.length, 1);
  assert.deepEqual(acknowledged, []);
  assert.equal(findings[0].delivered, false);
});
test('missing acceptance ID leaves findings pending', async () => {
  findings = [finding('f1')];
  mailReply = { data: null, error: null };
  assert.equal((await GET(request())).status, 500);
  assert.equal(sent.length, 1);
  assert.deepEqual(acknowledged, []);
  assert.equal(findings[0].delivered, false);
});
test('successful send followed by another cron run does not resend', async () => {
  findings = [finding('f1')];
  assert.equal((await GET(request())).status, 200);
  const second = await GET(request());
  assert.equal(second.status, 200);
  assert.equal((await second.json()).results[0].result.skipped, true);
  assert.equal(sent.length, 1);
  assert.equal(saved.length, 1);
  assert.deepEqual(acknowledged, ['f1']);
});
