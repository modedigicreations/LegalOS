// End-to-end at phone width (390px): a throwaway Postgres cluster, the LegalOS
// API in-process and `next start` for the web app, driven by Playwright.
//
//   npm run build && npm run test:e2e
//
// Needs PostgreSQL server binaries (initdb/pg_ctl) and a Chromium that
// Playwright can launch. Screenshots go to $E2E_SHOTS (default: a temp dir).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.E2E_SHOTS ?? mkdtempSync(path.join(os.tmpdir(), 'legalos-e2e-shots-'));
mkdirSync(OUT, { recursive: true });
const { startTestCluster } = await import(`${REPO}/tests/security/pg-harness.mjs`);
const { generateTotpCode } = await import(`${REPO}/packages/crypto/dist/index.js`);
const { createPgPool } = await import(`${REPO}/packages/db/dist/index.js`);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

const PG_PORT = await freePort();
const API_PORT = await freePort();
const WEB_PORT = await freePort();
const PLATFORM_EMAIL = 'ops@legalos.test';
const PLATFORM_INITIAL = 'InitialPlatformPass!2026';
const PLATFORM_PASSWORD = 'RotatedPlatformPass!2026';
const WEB = `http://127.0.0.1:${WEB_PORT}`;

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-e2e-'));
const pg = startTestCluster({ tmpRoot, port: PG_PORT });
{
  const boot = createPgPool(`postgresql://postgres@127.0.0.1:${PG_PORT}/postgres`);
  await boot.query('CREATE DATABASE legalos');
  await boot.end();
}
process.env.REMINDER_SWEEP_INTERVAL_MS = '0';
process.env.CONTRACT_SWEEP_INTERVAL_MS = '0';
process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${PG_PORT}/legalos`;
process.env.DATABASE_URL = `postgresql://legalos_app:legalos_dev_password@127.0.0.1:${PG_PORT}/legalos`;
process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(tmpRoot, 'intake-quarantine');
process.env.SUPERADMIN_EMAIL = PLATFORM_EMAIL;
process.env.SUPERADMIN_INITIAL_PASSWORD = PLATFORM_INITIAL;
const { createLegalOsApp } = await import(`${REPO}/apps/api/dist/main.js`);
const api = await createLegalOsApp();
await api.listen(API_PORT, '127.0.0.1');

const web = spawn('npx', ['next', 'start', '-p', String(WEB_PORT), '-H', '127.0.0.1'], {
  cwd: `${REPO}/apps/web`,
  env: {
    ...process.env,
    LEGALOS_API_URL: `http://127.0.0.1:${API_PORT}`,
    LEGALOS_PUBLIC_URL: 'https://legalos.example.ng',
    NODE_ENV: 'production',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
});
let webLog = '';
web.stdout.on('data', (d) => (webLog += d));
web.stderr.on('data', (d) => (webLog += d));
for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`${WEB}/login`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// A TOTP code from a step not used yet for this purpose (login and step-up are tracked separately).
const usedSteps = { login: -1, stepup: -1 };
async function freshCode(secret, purpose) {
  for (;;) {
    const step = Math.floor(Date.now() / 30000);
    if (step > usedSteps[purpose]) {
      usedSteps[purpose] = step;
      return generateTotpCode(secret);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => {
  // 4xx answers the test provokes on purpose show up as resource errors.
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}
async function noOverflow(label) {
  const w = await page.evaluate(() => document.documentElement.scrollWidth);
  check(`no horizontal scroll: ${label}`, w <= 390, `scrollWidth=${w}`);
}
async function stepUpIfAsked(secret) {
  const dialog = page.locator('dialog.dialog');
  try {
    await dialog.waitFor({ state: 'visible', timeout: 4000 });
  } catch {
    return false;
  }
  await shot('step-up-dialog');
  await dialog.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(secret, 'stepup'));
  await dialog.getByRole('button', { name: 'Verify' }).click();
  await dialog.waitFor({ state: 'hidden' });
  return true;
}
const openDetails = (summary) => page.locator('summary', { hasText: summary }).first().click();

try {
  // ---------- register ----------
  await page.goto(`${WEB}/`);
  await page.getByRole('heading', { level: 1, name: /Run your whole practice/ }).waitFor();
  check('landing page renders', true);
  {
    const modules = (await page.locator('#features').innerText()).toLowerCase();
    check('landing lists all eight new tools', ['Court diary', 'Client account', 'Fee notes', 's.84', 'Completions', 'CAC', 'WhatsApp', 'Conflict checks'].every((t) => modules.includes(t.toLowerCase())), modules.slice(0, 120));
  }
  await shot('00-landing');
  await noOverflow('landing');
  check(
    'footer credits MODE Digital Creations',
    (await page.locator('footer').getByText('LegalOS: A product of MODE Digital Creations Limited', { exact: true }).count()) === 1,
  );
  for (const [link, heading, name] of [
    ['Privacy policy', 'Privacy policy', '00b-privacy'],
    ['Terms of use', 'Terms of use', '00c-terms'],
  ]) {
    await page.locator('footer').getByRole('link', { name: link }).click();
    await page.getByRole('heading', { level: 1, name: heading }).waitFor();
    const doc = await page.locator('main').innerText();
    check(`${link} covers the new features`, /WhatsApp/.test(doc) && /[Cc]onflict/.test(doc) && /Paystack/.test(doc), '');
    await shot(name);
    await noOverflow(link);
    await page.goto(`${WEB}/`);
  }
  await page.getByRole('navigation', { name: 'Account' }).getByRole('link', { name: 'Sign in' }).click();
  await page.waitForURL(/\/login/);
  await shot('01-login');
  await page.getByRole('link', { name: /Back to LegalOS home/ }).click();
  await page.getByRole('heading', { level: 1, name: /Run your whole practice/ }).waitFor();
  check('sign-in page links back to the landing page', true);
  await page.goto(`${WEB}/login`);
  await noOverflow('login');
  // ---------- forgot / reset password ----------
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await page.getByRole('heading', { level: 1, name: 'Reset your password' }).waitFor();
  await noOverflow('forgot password');
  await page.getByLabel('Email', { exact: true }).fill('nobody@example.ng');
  await page.getByRole('button', { name: 'Email me a reset link' }).click();
  await page.locator('.notice-ok', { hasText: 'If an account exists for that email' }).waitFor();
  check('forgot password gives the same answer for unknown emails', true);
  await shot('01b-forgot-password');
  await page.goto(`${WEB}/reset-password#token=${'x'.repeat(43)}`);
  await page.getByText('This reset link has expired or was already used.').waitFor();
  check('reset page rejects an unknown link', !page.url().includes('token='), page.url());
  await noOverflow('reset password');
  await page.goto(`${WEB}/login`);
  await page.getByRole('link', { name: 'Create a workspace' }).click();
  await page.getByLabel('Firm or business name', { exact: true }).fill('Okafor & Bello LP');
  await page.getByLabel('Contracts', { exact: true }).check();
  await page.getByLabel('Your full name', { exact: true }).fill('Ngozi Okafor');
  await page.getByLabel('Your email', { exact: true }).fill('ngozi@okaforbello.ng');
  await page.getByLabel(/^Password/).fill('ManagingPartner!2026');
  await shot('02-register');
  await noOverflow('register');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  const qr = page.locator('[data-testid="totp-qr"] svg');
  await qr.waitFor();
  const qrBox = await qr.boundingBox();
  check('registration shows a scannable QR code', !!qrBox && qrBox.width >= 150 && qrBox.width <= 260, JSON.stringify(qrBox));
  await shot('03-mfa-setup');
  await noOverflow('mfa setup');
  await page.locator('summary', { hasText: "Can't scan?" }).click();
  const keyEl = page.getByLabel('Authenticator setup key');
  await keyEl.waitFor();
  const secret = (await keyEl.innerText()).replace(/\s+/g, '');
  check('registration also shows the TOTP key as a fallback', /^[A-Z2-7]{16,}$/.test(secret));
  check(
    'phone link carries the same key',
    (await page.getByRole('link', { name: 'open the key in your authenticator app' }).getAttribute('href'))?.includes(`secret=${secret}`),
  );
  await page.getByRole('button', { name: /added it/ }).click();
  await page.waitForURL('**/workspace');
  await page.getByRole('heading', { name: /Good day, Ngozi/ }).waitFor();
  await shot('04-dashboard-empty');

  // cookie flags
  const cookies = await ctx.cookies();
  const rt = cookies.find((c) => c.name.includes('legalos_rt'));
  check('refresh cookie is httpOnly + SameSite=Strict', Boolean(rt?.httpOnly && rt.sameSite === 'Strict'), `${rt?.name} secure=${rt?.secure}`);
  const tokenInStorage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  check('no tokens in web storage', !/eyJ|refresh/i.test(tokenInStorage));

  // session survives reload (refresh cookie -> new access token)
  await page.reload();
  await page.getByRole('heading', { name: /Good day/ }).waitFor();
  check('session survives a page reload', true);

  // ---------- create matter ----------
  await page.getByRole('link', { name: 'New matter' }).click();
  await page.getByLabel('Title', { exact: true }).fill('Purchase of 14 Bourdillon Road, Ikoyi');
  await page.getByLabel('Reference', { exact: true }).fill('PROP-2026-014');
  await page.getByLabel('Practice area', { exact: true }).selectOption('PROPERTY');
  await page.getByLabel('Property address', { exact: true }).fill('14 Bourdillon Road, Ikoyi, Lagos');
  await page.getByLabel('Agreed price', { exact: true }).fill('450,000,000');
  await shot('05-new-matter');
  await noOverflow('new matter form');
  await page.getByRole('button', { name: 'Create matter' }).click();
  await page.waitForURL(/\/workspace\/matters\/[0-9a-f-]{36}$/);
  const matterUrl = page.url();
  const matterId = matterUrl.split('/').pop();
  await page.getByRole('heading', { name: /Bourdillon/ }).waitFor();
  await shot('06-matter-overview');
  await noOverflow('matter overview');
  check('matter created with seeded checklist', (await page.locator('.stat .label', { hasText: 'Checks done' }).count()) === 1);

  // ---------- upload document (AI summary) ----------
  await page.goto(`${matterUrl}?tab=documents`);
  await openDetails('Upload a document');
  const deedText = `DEED OF ASSIGNMENT between Chief Adewale Bello and Ngozi Okafor.
Certificate of Occupancy No. LA/2019/4471. Governor's consent application must be filed by 15 March 2027.`;
  await page.getByLabel('File', { exact: false }).first().setInputFiles({
    name: 'deed-of-assignment.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(deedText),
  });
  await page.getByLabel('Title', { exact: true }).fill('Deed of Assignment (draft)');
  await page.getByLabel('Category', { exact: true }).selectOption('DEED_OF_ASSIGNMENT');
  await page.getByLabel('Text for the AI summary', { exact: false }).fill(deedText);
  await page.getByRole('button', { name: 'Upload to vault' }).click();
  await page.locator('.notice-ok', { hasText: 'Stored as version 1' }).waitFor();
  check('document uploaded through the proxy', true);
  await shot('07-documents');
  await noOverflow('documents');

  // AI review requires MFA step-up (tenant requires it)
  const aiCard = page.locator('#ai-queue').locator('..');
  if (await page.locator('#ai-queue').count()) {
    await aiCard.getByRole('button', { name: 'Verify' }).first().click();
    const asked = await stepUpIfAsked(secret);
    check('AI verify asks for an authenticator code (step-up)', asked);
    const flashed = await page.locator('.flash', { hasText: 'Verified.' }).waitFor({ timeout: 10000 }).then(() => true, () => false);
    check('AI review verified after step-up', (await page.locator('#ai-queue').count()) === 0);
    check('AI review confirmation stays visible after its panel closes', flashed);
  } else {
    check('AI summary queued for review', false, 'no AI queue shown');
  }

  // download
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download' }).first().click(),
  ]);
  check('document download', download.suggestedFilename() === 'deed-of-assignment.txt', download.suggestedFilename());

  // ---------- milestones: verify first milestone (step-up) ----------
  await page.goto(`${matterUrl}?tab=milestones`);
  await page.getByRole('heading', { name: 'Milestones' }).waitFor();
  const msCount = await page.locator('summary', { hasText: 'Verify with evidence' }).count();
  if (msCount) {
    await openDetails('Verify with evidence');
    await page.getByLabel('Evidence', { exact: true }).first().selectOption({ index: 1 });
    await page.getByLabel('Notes', { exact: true }).first().fill('Searched at Lands Registry; title clean.');
    await page.getByRole('button', { name: 'Verify milestone' }).first().click();
    await stepUpIfAsked(secret);
    const flashed = await page.locator('.flash', { hasText: 'Milestone verified.' }).waitFor({ timeout: 10000 }).then(() => true, () => false);
    check('milestone verified with evidence', (await page.locator('.badge-ok', { hasText: 'Verified' }).count()) >= 1);
    check('milestone confirmation stays visible', flashed);
    await shot('08b-flash-confirmation');
  }
  await shot('08-milestones');
  await noOverflow('milestones');

  // ---------- deadline ----------
  await page.goto(`${matterUrl}?tab=deadlines`);
  await openDetails('Add a deadline');
  await page.getByLabel('What is due', { exact: true }).fill('Pay Lagos land use charge');
  await page.getByLabel('Type', { exact: true }).selectOption('PAYMENT_TERM');
  const due = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  await page.getByLabel('Due date', { exact: true }).fill(due);
  await page.getByRole('button', { name: 'Add deadline' }).click();
  await page.locator('.notice-ok', { hasText: 'Deadline added' }).waitFor();
  check('deadline added with reminders', true, await page.locator('.notice-ok').first().innerText());
  await shot('09-deadlines');
  await noOverflow('deadlines');

  // ---------- fees ----------
  await page.goto(`${matterUrl}?tab=fees`);
  await openDetails('Record time or a fee');
  await page.getByLabel('Description', { exact: true }).fill('Review of title documents');
  await page.getByLabel('Hours', { exact: true }).fill('2.5');
  await page.getByLabel(/Hourly rate/).fill('75,000');
  await page.getByRole('button', { name: 'Record' }).click();
  await page.locator('.title', { hasText: 'Review of title documents' }).waitFor();
  const unbilled = await page.locator('.stat', { hasText: 'Unbilled' }).locator('.value').innerText();
  check('time entry recorded and totalled', /187,500/.test(unbilled), unbilled);
  await shot('10-fees');
  await noOverflow('fees');

  // ---------- fee notes ----------
  {
    await page.goto(`${WEB}/workspace/fee-notes/settings`);
    await page.getByRole('heading', { level: 1, name: 'Fee note settings' }).waitFor();
    await page.getByLabel('The firm is registered for VAT (charge VAT on fees)').check();
    await page.getByRole('button', { name: 'Save settings' }).click();
    await page.locator('.flash', { hasText: 'Fee note settings saved' }).waitFor();
    check('fee note settings saved', true);
    await openDetails('Add a bank account');
    await page.getByLabel('Bank', { exact: true }).fill('Zenith Bank');
    await page.getByLabel('Account name', { exact: true }).fill('Okafor & Bello LP');
    await page.getByLabel('Account number', { exact: true }).fill('101234567');
    await page.getByRole('button', { name: 'Save bank account' }).click();
    await stepUpIfAsked(secret);
    await page.locator('.notice-error', { hasText: '10 digits' }).waitFor();
    check('a naira account number must have 10 digits', true);
    await page.getByLabel('Account number', { exact: true }).fill('1012345678');
    await page.getByRole('button', { name: 'Save bank account' }).click();
    await stepUpIfAsked(secret);
    await page.locator('.flash', { hasText: 'account saved' }).waitFor();
    check('office bank account saved', /1012345678/.test(await page.locator('[data-testid="office-accounts"]').innerText()));
    check('Paystack is an optional extra, folded away', (await page.getByText('Optional: card payments with Paystack').count()) === 1);
    await shot('10b-fee-note-settings');
    await noOverflow('fee note settings');

    await page.goto(`${matterUrl}?tab=fees`);
    await openDetails('Prepare a fee note');
    await page.getByLabel(/Review of title documents/).check();
    await page.getByLabel('Bill to', { exact: true }).fill('Chinedu Eze Holdings Ltd');
    await page.getByLabel('Client is', { exact: true }).selectOption('COMPANY');
    const preview = page.locator('[data-testid="fee-note-preview"]');
    await preview.filter({ hasText: '18,750' }).waitFor();
    const previewText = await preview.innerText();
    check('fee note preview adds 7.5% VAT and shows WHT', /201,562\.50/.test(previewText) && /18,750/.test(previewText), previewText);
    await shot('10c-fee-note-prepare');
    await noOverflow('prepare fee note');
    await page.getByRole('button', { name: 'Issue fee note' }).click();
    await page.locator('.flash', { hasText: 'issued for' }).waitFor();
    const issued = await page.locator('.flash', { hasText: 'issued for' }).first().innerText();
    check('fee note issued with a number', /0001/.test(issued), issued);

    await openDetails('Record a payment on');
    await page.getByLabel('Amount (NGN)', { exact: true }).fill('100,000');
    await page.getByLabel('Bank or cheque reference', { exact: true }).fill('ZEN-TRF-5521');
    await page.getByRole('button', { name: 'Record payment' }).click();
    await page.locator('.flash', { hasText: 'still due' }).waitFor();
    check('part payment leaves the rest due', /101,562\.50/.test(await page.locator('.flash', { hasText: 'still due' }).first().innerText()));
    await shot('10d-fee-note-paid-part');
    await noOverflow('fee note part paid');

    await page.goto(`${WEB}/workspace/fee-notes`);
    await page.getByRole('heading', { level: 1, name: 'Fee notes' }).waitFor();
    const aged = await page.locator('[data-testid="aged-debtors"]').first().innerText();
    check('aged debtors split cash due from WHT credit awaited', /82,812\.50/.test(aged) && /18,750/.test(aged), aged);
    await shot('10e-fee-notes-list');
    await noOverflow('fee notes list');
    await page.locator('.list .title a').first().click();
    await page.locator('[data-testid="fee-note-total"]').waitFor();
    check('fee note document shows the total', /201,562\.50/.test(await page.locator('[data-testid="fee-note-total"]').innerText()));
    check('fee note tells the client where to pay', /1012345678/.test(await page.locator('[data-testid="how-to-pay"]').innerText()));
    check('fee note states the WHT rate correctly', (await page.getByText('Less WHT at 10% on fees').count()) === 1);
    await page.emulateMedia({ media: 'print' });
    check('print view hides the navigation', !(await page.locator('.navbar').first().isVisible().catch(() => false)));
    await page.emulateMedia({ media: 'screen' });
    await shot('10f-fee-note-document');
    await noOverflow('fee note document');
  }

  // ---------- contract on the matter ----------
  await page.goto(`${matterUrl}?tab=activity`);
  await openDetails('Hand off to another practice area');
  await page.getByLabel('New matter title', { exact: true }).fill('Ikoyi facility management');
  await page.getByLabel('New reference', { exact: true }).fill('CON-2026-031');
  await page.getByLabel('Deed of Assignment (draft)').check();
  await page.getByRole('button', { name: 'Open linked matter' }).click();
  await page.waitForURL((u) => /\/workspace\/matters\/[0-9a-f-]{36}$/.test(u.pathname) && !u.href.startsWith(matterUrl));
  await page.getByRole('heading', { name: 'Ikoyi facility management' }).waitFor();
  check('property -> contracts hand-off opens linked matter', true);
  const contractsMatterUrl = page.url();
  await page.goto(`${contractsMatterUrl}?tab=contracts`);
  await openDetails('Add a contract');
  await page.getByLabel('Title', { exact: true }).fill('Facility management agreement');
  await page.getByLabel('Counterparty', { exact: true }).fill('Ikoyi Estates FM Ltd');
  await page.getByLabel('Type', { exact: true }).selectOption('FACILITY_MANAGEMENT');
  await page.getByLabel('Starts', { exact: true }).fill(new Date().toISOString().slice(0, 10));
  await page.getByLabel('Ends', { exact: true }).fill(new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10));
  await page.getByLabel('Notice period (days)', { exact: true }).fill('30');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.locator('.list .title', { hasText: 'Facility management agreement' }).waitFor();
  await page.locator('summary', { hasText: 'Actions' }).first().click();
  await page.getByRole('button', { name: 'Approve and activate' }).click();
  await page.locator('.flash', { hasText: 'Contract is active' }).waitFor();
  check('contract created and activated', true);
  await shot('11-contracts');
  await noOverflow('matter contracts');

  // ---------- court diary ----------
  {
    const lagosDay = (offset) => new Date(Date.now() + 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
    await page.goto(`${contractsMatterUrl}?tab=court`);
    await page.getByLabel('Court', { exact: true }).selectOption('LAGOS_HC');
    await page.getByLabel('Division (optional)', { exact: true }).fill('Ikeja');
    await page.getByLabel('Suit number', { exact: true }).fill('ID/4521/2026');
    await page.getByLabel('Judge (optional)', { exact: true }).fill('Hon. Justice O. Alabi');
    await page.getByLabel('Courtroom (optional)', { exact: true }).fill('Court 7');
    await page.getByLabel('First court date (optional)', { exact: true }).fill(lagosDay(-1));
    await page.getByLabel('For', { exact: true }).selectOption('MENTION');
    await noOverflow('add court case');
    await page.getByRole('button', { name: 'Add case' }).click();
    await page.locator('.flash', { hasText: 'added to the court diary' }).waitFor();
    const nextDate = page.locator('[data-testid="next-court-date"]');
    await nextDate.waitFor();
    check('court case added with its first date', (await nextDate.innerText()).includes('Mention'));

    // What happened in court: adjourned, with a rule deadline.
    await page.getByLabel('What happened', { exact: true }).selectOption('ADJOURNED');
    await page.getByLabel('Adjourned to', { exact: true }).fill(lagosDay(30));
    await page.getByLabel('Next date is for', { exact: true }).selectOption('HEARING');
    await page.getByLabel('Why it was adjourned', { exact: false }).fill('Defendant asked for time to file');
    await page.getByLabel(/Reply to statement of defence/).check();
    await page.getByText(/^Due \d/).first().waitFor();
    await shot('11b-court-outcome');
    await noOverflow('court outcome form');
    await page.getByRole('button', { name: 'Save what happened' }).click();
    await page.locator('.flash', { hasText: 'is in the diary' }).waitFor();
    check('outcome recorded: next date and deadline set', (await nextDate.innerText()).includes('Hearing'));
    check('rule deadline listed on the case', (await page.locator('h3', { hasText: 'Rule deadlines' }).count()) === 1);
    await shot('11c-court-case');
    await noOverflow('court case');

    await page.goto(`${WEB}/workspace/court`);
    await page.getByRole('heading', { level: 1, name: 'Court diary' }).waitFor();
    await page.getByLabel('Show', { exact: true }).selectOption('30');
    await page.locator('.list .title', { hasText: 'ID/4521/2026' }).first().waitFor();
    check('court diary lists the next date', true);
    await shot('11d-court-diary');
    await noOverflow('court diary');

    await page.getByRole('link', { name: /Rules, calculator/ }).click();
    await page.getByRole('heading', { level: 1, name: /Court rules/ }).waitFor();
    await page.getByLabel('Clock starts on', { exact: true }).fill('2026-12-18');
    await page.getByLabel('Period', { exact: true }).fill('7');
    await page.getByRole('button', { name: 'Work out the date' }).click();
    const calc = page.locator('[data-testid="calc-result"]');
    await calc.waitFor();
    check('deadline calculator skips Christmas and the weekend', (await calc.innerText()).includes('28 Dec 2026'), await calc.innerText());
    await shot('11e-court-rules');
    await noOverflow('court rules');
  }

  // ---------- client money ----------
  {
    await page.goto(`${matterUrl}?tab=money`);
    await page.getByRole('heading', { name: 'Money held for this client' }).waitFor();
    check('client money tab asks for a client account first', (await page.getByText('no client bank account set up yet').count()) === 1);
    await page.goto(`${WEB}/workspace/client-money`);
    await page.getByRole('heading', { level: 1, name: 'Client money' }).waitFor();
    await openDetails('Add a client bank account');
    await page.getByLabel('Bank', { exact: true }).fill('GTBank');
    await page.getByLabel(/Last 4 digits/).fill('4821');
    await page.getByRole('button', { name: 'Add client account' }).click();
    await page.locator('.flash', { hasText: 'Client account added' }).waitFor();
    check('client bank account added', (await page.locator('.list .title', { hasText: 'GTBank ••4821' }).count()) === 1);

    await page.goto(`${matterUrl}?tab=money`);
    await openDetails('Record money received');
    await page.getByLabel('Amount (NGN)', { exact: true }).fill('45,000,000');
    await page.getByLabel('Received from', { exact: true }).fill('Chinedu Eze');
    await page.getByLabel('Bank reference (optional)', { exact: true }).first().fill('GTB-TRF-0091');
    await page.getByLabel('What it is for', { exact: true }).fill('10% deposit on 14 Bourdillon Road');
    await shot('11f-client-money-receipt');
    await noOverflow('client money receipt form');
    await page.getByRole('button', { name: 'Record money received' }).click();
    await page.locator('.flash', { hasText: 'now has' }).waitFor();
    const bal = page.locator('[data-testid="cm-balance"]').first();
    check('receipt shows in the matter balance', /45,000,000/.test(await bal.innerText()), await bal.innerText());

    await openDetails('Pay money out');
    await page.getByLabel(/^Amount \(NGN\)/).last().fill('50,000,000');
    await page.getByLabel('Paid to', { exact: true }).fill('Ikoyi Holdings Ltd');
    await page.getByLabel('What it is for', { exact: true }).last().fill('Balance of purchase price');
    await page.getByRole('button', { name: 'Ask for approval' }).click();
    await page.locator('.notice-error', { hasText: 'available' }).waitFor();
    check('cannot pay out more than the client holds', true);
    await page.getByLabel(/^Amount \(NGN\)/).last().fill('40,000,000');
    await page.getByRole('button', { name: 'Ask for approval' }).click();
    await page.locator('.flash', { hasText: 'Sent for approval' }).waitFor();
    await page.getByRole('heading', { name: 'Waiting for approval' }).waitFor();
    check('requester cannot approve their own payout', (await page.getByText('Waiting for someone else to approve your request').count()) === 1);
    await shot('11g-client-money-matter');
    await noOverflow('client money matter');

    await page.goto(`${WEB}/workspace/client-money`);
    await page.getByRole('heading', { level: 1, name: 'Client money' }).waitFor();
    check('firm total shows client money held', /45,000,000/.test(await page.locator('[data-testid="cm-firm-total"]').first().innerText()));
    await openDetails('Reconcile Client Account');
    await page.getByLabel(/Closing balance on the statement/).fill('44,999,950');
    await page.locator('[data-testid="rec-preview"]', { hasText: 'Difference' }).waitFor();
    await page.getByLabel('Explain the difference', { exact: true }).fill('Bank charge of NGN 50 to recover from the office account');
    await page.getByRole('button', { name: 'Sign off this reconciliation' }).click();
    await page.locator('.flash', { hasText: 'Reconciled to' }).waitFor();
    check('reconciliation signed off with an explained difference', true);
    await shot('11h-client-money-firm');
    await noOverflow('client money firm page');
  }

  // ---------- s.84 certificate and court bundle ----------
  {
    await page.goto(`${matterUrl}?tab=evidence`);
    await page.getByRole('heading', { name: 's.84 certificates' }).waitFor();
    await openDetails('Prepare a certificate');
    await page.getByRole('checkbox', { name: /Deed of Assignment/ }).check();
    await page.getByLabel('Who signs', { exact: true }).fill('Ngozi Okafor');
    await page.getByLabel('Their position', { exact: true }).fill('Purchaser');
    await page.getByLabel('Activities the computer was used for', { exact: true }).fill('her personal correspondence and the purchase of 14 Bourdillon Road');
    await page.getByLabel('Used regularly from', { exact: true }).fill('2026-01-01');
    await page.getByLabel('Until', { exact: true }).fill('2026-11-30');
    await page.getByLabel('Devices', { exact: true }).fill('HP EliteBook 840 G8 laptop');
    await page.getByLabel('How the documents were produced', { exact: true }).fill('typed in Microsoft Word and saved as a text file');
    await page.getByLabel('Signed at (place)', { exact: true }).fill('Lagos');
    await shot('11i-s84-form');
    await noOverflow('s.84 certificate form');
    await page.getByRole('button', { name: 'Draft certificate' }).click();
    await page.locator('.flash', { hasText: 'Certificate drafted' }).waitFor();
    await page.getByRole('button', { name: 'Finalise and lock' }).click();
    await page.locator('.flash', { hasText: 'Certificate finalised' }).waitFor();
    check('s.84 certificate finalised', (await page.locator('.badge', { hasText: 'Final' }).count()) >= 1);
    await page.getByRole('link', { name: /Ngozi Okafor: 1 document/ }).click();
    const certText = await page.locator('[data-testid="certificate-text"]').innerText();
    check('certificate cites s.84 and fingerprints the document', /84/.test(certText) && /[0-9a-f]{64}/.test(certText), certText.slice(0, 200));
    await shot('11j-s84-certificate');
    await noOverflow('s.84 certificate');

    await page.goto(`${matterUrl}?tab=evidence`);
    await openDetails('Start a bundle');
    await page.getByLabel('Bundle title', { exact: true }).fill("Claimant's bundle of documents");
    await page.getByLabel('Exhibit prefix (optional)', { exact: true }).fill('C');
    await page.getByRole('button', { name: 'Start bundle' }).click();
    await page.getByRole('link', { name: 'Add documents to the new bundle' }).click();
    await page.getByRole('heading', { level: 1, name: "Claimant's bundle of documents" }).waitFor();
    await openDetails('Add a document');
    await page.getByLabel('Document', { exact: true }).selectOption({ label: 'Deed of Assignment (draft)' });
    await page.getByLabel('s.84 certificate', { exact: true }).selectOption({ index: 1 });
    await page.getByRole('button', { name: 'Add to bundle' }).click();
    await page.locator('.flash', { hasText: 'Added to the bundle' }).waitFor();
    check('first exhibit numbered C1', (await page.locator('[data-testid="bundle-items"] strong', { hasText: 'C1' }).count()) === 1);
    const [draft] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download draft' }).click()]);
    check('draft bundle downloads as a PDF', draft.suggestedFilename().endsWith('.pdf'), draft.suggestedFilename());
    await shot('11k-bundle-draft');
    await noOverflow('bundle draft');
    await page.getByRole('button', { name: 'Finish bundle' }).click();
    await page.locator('.flash', { hasText: 'Bundle finished' }).waitFor();
    await page.locator('[data-testid="bundle-final"]').waitFor();
    const [final] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download PDF' }).click()]);
    check('final bundle downloads as a PDF', final.suggestedFilename().endsWith('.pdf'), final.suggestedFilename());
    check('finished bundle cannot be edited', (await page.getByRole('button', { name: 'Remove' }).count()) === 0);
    await shot('11l-bundle-final');
    await noOverflow('bundle final');

    // Firm-wide page reached from the sidebar.
    await page.goto(`${WEB}/workspace`);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Evidence & bundles', exact: true }).click();
    await page.getByRole('heading', { level: 1, name: 'Evidence & bundles' }).waitFor();
    await page.locator('[data-testid="evidence-certificates"] li').first().waitFor();
    const certRows = await page.locator('[data-testid="evidence-certificates"]').innerText();
    check('evidence page lists the certificate', /Signed by Ngozi Okafor/.test(certRows) && /Needs signed copy/.test(certRows), certRows.slice(0, 200));
    const bundleRows = await page.locator('[data-testid="evidence-bundles"]').innerText();
    check('evidence page lists the finished bundle', /Claimant's bundle of documents/.test(bundleRows) && /Finished/.test(bundleRows), bundleRows.slice(0, 200));
    await page.getByLabel('Show', { exact: true }).selectOption('DRAFT');
    check('evidence filter hides final certificates', (await page.locator('[data-testid="evidence-certificates"] li').count()) === 0);
    await shot('11l2-evidence-firm');
    await noOverflow('evidence firm page');
    await page.getByLabel('Show', { exact: true }).selectOption('ALL');
    await page.locator('[data-testid="evidence-bundles"] a', { hasText: "Claimant's bundle of documents" }).first().click();
    await page.waitForURL(/\/workspace\/matters\/[^/]+\?tab=evidence/);
    check('evidence page links to the matter tab', /tab=evidence/.test(page.url()), page.url());
  }

  // ---------- property completion tracker ----------
  {
    const isoDaysAgo = (n) => new Date(Date.now() + 3600_000 - n * 86_400_000).toISOString().slice(0, 10);
    await page.goto(`${matterUrl}?tab=completion`);
    await page.locator('[data-testid="completion-summary"]').waitFor();
    check('completion starts at the offer', /0 of 10 steps done · next: Offer accepted/.test(await page.locator('[data-testid="completion-summary"]').innerText()));
    const stepBox = (summary) => page.locator('details', { has: page.locator('summary', { hasText: summary }) });
    await stepBox('Record: Offer accepted').locator('summary').click();
    await stepBox('Record: Offer accepted').getByLabel('Date done').fill(isoDaysAgo(40));
    await stepBox('Record: Offer accepted').getByRole('button', { name: 'Save' }).click();
    await page.locator('.flash', { hasText: 'Offer accepted recorded' }).waitFor();
    const exec = stepBox('Record: Deed of assignment executed');
    await exec.locator('summary').click();
    await exec.getByLabel('Date done').fill(isoDaysAgo(10));
    await exec.getByLabel('Reference (optional)').fill('Executed at our Ikoyi office');
    await shot('11m-completion-record');
    await noOverflow('completion record form');
    await exec.getByRole('button', { name: 'Save' }).click();
    await page.locator('.flash', { hasText: 'Next: Stamp the deed of assignment' }).waitFor();
    const stampRow = page.locator('[data-testid="completion-steps"] > li', { hasText: 'Deed stamped' });
    check('execution starts the 30-day stamping deadline', /Due .*Stamp Duties Act/.test(await stampRow.innerText()), await stampRow.innerText());
    await page.locator('summary', { hasText: 'Target date and client view' }).click();
    await page.getByLabel('Target completion date (optional)').fill(new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10));
    await page.getByRole('button', { name: 'Save settings' }).click();
    await page.locator('.flash', { hasText: 'Saved.' }).waitFor();
    check('target completion date shown', /target /.test(await page.locator('[data-testid="completion-summary"]').innerText()));
    await shot('11n-completion');
    await noOverflow('completion tab');

    await page.goto(`${WEB}/workspace/deadlines`);
    const inRegister = await page.getByText('Stamp the deed of assignment').first().waitFor({ timeout: 10000 }).then(() => true, () => false);
    check('stamping deadline is in the deadline register', inRegister);

    await page.goto(`${WEB}/workspace/property`);
    await page.getByRole('heading', { level: 1, name: 'Property completions' }).waitFor();
    const row = page.locator('[data-testid="pipeline"] > li', { hasText: 'Bourdillon' });
    check('pipeline shows the matter and its next deadline', /Next: Searches and due diligence complete/.test(await row.innerText()) && /Due /.test(await row.innerText()), await row.innerText());
    await shot('11o-property-pipeline');
    await noOverflow('property pipeline');
  }

  // ---------- CAC secretarial ----------
  {
    const year = Number(new Date(Date.now() + 3600_000).toISOString().slice(0, 4));
    const box = (summary) => page.locator('details', { has: page.locator(':scope > summary', { hasText: summary }) });
    await page.goto(`${contractsMatterUrl}?tab=cac`);
    await box('Add a company').locator('summary').click();
    const add = box('Add a company');
    await add.getByLabel('Type', { exact: true }).selectOption('PRIVATE_COMPANY');
    await add.getByLabel('Registered name', { exact: true }).fill('Ikoyi Estates FM Ltd');
    await add.getByLabel('CAC number', { exact: true }).fill('RC 1456789');
    await add.getByLabel('Date of registration', { exact: true }).fill('2019-03-04');
    await add.getByLabel('Registered address', { exact: true }).fill('2 Alexander Avenue, Ikoyi, Lagos');
    await add.getByLabel('Last annual return filed for (year, optional)').fill(String(year - 1));
    await shot('11p-cac-add');
    await noOverflow('cac add company');
    await add.getByRole('button', { name: 'Add', exact: true }).click();
    const added = await page.locator('.flash', { hasText: 'Ikoyi Estates FM Ltd added' }).innerText({ timeout: 10000 }).catch(() => '');
    check('adding a company schedules the annual return and AGM', added.includes(`Annual return ${year}`) && added.includes('Annual general meeting'), added);
    const entity = page.locator('[data-testid="cac-entity"]', { hasText: 'Ikoyi Estates FM Ltd' });
    await entity.waitFor();

    const reg = entity.locator('details', { has: page.locator(':scope > summary', { hasText: 'Add to a register' }) });
    await reg.locator('summary').click();
    await reg.getByLabel('Full name (or company name)').fill('Bola Adewale');
    await reg.getByLabel('Date appointed or became a member').fill('2019-03-04');
    await reg.getByRole('button', { name: 'Add to register' }).click();
    await page.locator('.flash', { hasText: 'Bola Adewale added to the register' }).waitFor();
    await reg.getByLabel('Full name (or company name)').fill('Ngozi Eze');
    await reg.getByLabel('Date appointed or became a member').fill(new Date(Date.now() + 3600_000 - 3 * 86_400_000).toISOString().slice(0, 10));
    await reg.getByRole('button', { name: 'Add to register' }).click();
    const dirFlash = await page.locator('.flash', { hasText: 'Ngozi Eze added to the register' }).innerText({ timeout: 10000 }).catch(() => '');
    check('a new director creates a 14-day change filing', /Notice of change of directors: Ngozi Eze became director by/.test(dirFlash), dirFlash);
    check('register lists both directors', /Bola Adewale[\s\S]*Ngozi Eze/.test(await entity.locator('[data-testid="cac-register"]').innerText()));

    const ar = entity.locator('[data-testid="cac-filings"] details', { has: page.locator(':scope > summary', { hasText: `Update: Annual return ${year}` }) });
    await ar.locator('summary').click();
    await ar.getByLabel('Date filed').fill(new Date(Date.now() + 3600_000 - 86_400_000).toISOString().slice(0, 10));
    await ar.getByLabel('CAC reference (optional)').fill('CAC/AR/2026/55120');
    await shot('11q-cac-file');
    await noOverflow('cac filing form');
    await ar.getByRole('button', { name: 'Save' }).click();
    const filed = await page.locator('.flash', { hasText: `Annual return ${year} recorded as filed` }).innerText({ timeout: 10000 }).catch(() => '');
    check('filing the annual return schedules next year', filed.includes(`Annual return ${year + 1}`), filed);
    await shot('11r-cac-tab');
    await noOverflow('cac tab');

    await page.goto(`${WEB}/workspace/cac`);
    await page.getByRole('heading', { level: 1, name: 'Company secretarial' }).waitFor();
    const row = page.locator('[data-testid="cac-entities"] > li', { hasText: 'Ikoyi Estates FM Ltd' });
    check('firm page lists the company and its next filing', /RC 1456789/.test(await row.innerText()) && /Next: /.test(await row.innerText()), await row.innerText());
    await shot('11s-cac-overview');
    await noOverflow('cac overview');
  }

  // ---------- add a client party with portal access ----------
  await page.goto(`${matterUrl}?tab=people`);
  await openDetails('Add a party');
  await page.getByLabel('Full name', { exact: true }).fill('Chinedu Eze');
  await page.getByLabel('Email', { exact: true }).fill('chinedu.eze@example.com');
  await page.getByLabel('Role', { exact: true }).selectOption('BUYER');
  await page.getByLabel('Temporary portal password', { exact: false }).fill('ClientPortalPass!2026');
  await page.getByRole('button', { name: 'Add party' }).click();
  await page.locator('.notice-ok', { hasText: 'Party added' }).waitFor({ timeout: 10000 }).catch(() => {});
  await stepUpIfAsked(secret);
  const partyOk = await page.locator('.title', { hasText: 'Chinedu Eze' }).count();
  check('portal party added', partyOk === 1, partyOk ? '' : await page.locator('.notice-error').first().innerText().catch(() => ''));
  await page.locator('.title', { hasText: 'Chinedu Eze' }).waitFor();
  await page.locator('details', { has: page.locator('summary', { hasText: 'Add a party' }) }).evaluate((d) => {
    d.open = true;
  });
  await page.getByLabel('Full name', { exact: true }).fill('Eze Holdings Ltd');
  await page.getByLabel('Email', { exact: true }).fill('accounts@ezeholdings.ng');
  await page.getByLabel('Role', { exact: true }).selectOption('CLIENT');
  await page.getByLabel('Temporary portal password', { exact: false }).fill('ClientPortalPass!2026');
  await page.getByRole('button', { name: 'Add party' }).click();
  await stepUpIfAsked(secret);
  await page.locator('.title', { hasText: 'Eze Holdings Ltd' }).waitFor();
  check('client party with portal access added', true);
  await shot('12-people');
  await noOverflow('people');

  // share the deed with portal parties (party_visibility:grant -> step-up)
  await page.goto(`${matterUrl}?tab=documents`);
  // The finished court bundle is also in the vault now; share only the deed.
  const deedCard = page.locator('#vault ~ ul > li').filter({ has: page.locator(':scope > .title', { hasText: 'Deed of Assignment (draft)' }) });
  await deedCard.locator('summary', { hasText: 'Sharing' }).click();
  await deedCard.getByLabel('Who can see it', { exact: true }).selectOption('ALL_PORTAL_PARTIES');
  await deedCard.getByRole('button', { name: 'Save sharing' }).click();
  await stepUpIfAsked(secret);
  await page.locator('.notice-ok', { hasText: 'Sharing updated' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('document shared to portal', (await page.locator('.notice-ok', { hasText: 'Sharing updated' }).count()) === 1);

  // ---------- electronic signature: the firm sends a PDF, the partner signs ----------
  async function drawSignature() {
    const pad = page.locator('[data-testid="signature-pad"]').first();
    await pad.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const box = await pad.boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height * 0.6);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 18, box.y + box.height * (0.6 - 0.25 * Math.sin(i / 2)));
    await page.mouse.up();
    check('signature drawn on the pad', (await page.getByText('Signature drawn.').count()) === 1);
  }
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([595, 842]).drawText('CONTRACT OF SALE - 14 Bourdillon Road, Ikoyi', { x: 60, y: 760, size: 14, font });
    const salePdf = Buffer.from(await doc.save());
    await page.goto(`${matterUrl}?tab=documents`);
    await openDetails('Upload a document');
    await page.getByLabel('File', { exact: false }).first().setInputFiles({ name: 'contract-of-sale.pdf', mimeType: 'application/pdf', buffer: salePdf });
    await page.getByLabel('Title', { exact: true }).fill('Contract of sale');
    await page.getByLabel('Category', { exact: true }).selectOption('CONTRACT_OF_SALE');
    await page.getByLabel('Who can see it', { exact: true }).first().selectOption('ALL_PORTAL_PARTIES');
    await page.getByRole('button', { name: 'Upload to vault' }).click();
    await stepUpIfAsked(secret);
    await page.locator('.notice-ok', { hasText: 'Stored as version 1' }).waitFor();

    await page.goto(`${matterUrl}?tab=signatures`);
    await openDetails('Send a document for signature');
    await page.getByLabel('Document (PDF)', { exact: true }).selectOption({ label: 'Contract of sale · v1' });
    await page.getByRole('checkbox', { name: 'Ngozi Okafor (firm)' }).check();
    await page.getByRole('checkbox', { name: 'Chinedu Eze (client)' }).check();
    check('signing order shown', /Ngozi Okafor → Chinedu Eze/.test(await page.locator('fieldset').filter({ hasText: 'Who signs' }).innerText()));
    await page.getByRole('checkbox', { name: /Sign in this order/ }).check();
    await shot('12a-signature-request');
    await noOverflow('signature request form');
    await page.getByRole('button', { name: 'Send for signature' }).click();
    await page.locator('.flash', { hasText: 'Sent for signature' }).waitFor();

    const form = page.locator('[data-testid="sign-form"]');
    await form.waitFor();
    const [pdfDl] = await Promise.all([page.waitForEvent('download'), form.getByRole('button', { name: 'Download the PDF' }).click()]);
    check('signer downloads the PDF before signing', pdfDl.suggestedFilename() === 'contract-of-sale.pdf', pdfDl.suggestedFilename());
    check('signer name is filled in', (await form.getByLabel('Your full name', { exact: true }).inputValue()) === 'Ngozi Okafor');
    await drawSignature();
    await form.getByRole('checkbox', { name: /I agree to sign this document electronically/ }).check();
    await form.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(secret, 'stepup'));
    await shot('12b-sign-form');
    await noOverflow('sign form');
    await form.getByRole('button', { name: 'Sign', exact: true }).click();
    await page.locator('.flash', { hasText: 'Signed. Waiting for the others' }).waitFor();
    const reqText = await page.locator('[data-testid="signature-request"]').first().innerText();
    check('partner signed, client still to sign', /Ngozi Okafor[\s\S]*Signed/.test(reqText) && /Chinedu Eze[\s\S]*Waiting/.test(reqText), reqText.slice(0, 200));
  }

  // ---------- client updates (portal + WhatsApp) ----------
  {
    await page.goto(`${matterUrl}?tab=updates`);
    await page.locator('[data-testid="whatsapp-contacts"]').waitFor();
    check('updates tab says when WhatsApp is not set up', (await page.locator('.notice-warn', { hasText: 'WhatsApp is not set up' }).count()) === 1);
    const agree = page.locator('details', { has: page.locator(':scope > summary', { hasText: 'Record that Chinedu Eze agreed to WhatsApp' }) });
    await agree.locator('summary').click();
    await agree.getByLabel('WhatsApp number').fill('0803 123 4567');
    await agree.getByLabel('How they agreed').fill('Signed our engagement letter');
    await agree.getByRole('button', { name: 'Record agreement' }).click();
    await page.locator('.flash', { hasText: 'Chinedu Eze will get updates on WhatsApp' }).waitFor();
    check('agreement recorded with the number normalised', /\+2348031234567/.test(await page.locator('[data-testid="whatsapp-contacts"]').innerText()));
    const compose = page.locator('[data-testid="updates-compose"]');
    await compose.getByLabel('Buyer').check();
    await compose.getByLabel('Update', { exact: true }).fill('The deed of assignment has been signed by both sides. Next we stamp it at LIRS.');
    await shot('12a-client-update');
    await noOverflow('client update form');
    await compose.getByRole('button', { name: 'Send update' }).click();
    const sent = await page.locator('.flash', { hasText: 'Update posted to the portal' }).innerText({ timeout: 10000 }).catch(() => '');
    check('update posted and queued for WhatsApp', /Going to 1 person on WhatsApp/.test(sent), sent);
    check('history shows the update', /stamp it at LIRS/.test(await page.locator('[data-testid="updates-history"]').innerText()));
    await shot('12b-client-updates');
    await noOverflow('client updates tab');
  }

  // ---------- compliance: conflict check and client due diligence ----------
  {
    await page.goto(`${WEB}/workspace/compliance`);
    const form = page.locator('[data-testid="conflict-form"]');
    await form.getByLabel('What the work is').fill('Eze Holdings: new office lease');
    await form.getByLabel('Name 1', { exact: true }).fill('Eze Holdings Limited');
    await form.getByLabel('Who name 2 is').selectOption('OTHER_SIDE');
    await form.getByLabel('Name 2', { exact: true }).fill('Zubairu Tanko-Bello Properties');
    await shot('12c-conflict-form');
    await noOverflow('conflict check form');
    await form.getByRole('button', { name: 'Search the firm' }).click();
    const result = page.locator('[data-testid="conflict-result"]');
    await result.waitFor();
    const hits = await result.innerText();
    check('conflict search finds our existing client', /Eze Holdings Ltd/.test(hits) && /Client on a matter/.test(hits), hits);
    const decide = page.locator('[data-testid="conflict-decide"]');
    await decide.getByLabel('Decision').selectOption('CLEAR');
    await decide.getByRole('button', { name: 'Record decision' }).click();
    await page.locator('.flash', { hasText: 'Recorded: Clear' }).waitFor();
    check('cleared check is ready to open a matter', /ready to open a matter/.test(await page.locator('[data-testid="conflict-list"]').innerText()));
    await shot('12d-conflict-result');
    await noOverflow('compliance page');

    await page.goto(`${matterUrl}?tab=compliance`);
    await page.locator('[data-testid="cdd-section"]').waitFor();
    await openDetails('Record due diligence for Eze Holdings Ltd');
    const cdd = page
      .locator('details', { has: page.locator(':scope > summary', { hasText: 'Record due diligence for Eze Holdings Ltd' }) })
      .locator('[data-testid="cdd-form"]');
    await cdd.getByLabel('Client is').selectOption('COMPANY');
    await cdd.getByLabel('ID seen').selectOption('CAC_CERTIFICATE');
    await cdd.getByLabel('Last 4 characters of the ID number').fill('5512');
    await cdd.getByLabel('Who owns or controls it').fill('Chinedu Eze 70%\nAda Eze 30%');
    await shot('12e-cdd-form');
    await noOverflow('due diligence form');
    await cdd.getByRole('button', { name: 'Record due diligence' }).click();
    await page.locator('.flash', { hasText: 'Review due' }).waitFor();
    const sec = await page.locator('[data-testid="cdd-section"]').innerText();
    check('due diligence recorded and current', /ending 5512/.test(sec) && /Chinedu Eze 70%/.test(sec), sec);
    await shot('12f-compliance-tab');
    await noOverflow('compliance tab');
  }

  // ---------- registers ----------
  for (const [p, name] of [
    ['/workspace', '13-dashboard'],
    ['/workspace/matters', '14-matters'],
    ['/workspace/deadlines', '15-deadlines-register'],
    ['/workspace/contracts', '16-contracts-register'],
    ['/workspace/team', '17-team'],
    ['/workspace/account', '18-security'],
  ]) {
    await page.goto(`${WEB}${p}`);
    await page.locator('h1').waitFor();
    await page.waitForLoadState('networkidle');
    await shot(name);
    await noOverflow(p);
  }
  await page.goto(`${WEB}/workspace`);
  check('dashboard lists the deadline', await page.getByText('Pay Lagos land use charge').first().waitFor({ timeout: 10000 }).then(() => true, () => false));

  await page.goto(`${WEB}/workspace/account`);
  await page.getByRole('button', { name: 'Check audit ledger' }).click();
  await page.locator('.notice', { hasText: /Ledger/ }).waitFor();
  check('audit ledger verifies', (await page.locator('.notice-ok', { hasText: 'Ledger intact' }).count()) === 1);

  // ---------- custom domain: other hostnames redirect to LEGALOS_PUBLIC_URL ----------
  const viaOldHost = await new Promise((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port: WEB_PORT, path: '/login?mode=portal', headers: { host: 'legalosweb-production.up.railway.app' } },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode, location: res.headers.location });
      },
    );
    r.on('error', reject);
    r.end();
  });
  check(
    'old hostname redirects to the custom domain',
    viaOldHost.status === 308 && viaOldHost.location === 'https://legalos.example.ng/login?mode=portal',
    `${viaOldHost.status} ${viaOldHost.location}`,
  );

  // ---------- proxy hardening ----------
  const blocked = await page.evaluate(async () => (await fetch('/api/backend/auth/refresh', { method: 'POST', body: '{}' })).status);
  check('proxy refuses session endpoints', blocked === 404, String(blocked));
  const blockedCase = await page.evaluate(async () => (await fetch('/api/backend/Auth/Login-Workspace', { method: 'POST', body: '{}' })).status);
  check('proxy refuses session endpoints in any letter case', blockedCase === 404, String(blockedCase));
  const traversal = await page.evaluate(async () => (await fetch('/api/backend/..%2F..%2Fetc/passwd')).status);
  check('proxy refuses path traversal', traversal === 404, String(traversal));
  const crossSite = await fetch(`${WEB}/api/session/refresh`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', cookie: `${rt.name}=${rt.value}` },
  });
  check('refresh refuses cross-site requests', crossSite.status === 403, String(crossSite.status));

  // ---------- sign out revokes the refresh token ----------
  const before = (await ctx.cookies()).find((c) => c.name.includes('legalos_rt'));
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);
  const replay = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: before.value }),
  });
  check('sign-out revokes the refresh token server-side', replay.status === 401, String(replay.status));

  // ---------- client portal ----------
  await page.getByRole('button', { name: 'Client portal' }).click();
  await page.getByLabel('Email', { exact: true }).fill('chinedu.eze@example.com');
  await page.getByLabel('Password', { exact: true }).fill('ClientPortalPass!2026');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/portal');
  await page.getByText('Purchase of 14 Bourdillon Road').waitFor();
  await shot('19-portal-home');
  await noOverflow('portal home');
  await page.getByText('Purchase of 14 Bourdillon Road').click();
  await page.getByRole('heading', { name: 'Documents shared with you' }).waitFor();
  check('portal sees shared document', (await page.locator('.title', { hasText: 'Deed of Assignment (draft)' }).count()) === 1);
  check('portal does not see internal fees', (await page.locator('text=Review of title documents').count()) === 0);
  await openDetails('Send a document to your lawyer');
  await page.getByLabel('What is it', { exact: true }).selectOption('PAYMENT_RECEIPT');
  await page.getByLabel('File', { exact: false }).first().setInputFiles({
    name: 'transfer-receipt.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('GTBank transfer receipt: NGN 45,000,000 deposit. Ref GTB-883201.'),
  });
  await page.getByLabel('Title', { exact: true }).fill('Deposit transfer receipt');
  await page.getByRole('button', { name: 'Send securely' }).click();
  await page.locator('.notice-ok', { hasText: 'Sent' }).waitFor();
  check('portal intake upload quarantined', (await page.locator('.badge', { hasText: 'Quarantined pending review' }).count()) === 1);
  {
    // Fee notes go to the CLIENT party only; this portal user is the BUYER.
    await page.waitForLoadState('networkidle');
    await page.locator('[data-testid="portal-completion"]').waitFor({ timeout: 10000 }).catch(() => {});
    check('portal shows completion progress', /Deed signed by both sides/.test(await page.locator('[data-testid="portal-completion"]').innerText().catch(() => '')));
    check('buyer party does not see the client\'s fee notes', (await page.locator('[data-testid="portal-fee-notes"]').count()) === 0);
    const upd = page.locator('[data-testid="portal-updates"]');
    check('portal shows the update from the lawyer', /stamp it at LIRS/.test(await upd.innerText().catch(() => '')));
    await upd.getByRole('button', { name: 'Turn off WhatsApp updates' }).click();
    await page.locator('.flash', { hasText: 'WhatsApp updates turned off' }).waitFor();
    check('client can turn WhatsApp off themselves', (await upd.getByRole('button', { name: 'Get updates on WhatsApp' }).count()) === 1);
  }
  await shot('20-portal-matter');
  await noOverflow('portal matter');

  // ---------- the client signs in the portal ----------
  {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'To sign', exact: true }).click();
    await page.getByRole('heading', { level: 1, name: 'Documents to sign' }).waitFor();
    await page.locator('[data-testid="portal-to-sign"] a', { hasText: 'Contract of sale' }).click();
    await page.getByRole('heading', { level: 1, name: 'Contract of sale' }).waitFor();
    const form = page.locator('[data-testid="sign-form"]');
    check('client cannot sign before opening the document', await form.getByRole('button', { name: 'Sign', exact: true }).isDisabled());
    const [dl] = await Promise.all([page.waitForEvent('download'), form.getByRole('button', { name: 'Download the PDF' }).click()]);
    check('client downloads the PDF to read', dl.suggestedFilename().endsWith('.pdf'));
    await form.getByLabel('Your full name', { exact: true }).fill('Chinedu Eze');
    await drawSignature();
    await form.getByRole('checkbox', { name: /I agree to sign this document electronically/ }).check();
    check('clients are not asked for an authenticator code', (await form.getByLabel('Authenticator code').count()) === 0);
    await shot('20a-portal-sign');
    await noOverflow('portal sign');
    await form.getByRole('button', { name: 'Sign', exact: true }).click();
    await page.locator('.flash', { hasText: 'Everyone has signed' }).waitFor();
    const [signed] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download the signed PDF' }).click()]);
    check('client downloads the signed PDF', signed.suggestedFilename() === 'contract-of-sale-signed.pdf', signed.suggestedFilename());
    const signedPdf = await PDFDocument.load(await (await import('node:fs/promises')).readFile(await signed.path()));
    check('signed PDF has a signing certificate page', signedPdf.getPageCount() === 2, String(signedPdf.getPageCount()));
    await shot('20b-portal-signed');
    await noOverflow('portal signed');
  }
  await page.getByRole('link', { name: 'Account' }).click();
  await page.getByRole('heading', { name: 'Change password' }).waitFor();
  await shot('21-portal-account');
  // portal user cannot reach workspace screens
  await page.goto(`${WEB}/workspace/matters`);
  await page.waitForURL('**/portal');
  check('portal user is kept out of workspace screens', true);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);

  // ---------- the client pays the fee note by bank transfer ----------
  {
    await page.getByRole('button', { name: 'Client portal' }).click();
    await page.getByLabel('Email', { exact: true }).fill('accounts@ezeholdings.ng');
    await page.getByLabel('Password', { exact: true }).fill('ClientPortalPass!2026');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL('**/portal');
    await page.getByText('Purchase of 14 Bourdillon Road').click();
    const list = page.locator('[data-testid="portal-fee-notes"]');
    await list.waitFor();
    check('client sees the firm account to pay into', /1012345678/.test(await list.innerText()));
    check('client is warned about changed bank details', (await page.getByText('never change its bank details').count()) === 1);
    check('no card button until the firm connects Paystack', (await page.getByRole('button', { name: 'Pay by card instead' }).count()) === 0);
    await openDetails('I have paid');
    await page.getByLabel(/^Amount you sent/).fill('82,812.50');
    await page.getByLabel('Transfer reference (optional)', { exact: true }).fill('NIP-000013261207');
    await shot('20b-portal-fee-note');
    await noOverflow('portal fee note');
    await page.getByRole('button', { name: 'Send to the firm' }).click();
    await page.locator('.flash', { hasText: 'will check its bank statement' }).waitFor();
    check('client tells the firm they paid', (await list.getByText('Waiting for the firm to confirm').count()) === 1);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/login/);
  }

  // ---------- back to the firm: MFA login + intake review ----------
  await page.getByRole('button', { name: 'Firm workspace' }).click();
  await page.getByLabel('Email', { exact: true }).fill('ngozi@okaforbello.ng');
  await page.getByLabel('Password', { exact: true }).fill('ManagingPartner!2026');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Authenticator code', { exact: true }).waitFor();
  await shot('22-login-mfa');
  check('workspace sign-in asks for TOTP', true);
  await page.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(secret, 'login'));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/workspace');
  await page.goto(`${matterUrl}?tab=intake`);
  await openDetails('Review');
  await page.getByRole('button', { name: 'Accept into vault' }).click();
  await page.locator('.badge', { hasText: 'Promoted to vault' }).waitFor();
  check('firm accepts client upload into the vault', true);
  check(
    'intake confirmation stays visible after the review panel closes',
    (await page.locator('.flash', { hasText: 'Moved into the vault' }).count()) === 1,
  );
  await shot('23-intake-reviewed');

  {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Signatures', exact: true }).click();
    await page.getByRole('heading', { level: 1, name: 'Signatures' }).waitFor();
    const done = await page.locator('[data-testid="signatures-done"]').innerText();
    check('firm sees the signed contract', /Contract of sale/.test(done) && /Signed by everyone/.test(done), done.slice(0, 200));
    await shot('23a-signatures-firm');
    await noOverflow('signatures firm page');

    // On a laptop every menu link is visible without scrolling the menu.
    for (const width of [1280, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(200);
      const nav = page.getByRole('navigation', { name: 'Main' });
      const fits = await nav.evaluate((el, w) => {
        const links = [...el.querySelectorAll('a')];
        return {
          scrolls: el.scrollWidth > el.clientWidth + 1,
          hidden: links.filter((a) => a.getBoundingClientRect().right > w + 1).map((a) => a.textContent),
          count: links.length,
        };
      }, width);
      check(`all ${fits.count} menu links visible at ${width}px`, !fits.scrolls && fits.hidden.length === 0, JSON.stringify(fits));
      if (width === 1280) await shot('23b-nav-laptop');
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const phoneNav = await page.getByRole('navigation', { name: 'Main' }).evaluate((el) => ({
      current: el.querySelector('a[aria-current="page"]')?.textContent,
      visible: (() => {
        const a = el.querySelector('a[aria-current="page"]');
        if (!a) return false;
        const r = a.getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth;
      })(),
      fade: el.hasAttribute('data-more-left') || el.hasAttribute('data-more-right'),
    }));
    check('on a phone the current menu item is scrolled into view, with a fade showing more', phoneNav.visible && phoneNav.fade, JSON.stringify(phoneNav));
    await page.goto(`${matterUrl}?tab=documents`);
    check('signed PDF is the new version in the vault', (await page.locator('text=contract-of-sale-signed.pdf').count()) >= 1 || /v2/.test(await page.locator('#vault ~ ul > li', { hasText: 'Contract of sale' }).innerText()));
  }

  // ---------- the firm confirms the transfer against its statement ----------
  {
    await page.goto(`${WEB}/workspace/fee-notes`);
    const todo = page.locator('[data-testid="payments-to-confirm"]');
    await todo.waitFor();
    check('firm sees the payment to confirm', /82,812\.50/.test(await todo.innerText()));
    await todo.locator('a').first().click();
    await page.locator('[data-testid="payment-notice"]').waitFor();
    await shot('23b-confirm-payment');
    await noOverflow('confirm payment');
    await page.getByRole('button', { name: 'Confirm payment' }).click();
    await page.locator('.flash', { hasText: 'Payment confirmed' }).waitFor();
    check('confirmed payment settles the cash due', (await page.locator('.badge', { hasText: 'Awaiting WHT credit note' }).count()) >= 1);
  }

  // ---------- workspace switcher ----------
  // A second firm adds Ngozi as a lawyer (existing account, so no new password).
  const other = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/register-tenant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tenantName: 'Victoria Island Chambers',
      enabledModules: ['PROPERTY'],
      requireMfaStepUp: false,
      adminFullName: 'Kemi Adebayo',
      adminEmail: 'kemi@vichambers.ng',
      adminPassword: 'SecondFirmPartner!2026',
    }),
  }).then((r) => r.json());
  const invited = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/staff/invite`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${other.accessToken}` },
    body: JSON.stringify({ email: 'ngozi@okaforbello.ng', fullName: 'Ngozi Okafor', password: 'NotUsedExisting!2026', staffRole: 'LAWYER' }),
  });
  check('second firm adds an existing user', invited.ok, String(invited.status));
  await page.goto(`${WEB}/workspace`);
  const switcher = page.getByLabel('Switch workspace', { exact: true });
  await switcher.waitFor();
  await shot('24-switcher');
  await noOverflow('workspace switcher');
  await switcher.selectOption({ label: 'Victoria Island Chambers' });
  await page.locator('.brand small', { hasText: 'Victoria Island Chambers' }).waitFor();
  await page.getByRole('heading', { name: /Good day, Ngozi/ }).waitFor();
  check(
    'switching workspace shows only that workspace',
    (await page.getByText('Purchase of 14 Bourdillon Road').count()) === 0,
  );
  await page.reload();
  await page.locator('.brand small', { hasText: 'Victoria Island Chambers' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('switched workspace survives a reload', (await page.locator('.brand small').innerText()) === 'Victoria Island Chambers');
  await page.getByLabel('Switch workspace', { exact: true }).selectOption({ label: 'Okafor & Bello LP' });
  await page.locator('.brand small', { hasText: 'Okafor & Bello LP' }).waitFor();
  check('switch back to the first workspace', true);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);

  // A live firm session (e.g. Ngozi's phone) that suspension must end.
  const liveFirm = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/login-workspace`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'ngozi@okaforbello.ng',
      password: 'ManagingPartner!2026',
      totpCode: await freshCode(secret, 'login'),
    }),
  }).then((r) => r.json());

  // ---------- platform administrator ----------
  await page.getByRole('link', { name: 'Platform administrator sign-in' }).click();
  await page.getByRole('heading', { name: 'Platform administrator sign-in' }).waitFor();
  await shot('25-platform-login');
  await noOverflow('platform login');
  await page.getByLabel('Email', { exact: true }).fill(PLATFORM_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(PLATFORM_INITIAL);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/platform');
  await page.getByRole('heading', { name: 'Change your initial password' }).waitFor();
  check('platform admin must change the initial password first', true);
  await shot('26-platform-forced-password');
  await noOverflow('platform forced password');
  await page.getByLabel('Current password', { exact: true }).fill(PLATFORM_INITIAL);
  await page.getByLabel('New password', { exact: true }).fill(PLATFORM_PASSWORD);
  await page.getByLabel('Repeat new password', { exact: true }).fill(PLATFORM_PASSWORD);
  await page.getByRole('button', { name: 'Change password' }).click();
  await page.waitForURL(/\/login/);
  await page.getByRole('heading', { name: 'Platform administrator sign-in' }).waitFor();
  check('after the password change it returns to platform sign-in', true);
  await page.getByLabel('Email', { exact: true }).fill(PLATFORM_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(PLATFORM_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Set up two-step sign-in' }).waitFor();
  await page.getByRole('button', { name: 'Show QR code' }).click();
  await page.locator('[data-testid="totp-qr"] svg').waitFor();
  check('platform set-up shows a QR code', true);
  await page.locator('summary', { hasText: "Can't scan?" }).click();
  const platformKey = page.getByLabel('Authenticator setup key');
  await platformKey.waitFor();
  const platformSecret = (await platformKey.innerText()).replace(/\s+/g, '');
  await shot('27-platform-mfa');
  await noOverflow('platform mfa');
  await page.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(platformSecret, 'stepup'));
  await page.getByRole('button', { name: 'Turn on' }).click();
  const okafor = page.getByRole('region', { name: 'Okafor & Bello LP' });
  await okafor.waitFor();
  check('platform lists workspaces once MFA is on', (await page.getByRole('region', { name: 'Victoria Island Chambers' }).count()) === 1);
  check('platform view shows no matter contents', (await page.getByText('Bourdillon').count()) === 0);
  await shot('28-platform-workspaces');
  await noOverflow('platform workspaces');

  await okafor.getByRole('button', { name: 'Suspend Okafor & Bello LP' }).click();
  await okafor.getByLabel('Reason', { exact: true }).fill('Subscription unpaid for 60 days');
  await okafor.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(platformSecret, 'stepup'));
  await okafor.getByRole('button', { name: 'Suspend workspace' }).click();
  await page.locator('.notice-ok', { hasText: 'is suspended' }).waitFor();
  await okafor.locator('.badge-danger', { hasText: 'Suspended' }).waitFor();
  check('platform suspends a workspace', true);
  await shot('29-platform-suspended');
  const suspendedRefresh = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: liveFirm.refreshToken }),
  });
  check('suspension ends existing firm sessions', suspendedRefresh.status === 401, String(suspendedRefresh.status));
  await okafor.getByRole('button', { name: 'Reinstate Okafor & Bello LP' }).click();
  await okafor.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(platformSecret, 'stepup'));
  await okafor.getByRole('button', { name: 'Reinstate workspace' }).click();
  await page.locator('.notice-ok', { hasText: 'is active again' }).waitFor();
  check(
    'platform reinstates the workspace',
    await okafor.locator('.badge-ok', { hasText: 'Active' }).waitFor({ timeout: 10000 }).then(() => true, () => false),
  );
  // ---------- platform announcements ----------
  const annTitle = 'Scheduled maintenance on Sunday';
  await page.getByRole('link', { name: 'Announcements' }).first().click();
  await page.getByRole('heading', { name: 'Post an announcement' }).waitFor();
  await page.getByLabel('Title', { exact: true }).fill(annTitle);
  await page.getByLabel('Message', { exact: true }).fill('LegalOS will be unavailable from 2am to 3am on Sunday while we upgrade the servers.');
  await page.getByLabel('Send to', { exact: true }).selectOption('STAFF');
  await page.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(platformSecret, 'stepup'));
  await shot('30-platform-announcement');
  await noOverflow('platform announcements');
  await page.getByRole('button', { name: /^Post to \d+ (person|people)$/ }).click();
  await page.locator('.notice-ok', { hasText: 'Posted to' }).waitFor();
  check(
    'platform admin posts an announcement',
    await page.getByRole('button', { name: `Withdraw ${annTitle}` }).waitFor({ timeout: 10000 }).then(() => true, () => false),
  );
  await shot('30b-platform-announcement-posted');
  await page.goto(`${WEB}/workspace`);
  await page.waitForURL('**/platform');
  check('platform admin is kept out of workspace screens', true);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login\?mode=platform/);

  // Staff see it as a banner after sign-in and can dismiss it.
  await page.getByRole('link', { name: 'Back to firm and client sign-in' }).click();
  await page.getByRole('button', { name: 'Firm workspace' }).click();
  await page.getByLabel('Email', { exact: true }).fill('ngozi@okaforbello.ng');
  await page.getByLabel('Password', { exact: true }).fill('ManagingPartner!2026');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Authenticator code', { exact: true }).fill(await freshCode(secret, 'login'));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/workspace');
  const banner = page.locator('[data-testid="announcement"]', { hasText: annTitle });
  await banner.waitFor();
  check('staff see the announcement banner', true);
  await shot('31-announcement-banner');
  await noOverflow('announcement banner');
  await page.getByRole('button', { name: `Dismiss: ${annTitle}` }).click();
  await banner.waitFor({ state: 'detached' });
  await page.reload();
  await page.locator('.brand small', { hasText: 'Okafor & Bello LP' }).waitFor();
  await page.waitForTimeout(1500);
  check('a dismissed announcement stays dismissed', (await banner.count()) === 0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);
} catch (err) {
  check('run completed', false, String(err?.stack ?? err).slice(0, 600));
  await shot('zz-failure').catch(() => {});
} finally {
  const cspErrors = consoleErrors.filter((e) => /Content Security Policy|Refused to/i.test(e));
  check('no CSP violations', cspErrors.length === 0, cspErrors.slice(0, 3).join(' | '));
  const otherErrors = consoleErrors.filter((e) => !/Failed to load resource/.test(e) && !cspErrors.includes(e));
  check('no page errors in console', otherErrors.length === 0, otherErrors.slice(0, 3).join(' | '));
  writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`screenshots: ${OUT}`);
  await browser.close();
  try {
    process.kill(-web.pid, 'SIGTERM');
  } catch {}
  await api.close();
  pg.stop();
  rmSync(tmpRoot, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('--- web server log tail ---\n' + webLog.slice(-2000));
  }
  process.exit(failed.length ? 1 : 0);
}
