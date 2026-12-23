import { newAsyncContext } from 'quickjs-emscripten';
import { z } from 'zod';

export const readSchema = z.strictObject({
  selector: z.string().min(1).max(1024).default('body').describe('Unique Playwright selector for the region to read.'),
  format: z.enum(['text', 'aria']).default('text'),
  diff: z.boolean().default(true).describe('Return changed lines since the last read. Use false for fresh content.'),
  maxChars: z.number().int().min(1).max(12000).default(1500),
});

export const jsSchema = z.strictObject({
  code: z.string().min(1).max(12000).describe('Synchronous JS. Example: const go = role("button","Go"); go.click(); css("main").text()'),
  reset: z.boolean().default(false).describe('Clear this tab’s JS variables before running code.'),
});

// Compare complete results before truncating, so off-screen changes are not lost.
function changes(previous, current) {
  const before = previous.split('\n');
  const after = current.split('\n');
  let first = 0, end = before.length, last = after.length;
  while (first < end && first < last && before[first] === after[first]) first++;
  while (end > first && last > first && before[end - 1] === after[last - 1]) {
    end--;
    last--;
  }
  return { fromLine: first + 1, removedLines: end - first, addedLines: last - first,
    content: after.slice(first, last).join('\n') };
}

// The guest keeps locator recipes, never a DOM node or a Node.js object.
const helpers = `
  function target(kind, query, name = '') {
    const run = (op, arg = '') => bridge(kind, query, name, op, arg);
    return {
      click: () => run('click'), fill: value => run('fill', value),
      press: key => run('press', key), wait: () => run('wait'),
      text: () => run('text'), snapshot: () => run('snapshot'), count: () => run('count')
    };
  }
  const css = query => target('css', query);
  const role = (role, name) => target('role', role, name);
  const label = name => target('label', name);
  const text = value => target('text', value);
`;

async function createSession(page) {
  const vm = await newAsyncContext();
  vm.runtime.setMemoryLimit(16 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  let deadline, remaining;
  vm.runtime.setInterruptHandler(() => Date.now() > deadline);
  const origin = new URL(page.url()).origin;
  const bridge = vm.newAsyncifiedFunction('bridge', async (...args) => {
    if (--remaining < 0) throw Error('Maximum 12 DOM operations per call');
    if (new URL(page.url()).origin !== origin) throw Error('Origin changed. Inspect the new page.');
    if (args.length !== 5 || args.some(arg => vm.typeof(arg) !== 'string')) throw Error('Expected string arguments');
    const [kind, query, name, op, value] = args.map(arg => vm.getString(arg));
    const timeout = Math.min(5000, deadline - Date.now());
    if (timeout <= 0) throw Error('Session call timed out');
    let locator;
    switch (kind) {
      case 'role': locator = page.getByRole(query, name ? { name, exact: true } : {}); break;
      case 'label': locator = page.getByLabel(query, { exact: true }); break;
      case 'text': locator = page.getByText(query, { exact: true }); break;
      case 'css': locator = page.locator(query); break;
      default: throw Error('Unknown locator');
    }
    switch (op) {
      case 'click': await locator.click({ timeout }); break;
      case 'fill': await locator.fill(value, { timeout }); break;
      case 'press': await locator.press(value, { timeout }); break;
      case 'wait': await locator.waitFor({ state: 'visible', timeout }); break;
      case 'count': return vm.newNumber(await locator.count());
      case 'text': return vm.newString(await locator.innerText({ timeout }));
      case 'snapshot': return vm.newString(await locator.ariaSnapshot({ timeout }));
      default: throw Error('Unknown operation');
    }
    return vm.undefined;
  });
  bridge.consume(fn => vm.setProp(vm.global, 'bridge', fn));
  vm.unwrapResult(vm.evalCode(helpers)).dispose();
  return {
    dispose: () => vm.dispose(),
    async run(code) {
      remaining = 12;
      deadline = Date.now() + 15000;
      const result = await vm.evalCodeAsync(code);
      if (result.error) {
        const err = result.error.consume(h => vm.dump(h));
        throw Error(String(err?.message ?? err).slice(0, 800));
      }
      const value = result.value.consume(h => vm.dump(h));
      const json = JSON.stringify(value ?? null);
      return json.length <= 4000 ? { value: value ?? null } : { preview: json.slice(0, 4000), truncated: true };
    },
  };
}

export class TabState {
  #reads = new Map();
  #session;
  #busy = false;
  #stale = false;

  constructor(page) {
    this.page = page;
    const origin = new URL(page.url()).origin;
    const invalidate = () => {
      this.#stale = true;
      this.#reads.clear();
      if (!this.#busy) this.#session?.dispose();
      page.off('framenavigated', navigate);
      page.off('close', invalidate);
    };
    const navigate = frame => {
      if (frame !== page.mainFrame()) return;
      this.#reads.clear();
      if (origin === 'null' || new URL(page.url()).origin !== origin) invalidate();
    };
    page.on('framenavigated', navigate);
    page.once('close', invalidate);
  }

  get stale() { return this.#stale; }

  async read({ selector, format, diff, maxChars }) {
    const locator = this.page.locator(selector);
    await locator.waitFor({ state: 'visible', timeout: 5000 });
    const current = format === 'aria' ? await locator.ariaSnapshot({ timeout: 5000 })
      : await locator.innerText({ timeout: 5000 });
    const key = JSON.stringify([selector, format]);
    const previous = this.#reads.get(key);
    if (this.#stale) throw Error('Page changed during read. Inspect it again.');
    if (current.length <= 65536) {
      this.#reads.set(key, current);
      if (this.#reads.size > 24) this.#reads.delete(this.#reads.keys().next().value);
    } else this.#reads.delete(key);
    if (diff && previous === current) return { status: 'unchanged' };
    const data = diff && previous !== undefined ? { status: 'changed', ...changes(previous, current) }
      : { status: 'full', content: current };
    if (data.content.length > maxChars) {
      data.content = data.content.slice(0, maxChars);
      data.truncated = true;
    }
    return data;
  }

  async execute({ code, reset }) {
    if (reset) {
      this.#session?.dispose();
      this.#session = undefined;
    }
    this.#busy = true;
    try {
      this.#session ??= await createSession(this.page);
      if (this.#stale) throw Error('Page changed. Inspect it again.');
      return await this.#session.run(code);
    } finally {
      this.#busy = false;
      if (this.#stale) this.#session?.dispose();
    }
  }
}
