import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createConnection } from '@playwright/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

process.umask(0o077);
const home = process.env.CODEX_BROWSER_HOME || join(homedir(), '.local', 'share', 'codex-browser');
const profile = process.argv[2] || 'default';
if (!/^[a-z0-9-]+$/.test(profile)) throw Error('Invalid profile name');
mkdirSync(home, { recursive: true, mode: 0o700 });
const config = {
  timeouts: { settle: 35, navigation: 20000, action: 5000 },
  outputDir: join(home, 'output-' + profile), codegen: 'none', webmcp: false,
  ignoreRoots: true, capabilities: ['core', 'vision', 'pdf', 'devtools'],
  console: { level: 'error' },
};
let context;
const backend = await createConnection(config, async () => {
  await context?.close().catch(() => {});
  context = await chromium.launchPersistentContext(join(home, 'profile-' + profile), {
    channel: 'chrome', headless: false, chromiumSandbox: true, viewport: null,
  });
  return context;
});
const identity = { name: 'local-browser', version: '1.0.0' };
const [front, back] = InMemoryTransport.createLinkedPair();
await backend.connect(back);
const client = new Client(identity);
await client.connect(front);
const native = (await client.listTools()).tools.filter(t => !t.name.includes('unsafe'));
const call = (name, args) => client.callTool({ name, arguments: args });
const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

const pages = z.object({
  urls: z.array(z.url({ protocol: /^https?$/ })).min(1).max(12),
  selector: z.string().optional().describe('Wait for and read the first visible match on each page, e.g. main h1.'),
  concurrency: z.number().int().min(1).max(4).default(4),
  maxChars: z.number().int().min(0).max(4000).default(400),
});
async function openMany({ urls, selector, concurrency, maxChars }) {
  // Initialize Playwright's tab tracking before opening pages outside its tools.
  const init = await call('browser_tabs', { action: 'list' });
  if (init.isError) return init;
  const rows = [];
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const i = next++;
      const row = rows[i] = { url: urls[i] };
      try {
        const page = await context.newPage();
        const response = await page.goto(urls[i], { waitUntil: 'domcontentloaded', timeout: 15000 });
        row.status = response?.status();
        const target = page.locator(selector || 'body').filter({ visible: true }).first();
        if (selector) await target.waitFor({ state: 'visible', timeout: 6000 });
        row.title = await page.title();
        if (maxChars) row.text = (await target.innerText({ timeout: 3000 })).trim().slice(0, maxChars);
      } catch (e) {
        row.error = e.message.split('\n')[0];
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return result(rows);
}

const steps = z.object({
  steps: z.array(z.object({
    tool: z.enum(['browser_navigate', 'browser_tabs', 'browser_click', 'browser_type',
      'browser_fill_form', 'browser_press_key', 'browser_select_option', 'browser_hover',
      'browser_wait_for', 'browser_find', 'browser_snapshot', 'browser_navigate_back']),
    args: z.record(z.string(), z.unknown()).describe('Arguments of that Playwright MCP tool.'),
  })).min(1).max(12),
});
async function sequence({ steps }) {
  let response;
  for (const [i, step] of steps.entries()) {
    response = await call(step.tool, step.args);
    if (response.isError) {
      response.content.unshift({ type: 'text', text: 'Stopped at step ' + (i + 1) + '. Earlier steps ran.' });
      break;
    }
  }
  return response;
}

const extra = [
  { name: 'browser_open_many', schema: pages, run: openMany,
    description: 'Prefer for multiple independent HTTP(S) pages. Opens new tabs concurrently in this browser and returns ordered brief results. Use browser_tabs to list/select afterwards.' },
  { name: 'browser_steps', schema: steps, run: sequence,
    description: 'Run known browser actions sequentially in one call. Stops on first error. Returns only the last result. Use selectors or known refs. Do not batch actions requiring confirmation.' },
];
const server = new Server(identity, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [...extra.map(({ name, description, schema }) =>
    ({ name, description, inputSchema: z.toJSONSchema(schema, { io: 'input' }) })), ...native],
}));
async function dispatch({ name, arguments: args }) {
  const tool = extra.find(t => t.name === name);
  if (tool) {
    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) return { ...result(parsed.error.issues), isError: true };
    return tool.run(parsed.data);
  }
  if (!native.some(t => t.name === name)) throw Error('Unknown browser tool');
  const reply = await call(name, args);
  if (name === 'browser_close') await context?.close().catch(() => {});
  return reply;
}
// Keep concurrent CLI tool calls from changing the active tab in the middle of a sequence.
let pending = Promise.resolve();
server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
  const task = pending.then(() => dispatch(params));
  pending = task.catch(() => {});
  return task;
});
async function shutdown() {
  await context?.close().catch(() => {});
  process.exit(0);
}
server.onclose = shutdown;
process.stdin.once('end', shutdown);
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
await server.connect(new StdioServerTransport());
